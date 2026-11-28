import { existsSync, readdirSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { intro, outro, confirm, select, text, isCancel } from '@clack/prompts';
import pc from 'picocolors';
import { loadOrPromptConfig } from '../config/store.js';
import { assertApiKeyAvailable, generateSuggestions } from '../llm/client.js';
import { buildProfile, appendEntry } from '../history/store.js';
import {
  getStagedDiff,
  hasUnstagedChanges,
  commit,
  createIndexSnapshot,
  getCommitDiff,
  getHeadHash,
  rollbackHead,
} from '../git/diff.js';
import type { CommitResult } from '../git/diff.js';
import { showVerboseInfo, verifyStagedDiff } from './suggest.js';
import type { Config, Suggestion, TruncationInfo } from '../types.js';

export interface BatchResult {
  repo: string;
  repoName: string;
  status: 'success' | 'skipped' | 'failed';
  message?: string;
}

/**
 * Scan a directory for git repositories (directories containing a `.git` folder).
 * When `recursive` is true, descends into subdirectories to find nested repos.
 */
export function findGitRepositories(rootDir: string, recursive: boolean): string[] {
  const repos: string[] = [];

  if (!existsSync(rootDir)) return repos;

  // If rootDir itself is a git repo, return it directly
  if (existsSync(join(rootDir, '.git'))) {
    repos.push(rootDir);
    return repos.sort();
  }

  let entries;
  try {
    entries = readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return repos; // skip unreadable directories
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith('.')) continue;

    const fullPath = join(rootDir, entry.name);

    if (existsSync(join(fullPath, '.git'))) {
      repos.push(fullPath);
    } else if (recursive) {
      repos.push(...findGitRepositories(fullPath, true));
    }
  }

  return repos.sort();
}

/**
 * Commit the staged changes only if they still match the analyzed diff. Pre-commit hooks can
 * modify the index, so the committed content is re-verified and HEAD is rolled back on mismatch.
 */
export function commitVerifiedStagedDiff(
  repoPath: string,
  analyzedDiff: string,
  message: string,
  body?: string,
): { result: CommitResult; committedDiff: string } {
  const indexSnapshot = createIndexSnapshot(repoPath);
  try {
    const verifiedDiff = verifyStagedDiff(analyzedDiff, getStagedDiff(repoPath, indexSnapshot.path));
    if (verifiedDiff === undefined) {
      throw new Error(
        'Staged changes are empty or changed since suggestions were generated. Stage the analyzed changes again and re-run batch.',
      );
    }

    const previousHead = getHeadHash(repoPath);
    const result = commit(message, body, repoPath, indexSnapshot.path);
    const newHead = getHeadHash(repoPath);
    if (!newHead) {
      throw new Error('Commit succeeded but HEAD could not be resolved.');
    }

    const committed = verifyStagedDiff(analyzedDiff, {
      diff: getCommitDiff(newHead, repoPath),
      hasChanges: true,
      staged: true,
    });
    if (committed === undefined) {
      rollbackHead(newHead, previousHead, repoPath);
      throw new Error(
        'Pre-commit hooks changed the staged content; the commit was rolled back. Review the hooks and re-run batch.',
      );
    }
    return { result, committedDiff: verifiedDiff };
  } finally {
    indexSnapshot.cleanup();
  }
}

/**
 * An empty edited body means the user removed the body, so no body is committed.
 */
export function resolveCustomBody(customBody: string): string | undefined {
  return customBody.trim() ? customBody : undefined;
}

/**
 * Display a set of suggestions to the user.
 */
function displaySuggestions(suggestions: Suggestion[]): void {
  for (const s of suggestions) {
    const full = s.body ? `${s.message}\n      ${pc.dim(s.body)}` : s.message;
    console.log(`    ${pc.cyan(`${s.index}.`)} ${full}`);
  }
}

function describeGitError(err: unknown): string {
  const error = err as { stderr?: Buffer | string };
  return error.stderr ? String(error.stderr).trim() : err instanceof Error ? err.message : String(err);
}

/**
 * Commit the verified staged diff, record it in history, and print the result.
 * Returns the failure message if the commit itself failed (already printed).
 */
async function commitAndRecord(
  repoPath: string,
  diff: string,
  message: string,
  body: string | undefined,
  config: Config,
): Promise<{ ok: true } | { ok: false; message: string }> {
  let commitResult: CommitResult;
  let committedDiff: string;
  try {
    ({ result: commitResult, committedDiff } = commitVerifiedStagedDiff(repoPath, diff, message, body));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.log(`    ${pc.red(`✖ Commit failed: ${msg}`)}`);
    return { ok: false, message: msg };
  }

  try {
    await appendEntry({
      timestamp: new Date().toISOString(),
      message: body ? `${message}\n\n${body}` : message,
      diff: committedDiff,
      model: config.model,
      provider: config.provider,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(pc.yellow(`⚠ Commit succeeded (${commitResult.hash}) but failed to record in history: ${msg}`));
  }

  console.log(`    ${pc.green(`✓ ${pc.bold(commitResult.hash)} ${commitResult.summary}`)}`);
  return { ok: true };
}

export async function batchCommand(
  options: {
    directory?: string;
    recursive?: boolean;
    verbose?: boolean;
    yes?: boolean;
  } = {},
): Promise<boolean> {
  intro(pc.bold(pc.cyan('commit-echo batch')));

  const dir = options.directory ?? process.cwd();

  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    outro(pc.red(`Directory not found: ${dir}`));
    return false;
  }

  // Discover git repositories in the target directory
  const repos = findGitRepositories(dir, options.recursive ?? false);

  if (repos.length === 0) {
    outro(pc.yellow(`No git repositories found in ${dir}`));
    return true;
  }

  console.log(`\n  Found ${pc.bold(String(repos.length))} repo(s) — checking for changes...\n`);

  // Load configuration once (shared across all repos)
  let config: Config;
  try {
    config = await loadOrPromptConfig();
  } catch (err) {
    outro(pc.red(err instanceof Error ? err.message : 'Configuration error'));
    return false;
  }

  // Verify API key once
  let apiKey: string;
  try {
    apiKey = assertApiKeyAvailable(config);
  } catch (err) {
    outro(pc.red(err instanceof Error ? err.message : 'Missing API key'));
    return false;
  }

  // Build style profile once (shared across all repos)
  const profile = await buildProfile(config.historySize);

  const results: BatchResult[] = [];

  for (const repoPath of repos) {
    const repoName = basename(repoPath);
    console.log(`  ${pc.bold(pc.cyan(`▶ ${repoName}`))}  ${pc.dim(repoPath)}`);
    const record = (status: BatchResult['status'], message?: string): void => {
      results.push({ repo: repoPath, repoName, status, message });
    };

    // Batch commits only staged changes. Use the full staged diff because it is
    // needed for suggestions; use a cheap status check for unstaged-only worktrees.
    let diff: string;
    let stagedDiff: ReturnType<typeof getStagedDiff>;
    try {
      stagedDiff = getStagedDiff(repoPath);
    } catch (err) {
      const msg = `Staged diff check failed: ${describeGitError(err)}`;
      console.log(`    ${pc.red(`✖ ${msg}`)}\n`);
      record('failed', msg);
      continue;
    }

    if (!stagedDiff.hasChanges) {
      let hasUnstaged: boolean;
      try {
        hasUnstaged = hasUnstagedChanges(repoPath);
      } catch (err) {
        const msg = `Unstaged diff check failed: ${describeGitError(err)}`;
        console.log(`    ${pc.red(`✖ ${msg}`)}\n`);
        record('failed', msg);
        continue;
      }

      if (!hasUnstaged) {
        console.log(`    ${pc.yellow('↻ No changes found, skipping')}\n`);
        record('skipped', 'No changes');
        continue;
      }

      console.log(`    ${pc.yellow('ℹ Unstaged changes only (stage with \`git add\` first), skipping')}\n`);
      record('skipped', 'Unstaged only');
      continue;
    }

    diff = stagedDiff.diff;

    // Generate suggestions using the shared profile
    let suggestions: Suggestion[];
    let truncation: TruncationInfo | undefined;
    let model: string;
    try {
      const result = await generateSuggestions(config, diff, profile, apiKey, undefined, undefined, repoPath);
      suggestions = result.suggestions;
      model = result.model;
      truncation = result.truncation;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.log(`    ${pc.red(`✖ Failed to generate suggestions: ${msg}`)}\n`);
      record('failed', msg);
      continue;
    }

    if (options.verbose) {
      console.log('');
      showVerboseInfo(model, profile, truncation);
    }

    // Display suggestions
    console.log('');
    displaySuggestions(suggestions);

    if (options.yes) {
      // Unattended mode: auto-select first suggestion and commit
      const first = suggestions[0];
      if (!first) {
        console.log(`    ${pc.yellow('↻ No suggestions generated, skipping')}`);
        record('skipped', 'No suggestions');
        console.log('');
        continue;
      }

      const outcome = await commitAndRecord(repoPath, diff, first.message, first.body, config);
      if (outcome.ok) {
        record('success', first.message);
      } else {
        record('failed', outcome.message);
        console.log('');
        continue;
      }
    } else if (suggestions.length > 0) {
      // Interactive mode: prompt per repo
      const proceed = await confirm({
        message: `Commit changes in ${repoName}?`,
        initialValue: true,
      });

      if (isCancel(proceed)) {
        console.log(`    ${pc.dim('– Cancelled, skipping')}`);
        record('skipped', 'Cancelled');
        console.log('');
        continue;
      }

      if (!proceed) {
        console.log(`    ${pc.dim('– Skipped')}`);
        record('skipped', 'User skipped');
        console.log('');
        continue;
      }

      // Let user select which suggestion to use
      const suggestionOptions = suggestions.map((s) => ({
        value: s.index,
        label: s.message.length > 60 ? s.message.slice(0, 57) + '...' : s.message,
      }));

      const selectedIndex = await select({
        message: `Select message for ${repoName}:`,
        options: suggestionOptions,
      });

      if (isCancel(selectedIndex)) {
        console.log(`    ${pc.dim('– Cancelled, skipping')}`);
        record('skipped', 'Cancelled');
        console.log('');
        continue;
      }

      const selected = suggestions.find((s) => s.index === selectedIndex);
      if (!selected) {
        console.log(`    ${pc.red('✖ Invalid selection')}`);
        record('failed', 'Invalid selection');
        console.log('');
        continue;
      }

      // Prompt for an optional commit body (consistent with `suggest` UX)
      const customBody = await text({
        message: `Optional body for ${repoName}:`,
        initialValue: selected.body ?? '',
      });
      if (isCancel(customBody)) {
        console.log(`    ${pc.dim('– Cancelled, skipping')}`);
        record('skipped', 'Cancelled');
        console.log('');
        continue;
      }

      const finalBody = resolveCustomBody(customBody);

      const outcome = await commitAndRecord(repoPath, diff, selected.message, finalBody, config);
      if (outcome.ok) {
        record('success', selected.message);
      } else {
        record('failed', outcome.message);
        console.log('');
        continue;
      }
    } else {
      console.log(`    ${pc.yellow('↻ No suggestions generated, skipping')}`);
      record('skipped', 'No suggestions');
    }

    console.log('');
  }

  // Print summary report
  const succeeded = results.filter((r) => r.status === 'success');
  const failed = results.filter((r) => r.status === 'failed');
  const skipped = results.filter((r) => r.status === 'skipped');

  console.log(pc.bold('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━'));
  console.log(pc.bold('📋  Batch Summary\n'));

  for (const r of results) {
    const icon = r.status === 'success' ? pc.green('✓') : r.status === 'failed' ? pc.red('✖') : pc.yellow('–');
    const msg = r.message ? ` — ${r.message.length > 60 ? r.message.slice(0, 57) + '...' : r.message}` : '';
    console.log(`  ${icon} ${r.repoName}${pc.dim(msg)}`);
  }

  console.log(
    `\n  ${pc.green(String(succeeded.length))} succeeded, ${pc.yellow(String(skipped.length))} skipped, ${pc.red(String(failed.length))} failed`,
  );
  outro('Batch processing complete.');
  return failed.length === 0;
}
