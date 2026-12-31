import { open } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { createReadStream, existsSync } from 'node:fs';
import type { CommitEntry, Config, StyleProfile } from '../types.js';
import { getHistoryPath, ensureConfigDir, PRIVATE_FILE_MODE } from '../config/store.js';
import { formatCommitMessage } from '../git/diff.js';
import { getErrorMessage } from '../utils/errors.js';
import { acquireHistoryLock, HISTORY_LOCK_LEASE_LOST_MESSAGE, HISTORY_LOCK_OWNERSHIP_LOST_MESSAGE } from './lock.js';

const CONVENTIONAL_TYPES = [
  'feat',
  'fix',
  'chore',
  'docs',
  'style',
  'refactor',
  'perf',
  'test',
  'build',
  'ci',
  'revert',
] as const;
const CONVENTIONAL_TYPES_PATTERN = CONVENTIONAL_TYPES.join('|');
const CONVENTIONAL_PREFIX_RE = new RegExp(`^(${CONVENTIONAL_TYPES_PATTERN})(\\([^)]+\\))?:\\s*`);
const CONVENTIONAL_VERB_RE = new RegExp(`^(?:${CONVENTIONAL_TYPES_PATTERN})(?:\\([^)]+\\))?:\\s*(\\w+)`);

const BASE_FORM_VERBS_WITH_SUFFIXES = new Set([
  'bed',
  'bleed',
  'breed',
  'bring',
  'cling',
  'deed',
  'ding',
  'embed',
  'exceed',
  'feed',
  'fling',
  'heed',
  'imbed',
  'king',
  'need',
  'ping',
  'proceed',
  'ring',
  'seed',
  'shed',
  'shred',
  'sing',
  'sled',
  'sling',
  'speed',
  'spring',
  'sting',
  'string',
  'succeed',
  'swing',
  'wed',
  'weed',
  'wing',
  'wring',
  'zing',
]);

const VERB_PREFIXES = ['counter', 'inter', 'over', 'under', 'fore', 'mis', 'pre', 'un', 're'];

// Full verbs that would falsely match a prefix + base-form stem (e.g. "resting" = "re" + "sting").
const VERB_PREFIX_STRIP_COLLISIONS = new Set(['resting']);

function stripVerbPrefix(verb: string): string {
  for (const prefix of VERB_PREFIXES) {
    if (verb.length > prefix.length && verb.startsWith(prefix)) {
      const stem = verb.slice(prefix.length);
      if (BASE_FORM_VERBS_WITH_SUFFIXES.has(stem) && !VERB_PREFIX_STRIP_COLLISIONS.has(verb)) {
        return stem;
      }
    }
  }
  return verb;
}

function isDescriptiveVerb(verb: string): boolean {
  const normalized = verb.toLowerCase();
  const base = stripVerbPrefix(normalized);
  return !BASE_FORM_VERBS_WITH_SUFFIXES.has(base) && (normalized.endsWith('ed') || normalized.endsWith('ing'));
}

const HISTORY_READ_CHUNK_SIZE = 64 * 1024;

/** Split a buffer into complete newline-delimited lines and an incomplete remainder. */
function splitCompleteLines(combined: Buffer): { lines: Buffer[]; remainder: Buffer } {
  const firstLineEnd = combined.indexOf(0x0a);
  if (firstLineEnd === -1) return { lines: [], remainder: combined };

  const lines: Buffer[] = [];
  let lineStart = firstLineEnd + 1;
  for (let index = lineStart; index < combined.length; index++) {
    if (combined[index] === 0x0a) {
      lines.push(combined.subarray(lineStart, index));
      lineStart = index + 1;
    }
  }
  lines.push(combined.subarray(lineStart));
  return { lines, remainder: combined.subarray(0, firstLineEnd) };
}

function isCommitEntry(value: unknown): value is CommitEntry {
  if (typeof value !== 'object' || value === null) return false;

  const entry = value as Record<string, unknown>;
  return (
    typeof entry.timestamp === 'string' &&
    !Number.isNaN(Date.parse(entry.timestamp)) &&
    typeof entry.message === 'string' &&
    typeof entry.diff === 'string' &&
    typeof entry.model === 'string' &&
    typeof entry.provider === 'string'
  );
}

type HistoryLineResult = { kind: 'blank' } | { kind: 'invalid' } | { kind: 'entry'; entry: CommitEntry };

/** Classify a history line as blank, invalid (corrupted or schema-invalid), or a valid entry. */
function classifyHistoryLine(line: string): HistoryLineResult {
  if (line.trim().length === 0) return { kind: 'blank' };

  try {
    const parsed: unknown = JSON.parse(line);
    return isCommitEntry(parsed) ? { kind: 'entry', entry: parsed } : { kind: 'invalid' };
  } catch {
    return { kind: 'invalid' };
  }
}

/** Classify a single line buffer, pushing valid entries or recording corrupted line numbers. */
function processHistoryLine(
  lineBytes: Buffer,
  lineIndexFromEnd: number,
  entries: CommitEntry[],
  corruptedLineIndexesFromEnd: number[],
): void {
  const result = classifyHistoryLine(lineBytes.toString('utf-8'));
  switch (result.kind) {
    case 'entry':
      entries.push(result.entry);
      break;
    case 'invalid':
      corruptedLineIndexesFromEnd.push(lineIndexFromEnd);
      break;
    case 'blank':
      break;
  }
}

/** Read a complete history chunk, retrying when the filesystem returns a short read. */
export async function readHistoryChunk(
  history: Pick<FileHandle, 'read'>,
  buffer: Buffer,
  position: number,
  bytesToRead: number,
): Promise<number> {
  let bytesRead = 0;

  while (bytesRead < bytesToRead) {
    const result = await history.read(buffer, bytesRead, bytesToRead - bytesRead, position + bytesRead);
    if (result.bytesRead === 0) break;
    bytesRead += result.bytesRead;
  }

  return bytesRead;
}

/** Append one commit entry to the configured JSONL history file. */
export async function appendEntry(entry: CommitEntry): Promise<void> {
  const historyPath = getHistoryPath();
  await ensureConfigDir({ ignoreChmodErrors: true });

  const releaseHistoryLock = await acquireHistoryLock(historyPath);
  let written = false;
  try {
    const history = await open(historyPath, 'a+', PRIVATE_FILE_MODE);
    try {
      await history.chmod(PRIVATE_FILE_MODE).catch(() => {});

      const { size } = await history.stat();
      let prefix = '';
      if (size > 0) {
        const lastByte = Buffer.alloc(1);
        await readHistoryChunk(history, lastByte, size - 1, 1);
        if (lastByte[0] !== 0x0a) prefix = '\n';
      }
      const payload = Buffer.from(prefix + JSON.stringify(entry) + '\n', 'utf-8');
      await history.appendFile(payload);

      const end = (await history.stat()).size;
      const writtenBytes = Buffer.alloc(payload.length);
      const readBytes = await readHistoryChunk(history, writtenBytes, end - payload.length, payload.length);
      if (readBytes !== payload.length || !writtenBytes.equals(payload)) {
        throw new Error('Commit history entry was interleaved by another writer');
      }
      written = true;
    } finally {
      await history.close();
    }
  } finally {
    await releaseHistoryLock().catch((error: unknown) => {
      // The entry is already on disk; a lease lost during release must not report it as unrecorded.
      const message = getErrorMessage(error);
      const isLockLoss = message === HISTORY_LOCK_LEASE_LOST_MESSAGE || message === HISTORY_LOCK_OWNERSHIP_LOST_MESSAGE;
      if (!written || !isLockLoss) throw error;
    });
  }
}

/** State accumulated while scanning a history file backward. */
interface HistoryScanState {
  entries: CommitEntry[];
  processedLineCount: number;
  totalLineCount: number | undefined;
  remainderChunks: Buffer[];
  corruptedLineIndexesFromEnd: number[];
}

/** Process one backward-read chunk, returning updated scan state. */
function processChunk(chunk: Buffer, state: HistoryScanState, position: number, limit: number): void {
  if (!chunk.includes(0x0a)) {
    state.remainderChunks.unshift(chunk);
    if (position === 0) {
      state.totalLineCount = state.processedLineCount + 1;
    }
    return;
  }

  const combined = state.remainderChunks.length === 0 ? chunk : Buffer.concat([chunk, ...state.remainderChunks]);
  const { lines, remainder: newRemainder } = splitCompleteLines(combined);
  state.remainderChunks = [newRemainder];

  if (position === 0) {
    state.totalLineCount = state.processedLineCount + lines.length + 1;
  }

  for (let index = lines.length - 1; index >= 0 && state.entries.length < limit; index--) {
    processHistoryLine(lines[index]!, state.processedLineCount++, state.entries, state.corruptedLineIndexesFromEnd);
  }
}

/** Process the remaining partial-line bytes after the main scan loop. */
function processRemainder(state: HistoryScanState): void {
  const remainder =
    state.remainderChunks.length === 1 ? state.remainderChunks[0]! : Buffer.concat(state.remainderChunks);
  processHistoryLine(remainder, state.processedLineCount++, state.entries, state.corruptedLineIndexesFromEnd);
}

/**
 * Append a committed diff to history. Returns the error message if recording failed.
 */
export async function recordCommitInHistory(input: {
  message: string;
  body?: string;
  diff: string;
  config: Pick<Config, 'model' | 'provider'>;
}): Promise<string | undefined> {
  try {
    await appendEntry({
      timestamp: new Date().toISOString(),
      message: formatCommitMessage(input.message, input.body),
      diff: input.diff,
      model: input.config.model,
      provider: input.config.provider,
    });
    return undefined;
  } catch (err) {
    return getErrorMessage(err);
  }
}

/** Load recent valid history entries while warning once about corrupted JSONL rows. */
export async function loadEntries(limit = 200): Promise<CommitEntry[]> {
  const historyPath = getHistoryPath();
  if (!existsSync(historyPath)) return [];

  const state: HistoryScanState = {
    entries: [],
    processedLineCount: 0,
    totalLineCount: undefined,
    remainderChunks: [],
    corruptedLineIndexesFromEnd: [],
  };

  const history = await open(historyPath, 'r');
  try {
    const { size } = await history.stat();
    let position = size;

    while (position > 0 && state.entries.length < limit) {
      const chunkEnd = position;
      position = Math.max(0, chunkEnd - HISTORY_READ_CHUNK_SIZE - 3);
      const bytesToRead = chunkEnd - position;
      const buffer = Buffer.allocUnsafe(bytesToRead);
      const bytesRead = await readHistoryChunk(history, buffer, position, bytesToRead);
      processChunk(buffer.subarray(0, bytesRead), state, position, limit);
    }

    if (position === 0 && state.entries.length < limit) {
      processRemainder(state);
    }
  } finally {
    await history.close();
  }

  warnCorruptedHistory(historyPath, state.corruptedLineIndexesFromEnd, state.totalLineCount);

  return state.entries;
}

/** Emit a compact warning that identifies corrupted history line numbers. */
function warnCorruptedHistory(
  historyPath: string,
  corruptedLineIndexesFromEnd: number[],
  totalLineCount: number | undefined,
): void {
  const count = corruptedLineIndexesFromEnd.length;
  if (count === 0) return;

  const noun = count === 1 ? 'entry' : 'entries';
  const knownLineNumbers =
    totalLineCount === undefined ? [] : corruptedLineIndexesFromEnd.map((index) => totalLineCount - index);
  const lines = knownLineNumbers
    .slice(0, 5)
    .sort((a, b) => a - b)
    .join(', ');
  const suffix = count > 5 ? `, +${count - 5} more` : '';
  const location = knownLineNumbers.length === count ? `line ${lines}${suffix}` : 'recently scanned rows';

  console.warn(`Warning: ignored ${count} corrupted commit history ${noun} in ${historyPath} (${location}).`);
}

/** Count valid commit entries in the configured history file, skipping corrupted rows. */
export async function countEntries(): Promise<number> {
  const historyPath = getHistoryPath();
  if (!existsSync(historyPath)) return 0;

  const historyStream = createReadStream(historyPath, { encoding: 'utf-8' });
  let count = 0;
  let pending = '';

  try {
    for await (const chunk of historyStream) {
      const lines = (pending + chunk).split('\n');
      pending = lines.pop()!;
      for (const line of lines) {
        if (classifyHistoryLine(line).kind === 'entry') count++;
      }
    }
  } finally {
    historyStream.destroy();
  }

  if (classifyHistoryLine(pending).kind === 'entry') count++;

  return count;
}

interface CommitMessageAnalysis {
  firstLineLength: number;
  prefix?: string;
  hasScope: boolean;
  hasBody: boolean;
  imperativeSample: boolean;
  imperative: boolean;
  sentenceCase: boolean;
}

function emptyStyleProfile(): StyleProfile {
  return {
    avgLength: 0,
    commonPrefixes: [],
    prefixRates: {},
    imperativeRate: 0,
    sentenceCaseRate: 0,
    usesScopeRate: 0,
    usesBodyRate: 0,
    totalCommits: 0,
  };
}

function analyzeCommitMessage(message: string): CommitMessageAnalysis {
  const lines = message.split('\n');
  const firstLine = lines[0];

  const prefixMatch = firstLine.match(CONVENTIONAL_PREFIX_RE);
  const verbMatch = firstLine.match(CONVENTIONAL_VERB_RE);
  const verb = verbMatch?.[1] ?? /^\w+/.exec(firstLine)?.[0];

  return {
    firstLineLength: firstLine.length,
    prefix: prefixMatch?.[1],
    hasScope: Boolean(prefixMatch?.[2]),
    hasBody: lines.length > 1 && lines.slice(1).some((l) => l.trim().length > 0),
    imperativeSample: verb !== undefined,
    imperative: verb !== undefined && !isDescriptiveVerb(verb),
    sentenceCase: /^[A-Z]/.test(firstLine),
  };
}

function aggregateProfile(records: CommitMessageAnalysis[]): StyleProfile {
  if (records.length === 0) {
    return emptyStyleProfile();
  }

  const total = records.length;
  const prefixCounts: Record<string, number> = {};
  let totalLength = 0;
  let imperativeCount = 0;
  let imperativeSampleCount = 0;
  let sentenceCaseCount = 0;
  let scopeCount = 0;
  let bodyCount = 0;

  for (const record of records) {
    totalLength += record.firstLineLength;
    if (record.prefix) {
      prefixCounts[record.prefix] = (prefixCounts[record.prefix] ?? 0) + 1;
    }
    if (record.hasScope) scopeCount++;
    if (record.hasBody) bodyCount++;
    if (record.imperativeSample) imperativeSampleCount++;
    if (record.imperative) imperativeCount++;
    if (record.sentenceCase) sentenceCaseCount++;
  }

  const sortedPrefixes = Object.entries(prefixCounts)
    .sort(([, a], [, b]) => b - a)
    .slice(0, 5);

  return {
    avgLength: Math.round(totalLength / total),
    commonPrefixes: sortedPrefixes.map(([p]) => p),
    prefixRates: Object.fromEntries(sortedPrefixes.map(([p, c]) => [p, c / total])),
    imperativeRate: imperativeSampleCount > 0 ? imperativeCount / imperativeSampleCount : 0,
    sentenceCaseRate: sentenceCaseCount / total,
    usesScopeRate: scopeCount / total,
    usesBodyRate: bodyCount / total,
    totalCommits: total,
  };
}

/** Build a style profile from recent commit history entries. */
export async function buildProfile(historySize: number): Promise<StyleProfile> {
  return buildProfileFromEntries(await loadEntries(historySize));
}

/** Build a style profile from already-loaded commit history entries. */
export function buildProfileFromEntries(entries: CommitEntry[]): StyleProfile {
  return aggregateProfile(entries.map((entry) => analyzeCommitMessage(entry.message)));
}

/** Format a style profile for CLI display. */
export function formatProfile(profile: StyleProfile): string {
  if (profile.totalCommits === 0) {
    return 'No commit history yet. Suggestions will use default style.';
  }

  const lines: string[] = [
    `Analyzed ${profile.totalCommits} commit(s)`,
    `Average length: ${profile.avgLength} characters`,
    `Commit tone: ${profile.imperativeRate >= 0.5 ? 'Mostly imperative' : 'Mixed/descriptive'} (${Math.round(profile.imperativeRate * 100)}% imperative)`,
    `Capitalization: ${profile.sentenceCaseRate >= 0.5 ? 'Mostly sentence case' : 'Mixed'} (${Math.round(profile.sentenceCaseRate * 100)}% capitalized)`,
    `Scope usage: ${Math.round(profile.usesScopeRate * 100)}%`,
    `Body usage: ${Math.round(profile.usesBodyRate * 100)}%`,
  ];

  if (profile.commonPrefixes.length > 0) {
    const prefixes = profile.commonPrefixes
      .map((p) => `${p}: (${Math.round((profile.prefixRates[p] ?? 0) * 100)}%)`)
      .join(', ');
    lines.push(`Common prefixes: ${prefixes}`);
  } else {
    lines.push('No conventional commit prefixes detected');
  }

  return lines.join('\n');
}
