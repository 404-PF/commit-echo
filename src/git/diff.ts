import {
  execFile,
  execFileSync,
  spawnSync,
  type ExecFileSyncOptionsWithStringEncoding,
  type SpawnSyncReturns,
} from 'node:child_process';
import {
  accessSync,
  copyFileSync,
  existsSync,
  constants,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join, normalize, resolve } from 'node:path';
import { promisify } from 'node:util';
import { hasErrorCode } from '../utils/errors.js';

export interface DiffResult {
  diff: string;
  hasChanges: boolean;
  staged: boolean;
}

export interface CommitResult {
  hash: string;
  summary: string;
  output: string;
}

export interface IndexSnapshot {
  path: string;
  cleanup: () => void;
}

const GIT_DIFF_MAX_BUFFER = 100 * 1024 * 1024;
const GIT_REPOSITORY_ENV_VARS = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
] as const;
const GIT_EXECUTABLE_NAME = process.platform === 'win32' ? 'git.exe' : 'git';
let gitExecutable: string | undefined;
const execFileAsync = promisify(execFile);

function getGitEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const variable of GIT_REPOSITORY_ENV_VARS) {
    delete env[variable];
  }
  return { ...env, ...overrides };
}

function normalizeDiff(diff: string): string {
  const headers = [...diff.matchAll(/^diff --git /gm)];
  if (headers.length === 0) {
    return JSON.stringify({ prefix: diff, sections: [] });
  }

  const prefix = diff.slice(0, headers[0]!.index);
  const sections = headers.map((header, index) => {
    const start = header.index!;
    const end = headers[index + 1]?.index ?? diff.length;
    return diff.slice(start, end);
  });

  return JSON.stringify({ prefix, sections: sections.toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0)) });
}

/** Compares two diffs, ignoring the order of file sections. */
export function isSameDiff(left: string, right: string): boolean {
  return normalizeDiff(left) === normalizeDiff(right);
}

function isExecutableFile(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function getGitExecPathCandidates(gitExecPath: string | undefined): string[] {
  if (!gitExecPath || !isAbsolute(gitExecPath)) {
    return [];
  }

  return process.platform === 'win32'
    ? [join(gitExecPath, '..', '..', GIT_EXECUTABLE_NAME)]
    : [join(gitExecPath, '..', '..', 'bin', GIT_EXECUTABLE_NAME)];
}

function getWindowsGitCandidates(): string[] {
  const programFiles = [
    process.env.ProgramFiles,
    process.env['ProgramFiles(x86)'],
    String.raw`C:\Program Files`,
  ].filter((value): value is string => Boolean(value));
  const programFileCandidates = programFiles.flatMap((root) => [
    join(root, 'Git', 'cmd', GIT_EXECUTABLE_NAME),
    join(root, 'Git', 'mingw64', 'bin', GIT_EXECUTABLE_NAME),
  ]);
  const localAppData = process.env.LOCALAPPDATA;

  return localAppData
    ? [...programFileCandidates, join(localAppData, 'Programs', 'Git', 'cmd', GIT_EXECUTABLE_NAME)]
    : programFileCandidates;
}

function getUnixGitCandidates(): string[] {
  return ['/usr/bin/git', '/usr/local/bin/git', '/opt/homebrew/bin/git', '/opt/local/bin/git', '/bin/git'];
}

function getPathGitCandidates(): string[] {
  const pathValue = process.env.PATH ?? process.env.Path ?? '';
  return pathValue
    .split(delimiter)
    .filter((directory) => isAbsolute(directory))
    .map((directory) => join(directory, GIT_EXECUTABLE_NAME));
}

function resolveGitExecutable(): string {
  const candidates = [
    ...getGitExecPathCandidates(process.env.GIT_EXEC_PATH),
    ...getPathGitCandidates(),
    ...(process.platform === 'win32' ? getWindowsGitCandidates() : getUnixGitCandidates()),
  ].map((candidate) => resolve(candidate));
  const executable = candidates.find(isExecutableFile);

  if (!executable) {
    throw new Error('git is not installed or not found in a supported location');
  }

  return normalize(executable);
}

export function getGitExecutable(): string {
  gitExecutable ??= resolveGitExecutable();
  return gitExecutable;
}

type GitSyncOptions = Omit<ExecFileSyncOptionsWithStringEncoding, 'encoding'> & { encoding?: 'utf-8' };

export function runGitSync(args: string[], options: GitSyncOptions = {}): string {
  return execFileSync(getGitExecutable(), args, { encoding: 'utf-8', ...options });
}

export function getGitErrorDetail(err: unknown, fallback: string): string {
  const { stderr, message } = (err ?? {}) as { stderr?: Buffer | string; message?: unknown };
  const detail = stderr ? String(stderr).trim() : '';
  return detail || (typeof message === 'string' ? message : '') || fallback;
}

function toGitRepoCheckError(err: unknown): Error {
  if (hasErrorCode(err, 'ENOENT')) {
    return new Error('git is not installed or not found in a supported location');
  }
  return new Error(getGitErrorDetail(err, 'Not a git repository'));
}

function toDiffResult(diff: string): DiffResult {
  return {
    diff,
    hasChanges: diff.trim().length > 0,
    staged: true,
  };
}

export function checkGitRepo(): void {
  getGitExecutable();
  try {
    runGitSync(['rev-parse', '--git-dir'], { stdio: 'pipe' });
  } catch (err) {
    throw toGitRepoCheckError(err);
  }
}

function abortErrorFor(signal: AbortSignal, fallbackMessage: string): Error {
  return signal.reason instanceof Error ? signal.reason : new Error(fallbackMessage);
}

export async function checkGitRepoWithSignal(signal?: AbortSignal): Promise<void> {
  const executable = getGitExecutable();
  try {
    await execFileAsync(executable, ['rev-parse', '--git-dir'], {
      encoding: 'utf-8',
      signal,
    });
  } catch (err) {
    if (signal?.aborted) {
      throw abortErrorFor(signal, 'Git repository check was cancelled');
    }

    throw toGitRepoCheckError(err);
  }
}

/** Pins diff rendering so user config (e.g. `diff.mnemonicPrefix`, `core.quotePath`) cannot change header formatting. */
function withDiffRendering(args: string[]): string[] {
  return ['-c', 'diff.mnemonicPrefix=false', '-c', 'core.quotePath=true', ...args];
}

interface DiffArgsOptions {
  cached?: boolean;
  globalArgs?: string[];
  pathspecs?: string[];
  prefix?: string;
}

// `prefix` is the path of the diffed repo relative to the outermost repo; Git applies it to the diff headers.
function prefixArgs(prefix: string): string[] {
  return prefix ? [`--src-prefix=a/${prefix}`, `--dst-prefix=b/${prefix}`] : [];
}

const C_UNESCAPES: Record<number, number> = { 0x61: 7, 0x62: 8, 0x74: 9, 0x6e: 10, 0x76: 11, 0x66: 12, 0x72: 13 };
const C_ESCAPE_LETTERS: Record<number, string> = {
  7: 'a',
  8: 'b',
  9: 't',
  10: 'n',
  11: 'v',
  12: 'f',
  13: 'r',
  34: '"',
  92: '\\',
};

function unquoteCPath(path: string): Buffer {
  const raw = Buffer.from(path, 'utf8');
  if (raw[0] !== 0x22) return raw;
  const out: number[] = [];
  for (let i = 1; i < raw.length - 1; i++) {
    if (raw[i] !== 0x5c) {
      out.push(raw[i]);
      continue;
    }
    const next = raw[++i];
    if (next >= 0x30 && next <= 0x37) {
      out.push(parseInt(raw.subarray(i, i + 3).toString('latin1'), 8));
      i += 2;
    } else {
      out.push(C_UNESCAPES[next] ?? next);
    }
  }
  return Buffer.from(out);
}

function quoteCPath(bytes: Buffer): string {
  const needsQuoting = bytes.some((b) => b < 0x20 || b === 0x22 || b === 0x5c || b >= 0x7f);
  if (!needsQuoting) return bytes.toString('utf8');
  let quoted = '"';
  for (const b of bytes) {
    if (C_ESCAPE_LETTERS[b]) quoted += '\\' + C_ESCAPE_LETTERS[b];
    else if (b < 0x20 || b >= 0x7f) quoted += '\\' + b.toString(8).padStart(3, '0');
    else quoted += String.fromCharCode(b);
  }
  return quoted + '"';
}

// Git applies --src-prefix/--dst-prefix to `diff --git` and `---`/`+++` headers but not to rename/copy path lines.
function reRootRenameLines(diff: string, prefix: string): string {
  if (!prefix) return diff;
  return diff.replace(
    /^((?:rename|copy) (?:from|to) )(.*)$/gm,
    (_, label: string, path: string) => label + quoteCPath(Buffer.concat([Buffer.from(prefix), unquoteCPath(path)])),
  );
}

function diffArgs({ cached = false, globalArgs = [], pathspecs, prefix = '' }: DiffArgsOptions = {}): string[] {
  return withDiffRendering([
    ...globalArgs,
    'diff',
    ...(cached ? ['--cached'] : []),
    '--no-color',
    '--no-ext-diff',
    ...prefixArgs(prefix),
    ...(pathspecs ? ['--', ...pathspecs] : []),
  ]);
}

function listNulSeparated(args: string[], cwd: string): string[] {
  return runGitSync(args, gitDiffOptions(cwd)).split('\0').filter(Boolean);
}

function gitDiffOptions(cwd: string, extraEnv?: NodeJS.ProcessEnv) {
  return {
    cwd,
    env: getGitEnv(extraEnv),
    maxBuffer: GIT_DIFF_MAX_BUFFER,
  };
}

function gitPipeOptions(cwd: string) {
  return { cwd, env: getGitEnv(), stdio: 'pipe' as const };
}

function stagedDiffOptions(cwd: string, indexFile?: string) {
  return {
    ...gitDiffOptions(cwd, indexFile ? { GIT_INDEX_FILE: indexFile } : {}),
    encoding: 'utf-8' as const,
  };
}

export async function getStagedDiffWithSignal(
  cwd = process.cwd(),
  indexFile?: string,
  signal?: AbortSignal,
): Promise<DiffResult> {
  try {
    const { stdout } = await execFileAsync(getGitExecutable(), diffArgs({ cached: true }), {
      ...stagedDiffOptions(cwd, indexFile),
      signal,
    });

    return toDiffResult(stdout);
  } catch (err) {
    if (signal?.aborted) {
      throw abortErrorFor(signal, 'Git staged diff was cancelled');
    }
    if (hasErrorCode(err, 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')) {
      throw oversizedDiffError('Staged');
    }
    throw err;
  }
}

function isUnbornHead(): boolean {
  let headRef: string;
  try {
    headRef = runGitSync(['symbolic-ref', '--quiet', 'HEAD'], { stdio: 'pipe' }).trim();
  } catch {
    // A detached or malformed HEAD is not the normal empty-repository state.
    return false;
  }

  try {
    const refs = runGitSync(['for-each-ref', '--format=%(refname)', headRef], { stdio: 'pipe' })
      .split(/\r?\n/)
      .filter(Boolean);

    return headRef.length > 0 && !refs.includes(headRef);
  } catch {
    // If the ref database cannot be queried, keep the original fatal Git error.
    return false;
  }
}

export function hasCommits(): boolean {
  try {
    const count = runGitSync(['rev-list', '--count', 'HEAD'], { stdio: 'pipe' }).trim();

    return Number.parseInt(count, 10) > 0;
  } catch (err) {
    if (isUnbornHead()) {
      return false;
    }

    throw new Error(getGitErrorDetail(err, 'Failed to inspect git history'));
  }
}

type DiffKind = 'Staged' | 'Unstaged';

function oversizedDiffError(kind: DiffKind): Error {
  const summaryCommand = kind === 'Staged' ? 'git diff --cached --stat' : 'git diff --stat';
  return new Error(
    `${kind} diff is larger than ${GIT_DIFF_MAX_BUFFER / (1024 * 1024)} MB and cannot be processed. ` +
      `Stage or commit fewer changes, or review a summary with \`${summaryCommand}\` instead.`,
  );
}

function translateOversizedDiffError<T>(kind: DiffKind, read: () => T): T {
  try {
    return read();
  } catch (err) {
    if (hasErrorCode(err, 'ENOBUFS') || hasErrorCode(err, 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')) {
      throw oversizedDiffError(kind);
    }
    throw err;
  }
}

function runDiffSync(args: string[], options: GitSyncOptions, kind: DiffKind): string {
  return translateOversizedDiffError(kind, () => runGitSync(args, options));
}

export function getStagedDiff(cwd = process.cwd(), indexFile?: string): DiffResult {
  return toDiffResult(runDiffSync(diffArgs({ cached: true }), stagedDiffOptions(cwd, indexFile), 'Staged'));
}

function copyIndexToTempDir(cwd: string, prefix = 'commit-echo-index-'): { tempDir: string; indexFile: string } {
  const tempDir = mkdtempSync(join(tmpdir(), prefix));
  const indexFile = join(tempDir, 'index');

  try {
    const indexPath = getGitPath('index', cwd);
    if (existsSync(indexPath)) {
      copyFileSync(indexPath, indexFile);
    }
  } catch (err) {
    rmSync(tempDir, { recursive: true, force: true });
    throw err;
  }

  return { tempDir, indexFile };
}

export function createIndexSnapshot(cwd = process.cwd()): IndexSnapshot {
  const { tempDir, indexFile } = copyIndexToTempDir(cwd, 'commit-echo-index-snapshot-');

  return {
    path: indexFile,
    cleanup: () => rmSync(tempDir, { recursive: true, force: true }),
  };
}

/**
 * Check for tracked unstaged or non-ignored untracked changes without
 * constructing the full untracked-aware diff.
 */
export function hasUnstagedChanges(cwd = process.cwd()): boolean {
  const status = runGitSync(['status', '--porcelain=v1', '--untracked-files=all'], gitDiffOptions(cwd));
  return status.split('\n').some((line) => line.length >= 2 && line[1] !== ' ');
}

function getGitPath(path: string, cwd: string): string {
  return resolve(cwd, runGitSync(['rev-parse', '--git-path', path], gitPipeOptions(cwd)).trim());
}

function resolveRepoTopLevel(cwd: string): string {
  return runGitSync(['rev-parse', '--show-toplevel'], gitPipeOptions(cwd)).replace(/\n$/, '');
}

// Keeps each `git diff` argv well below the OS limit (ARG_MAX on POSIX, 32K chars for CreateProcess on Windows).
const PATHSPEC_CHUNK_BYTES = process.platform === 'win32' ? 16 * 1024 : 64 * 1024;

function chunkPathspecs(pathspecs: string[]): string[][] {
  const chunks: string[][] = [];
  let current: string[] = [];
  let currentBytes = 0;
  for (const pathspec of pathspecs) {
    const bytes = Buffer.byteLength(pathspec) + 1;
    if (current.length > 0 && currentBytes + bytes > PATHSPEC_CHUNK_BYTES) {
      chunks.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(pathspec);
    currentBytes += bytes;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

function getUntrackedDiff(repoRoot: string, cwd: string, prefix = ''): string {
  const untrackedEntries = listNulSeparated(['ls-files', '--others', '--exclude-standard', '-z'], repoRoot);

  const pathspecs: string[] = [];
  const unbornNestedEntries: string[] = [];
  for (const entry of untrackedEntries) {
    if (!entry.endsWith('/')) {
      pathspecs.push(entry);
      continue;
    }

    if (getHeadHash(resolve(repoRoot, entry)) !== undefined) {
      pathspecs.push(entry);
    } else {
      unbornNestedEntries.push(entry);
    }
  }

  const parts: string[] = [];
  if (pathspecs.length > 0) {
    const { tempDir, indexFile: tempIndex } = copyIndexToTempDir(cwd);
    try {
      const options = gitDiffOptions(repoRoot, { GIT_INDEX_FILE: tempIndex });
      stageIntentToAddInTempIndex(repoRoot, pathspecs, options.env);

      let totalBytes = 0;
      for (const chunk of chunkPathspecs(pathspecs)) {
        const part = runGitSync(diffArgs({ globalArgs: ['--literal-pathspecs'], pathspecs: chunk, prefix }), options);
        totalBytes += Buffer.byteLength(part);
        if (totalBytes > GIT_DIFF_MAX_BUFFER) throw oversizedDiffError('Unstaged');
        parts.push(part);
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }

  for (const nestedEntry of unbornNestedEntries) {
    parts.push(...diffUnbornNestedRepo(repoRoot, nestedEntry, prefix));
  }

  return joinDiffParts(parts.filter((part) => part.trim().length > 0));
}

// Files inside a nested repo without commits cannot be intent-to-added to the parent index, so they are diffed directly.
// Sub-repos that do have commits are diffed against their own HEAD, so staged and unstaged edits are both shown.
// `prefix` is the path of `repoRoot` relative to the outermost repo; every emitted header is relative to it.
function diffUnbornNestedRepo(repoRoot: string, nestedEntry: string, prefix: string): string[] {
  const nestedRoot = resolve(repoRoot, nestedEntry);
  const nestedPrefix = `${prefix}${nestedEntry}`;
  const gitlinks = new Map<string, string>();
  for (const line of runGitSync(['ls-files', '--stage', '-z'], gitDiffOptions(nestedRoot)).split('\0')) {
    const tab = line.indexOf('\t');
    if (tab === -1) continue;
    const [mode, sha] = line.slice(0, tab).split(' ');
    if (mode === '160000') gitlinks.set(line.slice(tab + 1), sha);
  }

  const parts: string[] = [];
  const entries = listNulSeparated(['ls-files', '--cached', '--others', '--exclude-standard', '-z'], nestedRoot);
  for (const entry of entries) {
    if (entry.endsWith('/')) {
      if (getHeadHash(resolve(nestedRoot, entry)) !== undefined) {
        parts.push(diffBornNestedRepo(nestedRoot, entry, nestedPrefix));
      } else {
        parts.push(...diffUnbornNestedRepo(nestedRoot, entry, nestedPrefix));
      }
    } else {
      const sha = gitlinks.get(entry);
      parts.push(
        sha
          ? diffGitlinkAgainstEmpty(`${nestedPrefix}${entry}`, sha)
          : diffUntrackedFileAgainstEmpty(nestedRoot, entry, nestedPrefix),
      );
    }
  }
  return parts;
}

function diffBornNestedRepo(repoRoot: string, nestedEntry: string, prefix: string): string {
  const nestedRoot = resolve(repoRoot, nestedEntry);
  const nestedPrefix = `${prefix}${nestedEntry}`;
  const trackedDiff = reRootRenameLines(
    runDiffSync([...diffArgs({ prefix: nestedPrefix }), 'HEAD'], gitDiffOptions(nestedRoot), 'Unstaged'),
    nestedPrefix,
  );
  const untrackedDiff = getUntrackedDiff(nestedRoot, nestedRoot, nestedPrefix);
  return joinDiffParts([trackedDiff, untrackedDiff].filter((part) => part.trim().length > 0));
}

function diffGitlinkAgainstEmpty(file: string, sha: string): string {
  return [
    `diff --git a/${file} b/${file}`,
    'new file mode 160000',
    `index 0000000..${sha.slice(0, 7)}`,
    '--- /dev/null',
    `+++ b/${file}`,
    '@@ -0,0 +1 @@',
    `+Subproject commit ${sha}`,
    '',
  ].join('\n');
}

function diffUntrackedFileAgainstEmpty(repoRoot: string, file: string, prefix: string): string {
  const result = spawnSync(
    getGitExecutable(),
    withDiffRendering([
      'diff',
      '--no-index',
      '--no-color',
      '--no-ext-diff',
      ...prefixArgs(prefix),
      '--',
      '/dev/null',
      file,
    ]),
    { ...gitDiffOptions(repoRoot), encoding: 'utf-8', stdio: 'pipe' },
  );
  // `git diff --no-index` exits 1 when the files differ, which is the expected case here.
  if (result.error) throw result.error;
  if (result.status !== 0 && result.status !== 1) {
    assertSpawnSucceeded(result, 'git diff --no-index');
  }
  return result.stdout;
}

function stageIntentToAddInTempIndex(cwd: string, pathspecs: string[], env: NodeJS.ProcessEnv): void {
  const addResult = spawnSync(
    getGitExecutable(),
    ['--literal-pathspecs', 'add', '--intent-to-add', '--pathspec-from-file=-', '--pathspec-file-nul'],
    {
      cwd,
      encoding: 'utf-8',
      env,
      input: `${pathspecs.join('\0')}\0`,
      maxBuffer: GIT_DIFF_MAX_BUFFER,
      stdio: 'pipe',
    },
  );
  assertSpawnSucceeded(addResult, 'git add --intent-to-add');
}

function assertSpawnSucceeded(result: SpawnSyncReturns<string>, label: string): void {
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const detail = [result.stderr, result.stdout].filter(Boolean).join('\n').trim();
    throw new Error(detail || `${label} exited with code ${result.status}`);
  }
}

// Parts are separated by a newline unless the previous part already ends with a line break (\n or \r).
function joinDiffParts(parts: string[]): string {
  return parts.reduce((combined, part) => {
    if (!combined) return part;
    return combined.endsWith('\n') || combined.endsWith('\r') ? combined + part : combined + '\n' + part;
  }, '');
}

export function getUnstagedDiff(cwd = process.cwd()): DiffResult {
  const repoRoot = resolveRepoTopLevel(cwd);
  const untrackedAwareDiff = translateOversizedDiffError('Unstaged', () => getUntrackedDiff(repoRoot, cwd));
  const trackedDiff = runDiffSync(diffArgs(), gitDiffOptions(repoRoot), 'Unstaged');
  const parts = [trackedDiff, untrackedAwareDiff].filter((part) => part.trim().length > 0);
  const diff = joinDiffParts(parts);
  return {
    diff,
    hasChanges: diff.length > 0,
    staged: false,
  };
}

function parseCommitOutput(output: string): CommitResult {
  const summary = output.trim().split('\n').find(Boolean) ?? '';
  const match = summary.match(/^\[(?:.+\s)?([a-f0-9]{7,})\]\s+(.+)$/i);

  return {
    hash: match?.[1] ?? '',
    summary: match?.[2] ?? summary,
    output,
  };
}

export function formatCommitMessage(message: string, body?: string): string {
  return body ? `${message}\n\n${body}` : message;
}

export function commit(message: string, body?: string, cwd = process.cwd(), indexFile?: string): CommitResult {
  const fullMessage = formatCommitMessage(message, body);
  const result = spawnSync(getGitExecutable(), ['commit', '-F', '-'], {
    cwd,
    encoding: 'utf-8',
    env: getGitEnv(indexFile ? { GIT_INDEX_FILE: indexFile } : {}),
    input: fullMessage,
    maxBuffer: GIT_DIFF_MAX_BUFFER,
    shell: false,
  });
  assertSpawnSucceeded(result, 'git commit');
  return parseCommitOutput(result.stdout);
}

export function getHeadHash(cwd = process.cwd()): string | undefined {
  try {
    return runGitSync(['rev-parse', '-q', '--verify', 'HEAD'], gitPipeOptions(cwd)).trim();
  } catch (err) {
    // Non-zero exit carries a numeric status; spawn failures (e.g. ENOENT) do not.
    if (typeof (err as { status?: unknown }).status === 'number') return undefined;
    throw err;
  }
}

/**
 * Renders the commit's changes the same way `git diff --cached` renders staged changes. Merges are compared
 * against their first parent, matching the base the staged diff was taken from.
 */
export function getCommitDiff(hash: string, cwd = process.cwd()): string {
  const options = gitDiffOptions(cwd);
  const [, firstParent] = runGitSync(['rev-list', '--parents', '-n', '1', hash], options).trim().split(' ');
  if (firstParent) {
    return runGitSync(withDiffRendering(['diff', '--no-color', '--no-ext-diff', firstParent, hash]), options);
  }
  return runGitSync(
    withDiffRendering(['show', '--no-color', '--no-ext-diff', '--format=', '--root', '-p', hash]),
    options,
  );
}

const MERGE_STATE_FILES = ['MERGE_HEAD', 'MERGE_MSG', 'MERGE_MODE'];

export type MergeState = { path: string; content: string }[];

/** Captures in-progress merge metadata, which `git commit` clears on success. */
export function snapshotMergeState(cwd = process.cwd()): MergeState {
  return MERGE_STATE_FILES.map((name) => getGitPath(name, cwd))
    .filter((path) => existsSync(path))
    .map((path) => ({ path, content: readFileSync(path, 'utf-8') }));
}

export function headRestoreArgs(newHash: string, previousHash: string | undefined): string[] {
  return previousHash ? ['update-ref', 'HEAD', previousHash, newHash] : ['update-ref', '-d', 'HEAD', newHash];
}

/**
 * Moves HEAD back from `newHash` to `previousHash` (or unborn when undefined), only if it still points at `newHash`,
 * then restores any merge metadata captured before the commit.
 */
export function rollbackHead(
  newHash: string,
  previousHash: string | undefined,
  cwd = process.cwd(),
  mergeState: MergeState = [],
): void {
  runGitSync(headRestoreArgs(newHash, previousHash), { cwd, env: getGitEnv() });
  for (const { path, content } of mergeState) {
    writeFileSync(path, content, 'utf-8');
  }
}

function readGitOutputOr(args: string[], fallback: string, cwd: string): string {
  try {
    return runGitSync(args, { cwd, env: getGitEnv(), stdio: 'pipe' }).trim();
  } catch {
    return fallback;
  }
}

export function getBranchName(cwd = process.cwd()): string {
  return (
    readGitOutputOr(['symbolic-ref', '--quiet', '--short', 'HEAD'], '', cwd) ||
    readGitOutputOr(['rev-parse', '--abbrev-ref', 'HEAD'], 'unknown', cwd)
  );
}

export function getLastCommitMessage(cwd = process.cwd()): string {
  return readGitOutputOr(['log', '-1', '--format=%s'], '', cwd);
}
