import { intro, outro, select, text, confirm, spinner, isCancel } from '@clack/prompts';

import pc from 'picocolors';

import type { Config, StreamingProvider, StyleProfile, Suggestion, TruncationInfo } from '../types.js';

import { buildSuggestionChoices, displaySuggestions, findSelectedSuggestion } from '../utils/format.js';
import { parsePositiveInteger } from '../config/store.js';

import {
  checkGitRepo,
  hasCommits,
  getStagedDiff,
  createIndexSnapshot,
  getUnstagedDiff,
  getBranchName,
  getLastCommitMessage,
  commit,
  getCommitDiff,
  getHeadHash,
  headRestoreArgs,
  rollbackHead,
  snapshotMergeState,
  isSameDiff,
  type CommitResult,
  type DiffResult,
  type MergeState,
} from '../git/diff.js';

import { generateSuggestions, generateSuggestionsStream, type SuggestionStreamEvent } from '../llm/client.js';

import { NO_SUGGESTIONS_ERROR, resolvePrompts, toSuggestions, truncateDiff } from '../llm/prompt.js';
import { createModelOutputSanitizer } from '../utils/sanitize.js';

import { buildProfile, formatProfile, recordCommitInHistory } from '../history/store.js';

import { loadConfigOrReport, requireApiKeyOrReport } from './preflight.js';

import { getStreamingProvider } from '../providers/index.js';
import { getErrorMessage } from '../utils/errors.js';

type SuggestPromptAdapter = {
  confirm: typeof confirm;
  select: typeof select;
  text: typeof text;
};

const defaultPrompts: SuggestPromptAdapter = { confirm, select, text };

function cancelSuggestion(): true {
  outro('Cancelled.');
  return true;
}

function showTruncationWarning(info: TruncationInfo): void {
  const pct = ((info.truncatedSize / info.originalSize) * 100).toFixed(1);
  console.warn(
    pc.yellow(
      `\n⚠  Diff truncated: ${info.originalSize} → ${info.truncatedSize} chars (${pct}%) ` +
        `— ${info.filesTruncated} file(s) affected. ` +
        `Adjust maxDiffSize in config or increase the --max-diff-size value.`,
    ),
  );
}

export function showVerboseInfo(model: string, profile: StyleProfile, truncation?: TruncationInfo): void {
  const commonPrefixes = profile.commonPrefixes.length > 0 ? profile.commonPrefixes.join(', ') : 'none';

  console.log(pc.dim(`Model: ${model}`));
  console.log(
    pc.dim(
      `Style profile: ${profile.totalCommits} commit(s), avg length ${profile.avgLength.toFixed(1)}, ` +
        `imperative rate ${(profile.imperativeRate * 100).toFixed(1)}%, common prefixes: ${commonPrefixes}`,
    ),
  );
  console.log(
    pc.dim(
      truncation
        ? `Truncation: ${truncation.originalSize} -> ${truncation.truncatedSize} chars, ${truncation.filesTruncated} file(s) affected`
        : 'Truncation: not applied',
    ),
  );
}

export function formatDryRunOutput(
  diff: string,
  profileSummary: string,
  systemPrompt: string,
  userPrompt: string,
  truncation?: TruncationInfo,
): string {
  return [
    pc.yellow('Dry run: no LLM API call will be made.'),
    '',
    pc.bold('Diff:'),
    pc.dim(diff),
    '',
    pc.bold('Style profile:'),
    pc.dim(profileSummary),
    '',
    pc.bold('System prompt:'),
    pc.dim(systemPrompt),
    '',
    pc.bold('User prompt:'),
    pc.dim(userPrompt),
    '',
    pc.bold('Truncation:'),
    pc.dim(
      truncation
        ? `${truncation.originalSize} -> ${truncation.truncatedSize} chars across ${truncation.filesTruncated} file(s)`
        : 'None. The diff above will be sent in full.',
    ),
  ].join('\n');
}

function printSelectedSuggestion(suggestion: Suggestion): void {
  console.log(`\n  ${pc.green('Selected:')} ${pc.bold(suggestion.message)}`);
  if (suggestion.body) {
    console.log(`  ${pc.dim(suggestion.body)}`);
  }
}

export function verifyStagedDiff(analyzedDiff: string, currentDiff: DiffResult): string | undefined {
  if (!currentDiff.staged || !currentDiff.hasChanges || !isSameDiff(currentDiff.diff, analyzedDiff)) {
    return undefined;
  }
  return currentDiff.diff;
}

function describeMergeStateRestore(mergeState: MergeState): string {
  if (mergeState.length === 0) return '';
  const files = mergeState.map(({ path, content }) => `${path} = ${JSON.stringify(content)}`).join(', ');
  return ` Then restore the merge metadata by writing each file's contents (JSON-encoded; decode before writing): ${files}.`;
}

function describeRollbackFailure({
  err,
  rollbackErr,
  repoPath,
  previousHead,
  newHead,
  mergeState,
}: {
  err: unknown;
  rollbackErr: unknown;
  repoPath: string;
  previousHead: string | undefined;
  newHead: string;
  mergeState: MergeState;
}): Error {
  let currentHead: string | undefined;
  let headReadable = true;
  try {
    currentHead = getHeadHash(repoPath);
  } catch {
    headReadable = false;
  }
  const mergeRestore = describeMergeStateRestore(mergeState);
  const recovery =
    headReadable && previousHead !== undefined && currentHead === previousHead
      ? `HEAD was already restored to the previous commit; restore the merge state manually.${mergeRestore}`
      : `the commit at ${newHead} may still be in HEAD. Reset it manually with: \`git ${headRestoreArgs(
          newHead,
          previousHead,
        ).join(' ')}\`.${mergeRestore}`;
  return new Error(
    `${getErrorMessage(err, 'Unknown error')} Rollback also failed (${getErrorMessage(rollbackErr, 'Unknown error')}): ${recovery}`,
  );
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
        'Staged changes are empty or changed since suggestions were generated. Stage the analyzed changes again and retry.',
      );
    }

    const previousHead = getHeadHash(repoPath);
    const mergeState = snapshotMergeState(repoPath);
    const result = commit(message, body, repoPath, indexSnapshot.path);
    let newHead: string | undefined;
    try {
      newHead = getHeadHash(repoPath) || result.hash;
      if (!newHead) {
        throw new Error('Commit succeeded but HEAD could not be resolved.');
      }

      const committedDiff = getCommitDiff(newHead, repoPath);
      if (!isSameDiff(analyzedDiff, committedDiff)) {
        throw new Error(
          'Pre-commit hooks changed the staged content; the commit was rolled back. Review the hooks and try again.',
        );
      }
      return { result, committedDiff };
    } catch (err) {
      if (newHead) {
        try {
          rollbackHead(newHead, previousHead, repoPath, mergeState);
        } catch (rollbackErr) {
          throw describeRollbackFailure({ err, rollbackErr, repoPath, previousHead, newHead, mergeState });
        }
      }
      throw err;
    }
  } finally {
    indexSnapshot.cleanup();
  }
}

async function commitWithVerifiedIndexSnapshot(
  selected: Suggestion,
  config: Config,
  analyzedDiff: string,
): Promise<boolean> {
  let result: CommitResult;
  let committedDiff: string;
  try {
    ({ result, committedDiff } = commitVerifiedStagedDiff(
      process.cwd(),
      analyzedDiff,
      selected.message,
      selected.body,
    ));
  } catch (err) {
    outro(pc.red(`Commit failed: ${getErrorMessage(err, 'Unknown error')}`));
    process.exitCode = 1;
    return false;
  }
  console.log(`${pc.green('✓ Commit created')} ${pc.bold(result.hash)} ${result.summary}`);

  const historyError = await recordCommitInHistory({
    message: selected.message,
    body: selected.body,
    diff: committedDiff,
    config,
  });
  if (historyError) {
    console.warn(pc.yellow(`⚠ Commit succeeded but failed to record in history: ${historyError}`));
  }

  outro(pc.green('Commit completed.'));
  return true;
}

type GenerationOutcome =
  | { ok: true; suggestions: Suggestion[]; model: string; truncation?: TruncationInfo }
  | { ok: false };

async function generateStreamingSuggestions(
  config: Config,
  diff: string,
  profile: StyleProfile,
  apiKey: string,
): Promise<GenerationOutcome> {
  let streamProvider: StreamingProvider;
  try {
    streamProvider = getStreamingProvider(config.provider);
  } catch (err) {
    outro(pc.red(getErrorMessage(err, 'Streaming not supported')));
    return { ok: false };
  }

  console.log(pc.dim('Streaming suggestions...\n'));

  let streamed: StreamConsumption;
  try {
    streamed = await consumeSuggestionStream(
      generateSuggestionsStream(config, diff, { profile, apiKey, provider: streamProvider }),
      process.stdout,
    );
  } catch (err) {
    process.stdout.write('\n');
    const message = getErrorMessage(err, 'Unknown error');
    outro(pc.red(`Streaming failed: ${message}`));
    return { ok: false };
  }
  process.stdout.write('\n\n');

  const suggestions = toSuggestions(streamed.output);
  if (suggestions.length === 0) {
    outro(pc.red(NO_SUGGESTIONS_ERROR));
    return { ok: false };
  }

  return {
    ok: true,
    suggestions,
    model: streamed.model ?? config.model,
    truncation: streamed.truncation,
  };
}

type StreamWriter = { write(text: string): void };

type StreamConsumption = {
  output: string;
  model?: string;
  truncation?: TruncationInfo;
};

// Reasoning is shown only until the first visible content token; after that it is discarded
// and the output becomes the visible content. If no content ever arrives, the reasoning is the output.
function createSuggestionAccumulator(writer: StreamWriter) {
  const reasoningSanitizer = createModelOutputSanitizer();
  const contentSanitizer = createModelOutputSanitizer();
  let reasoning = '';
  let content = '';
  let hasVisibleContent = false;

  const appendReasoning = (text: string) => {
    reasoning += text;
    writer.write(text);
  };
  const appendContent = (text: string) => {
    if (!text) return;
    content += text;
    if (text.trim() !== '') {
      hasVisibleContent = true;
      reasoning = '';
    }
    writer.write(text);
  };

  return {
    pushReasoning(text: string) {
      if (!hasVisibleContent) appendReasoning(reasoningSanitizer.push(text));
    },
    pushContent(text: string) {
      appendContent(contentSanitizer.push(text));
    },
    flush() {
      appendContent(contentSanitizer.flush());
      if (!hasVisibleContent) appendReasoning(reasoningSanitizer.flush());
    },
    result(): string {
      return hasVisibleContent ? content : reasoning;
    },
  };
}

export async function consumeSuggestionStream(
  events: AsyncIterable<SuggestionStreamEvent>,
  writer: StreamWriter,
): Promise<StreamConsumption> {
  const accumulator = createSuggestionAccumulator(writer);
  let model: string | undefined;
  let truncation: TruncationInfo | undefined;

  for await (const event of events) {
    if (event.kind === 'meta') {
      truncation = event.truncation;
    } else if (event.kind === 'model') {
      model = event.model;
    } else if (event.kind === 'reasoning') {
      accumulator.pushReasoning(event.text);
    } else {
      accumulator.pushContent(event.text);
    }
  }
  accumulator.flush();

  return { output: accumulator.result(), model, truncation };
}

async function generateWithSpinner(
  config: Config,
  diff: string,
  profile: StyleProfile,
  apiKey: string,
): Promise<GenerationOutcome> {
  const genSpinner = spinner();
  genSpinner.start('Generating commit suggestions...');

  try {
    const result = await generateSuggestions(config, diff, { profile, apiKey });
    genSpinner.stop(pc.green('Suggestions generated:'));
    return { ok: true, suggestions: result.suggestions, model: result.model, truncation: result.truncation };
  } catch (err) {
    genSpinner.stop(pc.red('Failed to generate suggestions.'));
    const message = getErrorMessage(err, 'Unknown error');
    outro(pc.red(message));
    return { ok: false };
  }
}

async function resolveSuggestionDiff(
  options: { autoCommit?: boolean; commit?: boolean; dryRun?: boolean },
  prompts: SuggestPromptAdapter,
): Promise<DiffResult | undefined> {
  const stagedDiff = getStagedDiff();
  if (stagedDiff.hasChanges) {
    return stagedDiff;
  }

  const unstagedDiff = getUnstagedDiff();
  if (!unstagedDiff.hasChanges) {
    outro(pc.yellow('No changes detected in your working directory.'));
    return undefined;
  }

  const cannotCommitUnstaged = options.commit && (options.autoCommit ? options.dryRun : !options.dryRun);
  if (cannotCommitUnstaged) {
    outro(pc.yellow('No staged changes found. Stage changes with `git add` and try again.'));
    return undefined;
  }

  if (!options.autoCommit) {
    let useUnstaged: boolean | symbol = false;
    try {
      useUnstaged = await prompts.confirm({
        message: 'No staged changes found. Use unstaged changes for suggestions?',
        initialValue: false,
      });
    } catch {
      useUnstaged = false;
    }

    if (isCancel(useUnstaged) || !useUnstaged) {
      outro(pc.yellow('Cancelled. Stage changes with `git add` and try again.'));
      return undefined;
    }
  }

  return unstagedDiff;
}

async function printDryRunPreview(
  preview: { diff: string; info: TruncationInfo },
  profile: StyleProfile,
  config: Config,
): Promise<boolean> {
  const vars = {
    diff: preview.diff,
    profile: formatProfile(profile),
    branch: getBranchName(),
    message: getLastCommitMessage(),
  };

  let sysPrompt = '';
  let usrPrompt = '';
  try {
    [sysPrompt, usrPrompt] = await resolvePrompts(profile, vars, config);
  } catch (err) {
    outro(pc.red(`Failed to load template: ${getErrorMessage(err)}`));
    return false;
  }

  console.log(
    formatDryRunOutput(
      preview.diff,
      vars.profile,
      sysPrompt,
      usrPrompt,
      preview.info.wasTruncated ? preview.info : undefined,
    ),
  );
  outro(pc.green('Dry run complete.'));
  return true;
}

function printDiffPreview(preview: { diff: string; info: TruncationInfo }): void {
  console.log(pc.bold('Diff being analyzed:'));
  console.log(pc.dim(preview.diff));
  console.log('');
  if (preview.info.wasTruncated) {
    console.log(pc.dim('The diff above is truncated to match maxDiffSize.'));
    console.log('');
  }
}

export async function suggestCommand(
  options: {
    commit?: boolean;
    autoCommit?: boolean;
    verbose?: boolean;
    showDiff?: boolean;
    model?: string;
    maxDiffSize?: string;
    stream?: boolean;
    dryRun?: boolean;
    noCommit?: boolean;
  } = {},
  prompts: SuggestPromptAdapter = defaultPrompts,
): Promise<boolean> {
  intro(pc.bold(pc.cyan('commit-echo')));

  const shouldCommit = options.commit === true;

  if (options.noCommit) {
    console.warn(pc.yellow("Note: --no-commit is deprecated; 'commit-echo suggest' already skips committing."));
  }

  try {
    checkGitRepo();
  } catch (err) {
    outro(pc.red(getErrorMessage(err, 'Not a git repository.')));
    return false;
  }

  if (!hasCommits()) {
    outro(
      pc.yellow('This repository has no commits yet. commit-echo needs at least one commit to analyze your style.'),
    );
    return true;
  }

  const config = await loadConfigOrReport();
  if (!config) {
    return false;
  }

  if (options.model) {
    config.model = options.model;
  }

  if (options.maxDiffSize) {
    const parsed = parsePositiveInteger(Number(options.maxDiffSize));
    if (parsed === undefined) {
      outro(pc.red('Invalid --max-diff-size value. Expected a positive integer.'));
      process.exitCode = 1;
      return false;
    }
    config.maxDiffSize = parsed;
  }

  let diffResult: DiffResult | undefined;
  try {
    diffResult = await resolveSuggestionDiff(
      { autoCommit: options.autoCommit, commit: shouldCommit, dryRun: options.dryRun },
      prompts,
    );
  } catch (err) {
    outro(pc.red(`Failed to read git diff: ${getErrorMessage(err)}`));
    return false;
  }
  if (!diffResult) {
    return true;
  }

  const profile = await buildProfile(config.historySize);
  const preview = options.dryRun || options.showDiff ? truncateDiff(diffResult.diff, config.maxDiffSize) : undefined;

  if (preview && options.dryRun) {
    return printDryRunPreview(preview, profile, config);
  }

  if (preview && options.showDiff) {
    printDiffPreview(preview);
  }

  if (options.autoCommit && !diffResult.staged) {
    outro(
      pc.red(
        shouldCommit
          ? 'Auto-commit requires staged changes. Stage your changes with `git add` and try again.'
          : 'Auto mode requires staged changes. Stage your changes with `git add` and try again.',
      ),
    );
    process.exitCode = 1;
    return false;
  }

  const apiKey = requireApiKeyOrReport(config);
  if (apiKey === undefined) {
    return false;
  }
  while (true) {
    const generation = options.stream
      ? await generateStreamingSuggestions(config, diffResult.diff, profile, apiKey)
      : await generateWithSpinner(config, diffResult.diff, profile, apiKey);
    if (!generation.ok) {
      return false;
    }
    const { suggestions, model, truncation: generatedTruncation } = generation;

    if (options.verbose) {
      showVerboseInfo(model, profile, generatedTruncation);
    }

    if (generatedTruncation) {
      showTruncationWarning(generatedTruncation);
    }

    if (!options.stream) {
      displaySuggestions(suggestions, '  ');
    }

    if (options.autoCommit && suggestions.length > 0) {
      const first = suggestions[0]!;
      return finishSelection(first, shouldCommit, () =>
        commitWithVerifiedIndexSnapshot(first, config, diffResult.diff),
      );
    }

    const result = await selectAndFinish(suggestions, config, diffResult.diff, shouldCommit, prompts);
    if (result === 'regenerate') {
      continue;
    }
    return result;
  }
}

async function selectAndFinish(
  suggestions: Suggestion[],
  config: Config,
  diff: string,
  shouldCommit: boolean,
  prompts: SuggestPromptAdapter,
): Promise<boolean | 'regenerate'> {
  try {
    const action = await prompts.select({
      message: 'Choose an action:',
      options: [
        { value: 'select', label: shouldCommit ? 'Select a suggestion to commit' : 'Select a suggestion' },
        { value: 'regenerate', label: 'Regenerate suggestions' },
        { value: 'cancel', label: 'Cancel' },
      ],
    });

    if (isCancel(action) || action === 'cancel') {
      return cancelSuggestion();
    }

    if (action === 'regenerate') {
      return 'regenerate';
    }

    const selectedIndex = await prompts.select({
      message: 'Select a commit message:',
      options: buildSuggestionChoices(suggestions),
    });

    if (isCancel(selectedIndex)) {
      return cancelSuggestion();
    }

    const selected = findSelectedSuggestion(suggestions, selectedIndex);
    if (!selected) {
      outro(pc.red('Invalid selection.'));
      return false;
    }

    return finishSelection(selected, shouldCommit, () => acceptAndCommit(selected, config, diff, prompts));
  } catch (err) {
    const message = getErrorMessage(err, 'Unknown error');
    outro(pc.red(message));
    return false;
  }
}

async function finishSelection(
  selected: Suggestion,
  shouldCommit: boolean,
  commit: () => Promise<boolean>,
): Promise<boolean> {
  printSelectedSuggestion(selected);
  return shouldCommit ? commit() : true;
}

async function acceptAndCommit(
  selected: Suggestion,
  config: Config,
  diff: string,
  prompts: SuggestPromptAdapter,
): Promise<boolean> {
  const edit = await prompts.confirm({
    message: 'Edit message before committing?',
    initialValue: false,
  });
  if (isCancel(edit)) {
    return cancelSuggestion();
  }

  let finalMessage = selected.message;
  let finalBody = selected.body;

  if (edit) {
    const editedMessage = await prompts.text({
      message: 'Edit commit message:',
      initialValue: selected.message,
    });
    if (isCancel(editedMessage)) {
      return cancelSuggestion();
    }
    finalMessage = editedMessage;

    const editedBody = await prompts.text({
      message: 'Edit body (optional):',
      initialValue: selected.body ?? '',
    });
    if (isCancel(editedBody)) {
      return cancelSuggestion();
    }
    finalBody = editedBody || undefined;
  }

  const confirmCommit = await prompts.confirm({
    message: 'Commit with this message?',
    initialValue: true,
  });

  if (isCancel(confirmCommit) || !confirmCommit) {
    outro('Commit skipped.');
    return true;
  }

  return commitWithVerifiedIndexSnapshot({ ...selected, message: finalMessage, body: finalBody }, config, diff);
}
