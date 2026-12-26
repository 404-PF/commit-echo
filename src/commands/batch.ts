import { existsSync, readdirSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { intro, outro, confirm, select, text, isCancel } from '@clack/prompts';
import pc from 'picocolors';
import { generateSuggestions } from '../llm/client.js';
import { loadConfigOrReport, requireApiKeyOrReport } from './preflight.js';
import { buildProfile, recordCommitInHistory } from '../history/store.js';
import { getGitErrorDetail, getStagedDiff, hasUnstagedChanges } from '../git/diff.js';
import type { CommitResult } from '../git/diff.js';
import { showVerboseInfo, commitVerifiedStagedDiff } from './suggest.js';
import { displaySuggestions, truncateLabel } from '../utils/format.js';
import type { Config, StyleProfile, Suggestion, TruncationInfo } from '../types.js';
import { getErrorMessage } from '../utils/errors.js';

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
  if (!existsSync(rootDir)) return [];

  // If rootDir itself is a git repo, return it directly
  if (existsSync(join(rootDir, '.git'))) return [rootDir];

  const repos: string[] = [];
  collectNestedRepos(rootDir, recursive, repos);
  return repos.sort();
}

function collectNestedRepos(dir: string, recursive: boolean, repos: string[]): void {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return; // skip unreadable directories
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith('.')) continue;

    const fullPath = join(dir, entry.name);

    if (existsSync(join(fullPath, '.git'))) {
      repos.push(fullPath);
    } else if (recursive) {
      collectNestedRepos(fullPath, true, repos);
    }
  }
}

/**
 * An empty edited body means the user removed the body, so no body is committed.
 */
export function resolveCustomBody(customBody: string): string | undefined {
  return customBody.trim() ? customBody : undefined;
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
    const msg = getErrorMessage(err);
    console.log(`    ${pc.red(`✖ Commit failed: ${msg}`)}`);
    return { ok: false, message: msg };
  }

  const historyError = await recordCommitInHistory({ message, body, diff: committedDiff, config });
  if (historyError) {
    console.warn(
      pc.yellow(`⚠ Commit succeeded (${commitResult.hash}) but failed to record in history: ${historyError}`),
    );
  }

  console.log(`    ${pc.green(`✓ ${pc.bold(commitResult.hash)} ${commitResult.summary}`)}`);
  return { ok: true };
}

type RepoPromptOutcome =
  | { status: 'selected'; message: string; body: string | undefined }
  | { status: 'skipped' | 'failed'; message: string };

async function promptForRepoCommit(repoName: string, suggestions: Suggestion[]): Promise<RepoPromptOutcome> {
  const proceed = await confirm({
    message: `Commit changes in ${repoName}?`,
    initialValue: true,
  });

  if (isCancel(proceed)) {
    console.log(`    ${pc.dim('– Cancelled, skipping')}`);
    return { status: 'skipped', message: 'Cancelled' };
  }

  if (!proceed) {
    console.log(`    ${pc.dim('– Skipped')}`);
    return { status: 'skipped', message: 'User skipped' };
  }

  const suggestionOptions = suggestions.map((s) => ({
    value: s.index,
    label: truncateLabel(s.message),
  }));

  const selectedIndex = await select({
    message: `Select message for ${repoName}:`,
    options: suggestionOptions,
  });

  if (isCancel(selectedIndex)) {
    console.log(`    ${pc.dim('– Cancelled, skipping')}`);
    return { status: 'skipped', message: 'Cancelled' };
  }

  const selected = suggestions.find((s) => s.index === selectedIndex);
  if (!selected) {
    console.log(`    ${pc.red('✖ Invalid selection')}`);
    return { status: 'failed', message: 'Invalid selection' };
  }

  // Prompt for an optional commit body (consistent with `suggest` UX)
  const customBody = await text({
    message: `Optional body for ${repoName}:`,
    initialValue: selected.body ?? '',
  });
  if (isCancel(customBody)) {
    console.log(`    ${pc.dim('– Cancelled, skipping')}`);
    return { status: 'skipped', message: 'Cancelled' };
  }

  return { status: 'selected', message: selected.message, body: resolveCustomBody(customBody) };
}

type RepoAnalysis =
  | { status: 'ready'; diff: string; suggestions: Suggestion[] }
  | { status: 'skipped' | 'failed'; message: string; logLine: string };

/**
 * Check a repo for staged changes and generate suggestions. Prints verbose info when requested.
 * Non-ready outcomes return the line to print (including trailing spacing) so the caller controls output order.
 */
async function analyzeRepo(
  repoPath: string,
  config: Config,
  profile: StyleProfile,
  apiKey: string,
  verbose: boolean | undefined,
): Promise<RepoAnalysis> {
  // Batch commits only staged changes. Use the full staged diff because it is
  // needed for suggestions; use a cheap status check for unstaged-only worktrees.
  let stagedDiff: ReturnType<typeof getStagedDiff>;
  try {
    stagedDiff = getStagedDiff(repoPath);
  } catch (err) {
    const msg = `Staged diff check failed: ${getGitErrorDetail(err, String(err))}`;
    return { status: 'failed', message: msg, logLine: `    ${pc.red(`✖ ${msg}`)}\n` };
  }

  if (!stagedDiff.hasChanges) {
    let hasUnstaged: boolean;
    try {
      hasUnstaged = hasUnstagedChanges(repoPath);
    } catch (err) {
      const msg = `Unstaged diff check failed: ${getGitErrorDetail(err, String(err))}`;
      return { status: 'failed', message: msg, logLine: `    ${pc.red(`✖ ${msg}`)}\n` };
    }

    if (!hasUnstaged) {
      return {
        status: 'skipped',
        message: 'No changes',
        logLine: `    ${pc.yellow('↻ No changes found, skipping')}\n`,
      };
    }

    return {
      status: 'skipped',
      message: 'Unstaged only',
      logLine: `    ${pc.yellow('ℹ Unstaged changes only (stage with \`git add\` first), skipping')}\n`,
    };
  }

  const diff = stagedDiff.diff;

  let suggestions: Suggestion[];
  let truncation: TruncationInfo | undefined;
  let model: string;
  try {
    const result = await generateSuggestions(config, diff, { profile, apiKey, cwd: repoPath });
    suggestions = result.suggestions;
    model = result.model;
    truncation = result.truncation;
  } catch (err) {
    const msg = getErrorMessage(err);
    return {
      status: 'failed',
      message: msg,
      logLine: `    ${pc.red(`✖ Failed to generate suggestions: ${msg}`)}\n`,
    };
  }

  if (verbose) {
    console.log('');
    showVerboseInfo(model, profile, truncation);
  }

  if (suggestions.length === 0) {
    return {
      status: 'skipped',
      message: 'No suggestions',
      logLine: `\n    ${pc.yellow('↻ No suggestions generated, skipping')}\n`,
    };
  }

  return { status: 'ready', diff, suggestions };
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
  const config = await loadConfigOrReport();
  if (!config) {
    return false;
  }

  // Verify API key once
  const apiKey = requireApiKeyOrReport(config);
  if (apiKey === undefined) {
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

    const analysis = await analyzeRepo(repoPath, config, profile, apiKey, options.verbose);
    if (analysis.status !== 'ready') {
      console.log(analysis.logLine);
      record(analysis.status, analysis.message);
      continue;
    }

    const { diff, suggestions } = analysis;
    console.log('');
    displaySuggestions(suggestions, '    ', '      ');

    // Unattended mode auto-selects the first suggestion; otherwise prompt per repo
    const pick: RepoPromptOutcome = options.yes
      ? { status: 'selected', message: suggestions[0].message, body: suggestions[0].body }
      : await promptForRepoCommit(repoName, suggestions);
    if (pick.status !== 'selected') {
      record(pick.status, pick.message);
      console.log('');
      continue;
    }

    const outcome = await commitAndRecord(repoPath, diff, pick.message, pick.body, config);
    if (outcome.ok) {
      record('success', pick.message);
    } else {
      record('failed', outcome.message);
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
    const msg = r.message ? ` — ${truncateLabel(r.message)}` : '';
    console.log(`  ${icon} ${r.repoName}${pc.dim(msg)}`);
  }

  console.log(
    `\n  ${pc.green(String(succeeded.length))} succeeded, ${pc.yellow(String(skipped.length))} skipped, ${pc.red(String(failed.length))} failed`,
  );
  outro('Batch processing complete.');
  return failed.length === 0;
}
