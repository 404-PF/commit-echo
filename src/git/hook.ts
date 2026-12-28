import { randomUUID } from 'node:crypto';
import { chmod, copyFile, lstat, mkdir, readFile, readlink, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import type { CommitEntry, Config, Suggestion, StyleProfile } from '../types.js';
import {
  checkGitRepo,
  checkGitRepoWithSignal,
  getCommitDiff,
  getHeadHash,
  formatCommitMessage,
  getStagedDiffWithSignal,
  isSameDiff,
  runGitSync,
} from './diff.js';
import type { DiffResult } from './diff.js';
import { loadConfig } from '../config/store.js';
import { appendEntry, buildProfile } from '../history/store.js';
import { generateSuggestions } from '../llm/client.js';
import { DEFAULT_PROVIDER_REQUEST_TIMEOUT_MS } from '../providers/request.js';
import { getErrorMessage, hasErrorCode } from '../utils/errors.js';

const MANAGED_HOOK_MARKER = '# commit-echo managed hook';
const PREPARE_COMMIT_MSG_HOOK_NAME = 'prepare-commit-msg';
const POST_COMMIT_HOOK_NAME = 'post-commit';
const PENDING_HOOK_ENTRY_FILE = 'commit-echo-pending-entry.json';
const BACKUP_OWNER_MARKER = '# commit-echo managed backup';
// Provider headers and body reads each get their own timeout budget, so one request can take up to twice that.
const PREPARE_COMMIT_MSG_HOOK_TIMEOUT_MS = 2 * DEFAULT_PROVIDER_REQUEST_TIMEOUT_MS + 5_000;

export interface PrepareCommitMsgHookArgs {
  messageFile: string;
  source?: string;
  sha?: string;
}

export interface PostCommitHookDeps {
  checkGitRepo: () => void;
  readHeadHash: () => string | undefined;
  readCommitMessage: (hash: string) => string;
  readCommitDiff: (hash: string) => string;
  readPendingEntryFile: () => Promise<string>;
  appendHistoryEntry: (entry: CommitEntry) => Promise<void>;
  removePendingEntryFile: () => Promise<void>;
  warn: (message: string) => void;
}

export interface PrepareCommitMsgHookDeps {
  checkGitRepo: (signal?: AbortSignal) => void | Promise<void>;
  loadConfig: () => Promise<Config>;
  getStagedDiff: (signal?: AbortSignal) => DiffResult | Promise<DiffResult>;
  buildProfile: (historySize: number) => Promise<StyleProfile>;
  generateSuggestions: typeof generateSuggestions;
  readMessageFile: (messageFile: string) => Promise<string>;
  writeMessageFile: (messageFile: string, content: string) => Promise<void>;
  writePendingEntryFile: (content: string) => Promise<void>;
  removePendingEntryFile: () => Promise<void>;
  warn: (message: string) => void;
  timeoutMs?: number;
}

export interface InstalledCommitHooks {
  prepareCommitMsgPath: string;
  postCommitPath: string;
}

export interface UninstalledCommitHooks {
  restored: string[];
  removed: string[];
  skipped: string[];
  missing: string[];
  unreadable: string[];
}

function resolveGitPath(gitPath: string): string {
  return runGitSync(['rev-parse', '--git-path', gitPath]).trim();
}

interface HookPaths {
  hookPath: string;
  backupPath: string;
  legacyBackupSuffix: string;
  ownerPath: string;
}

function resolveHookPaths(hookName: string): HookPaths {
  const gitHookPath = resolveGitPath(`hooks/${hookName}`);
  const hookPath = resolve(gitHookPath);
  const backupPath = `${hookPath}.commit-echo.bak`;

  return {
    hookPath,
    backupPath,
    // Older hooks embedded the raw git path, whose leading relative segments depended on cwd.
    legacyBackupSuffix: legacyPathSuffix(`${gitHookPath}.commit-echo.bak`),
    ownerPath: `${backupPath}.owner`,
  };
}

function resolvePendingEntryPath(): string {
  return resolveGitPath(PENDING_HOOK_ENTRY_FILE);
}

async function lstatIfExists(path: string): Promise<Awaited<ReturnType<typeof lstat>> | null> {
  try {
    return await lstat(path);
  } catch (error) {
    if (hasErrorCode(error, 'ENOENT')) {
      return null;
    }
    throw error;
  }
}

function buildManagedHookMarker(hookName: string): string {
  return `${MANAGED_HOOK_MARKER} ${hookName}`;
}

function toShellPath(value: string): string {
  return value.replace(/\\/g, '/');
}

function normalizeHookPath(value: string): string {
  return toShellPath(value).replace(/\/+/g, '/');
}

function shellQuoteLiteral(value: string): string {
  // POSIX-safe single-quote escaping: 'abc' -> 'abc', a'b -> 'a'"'"'b'
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

function shellPathForPlatform(value: string): string {
  return process.platform === 'win32' ? toShellPath(value) : value;
}

function shellQuote(value: string): string {
  return shellQuoteLiteral(shellPathForPlatform(value));
}

function legacyPathSuffix(value: string): string {
  const normalized = normalizeHookPath(value);
  const gitDirectoryIndex = normalized.lastIndexOf('/.git/');
  if (gitDirectoryIndex >= 0) {
    return normalized.slice(gitDirectoryIndex + 1);
  }
  const gitDirectoryStart = normalized.indexOf('.git/');
  if (gitDirectoryStart >= 0) {
    return normalized.slice(gitDirectoryStart);
  }
  const hooksDirectoryIndex = normalized.lastIndexOf('/hooks/');
  if (hooksDirectoryIndex >= 0) {
    return normalized.slice(hooksDirectoryIndex + 1);
  }
  return normalized.replace(/^(?:\.\.\/)+/, '');
}

function isManagedHookContent(hookName: string, content: string): boolean {
  const lines = content.split(/\r?\n/);
  return lines[0] === '#!/bin/sh' && lines[1] === buildManagedHookMarker(hookName);
}

function referencesBackupPath(content: string, backupPath: string, legacyBackupSuffix: string): boolean {
  if (content.includes(shellQuote(backupPath))) {
    return true;
  }

  const backupLine = content.split(/\r?\n/).find((line) => line.startsWith('if [ -f '));
  if (!backupLine) {
    return false;
  }

  const match = backupLine.match(/^if \[ -f '([^']+)' \];/);
  if (!match) {
    return false;
  }

  const referencedPath = normalizeHookPath(match[1]);
  return referencedPath === legacyBackupSuffix || referencedPath.endsWith(`/${legacyBackupSuffix}`);
}

export function shouldSkipPrepareCommitMsgHook(source = ''): boolean {
  return source === 'message' || source === 'merge' || source === 'squash' || source === 'commit';
}

async function clearPendingEntryFile(removePendingEntryFile: () => Promise<void>): Promise<void> {
  try {
    await removePendingEntryFile();
  } catch {
    // Ignore cleanup errors in hook flows.
  }
}

const GIT_AUTO_COMMENT_CHAR_CANDIDATES = '#;@!$%^&|:';

export function readGitCommentChar(): string {
  try {
    return runGitSync(['config', '--get', 'core.commentChar']).replace(/\r?\n$/, '') || '#';
  } catch {
    return '#';
  }
}

function resolveCommentChar(commentChar: string, lines: string[]): string {
  if (commentChar !== 'auto') {
    return commentChar;
  }
  return (
    [...GIT_AUTO_COMMENT_CHAR_CANDIDATES].find((candidate) => !lines.some((line) => line.startsWith(candidate))) ?? '#'
  );
}

export function buildHookCommitMessage(selected: Suggestion, existingContent = '', commentChar = '#'): string {
  const bodyLines = (selected.body?.replace(/^\n+/, '') ?? '').split('\n');
  const activeCommentChar = resolveCommentChar(commentChar, [
    selected.message,
    ...bodyLines,
    ...existingContent.split('\n'),
  ]);
  // Only lines starting with git's active comment character are stripped, so indent them to keep them.
  const escapeLine = (line: string) => (activeCommentChar && line.startsWith(activeCommentChar) ? ` ${line}` : line);
  const subject = escapeLine(selected.message);
  const body = bodyLines.map(escapeLine).join('\n');
  const message = formatCommitMessage(subject, body);

  if (!existingContent) {
    return message;
  }

  return `${message}\n\n${existingContent}`;
}

function buildBackupRunLine(quotedBackupPath: string): string {
  return `if [ -f ${quotedBackupPath} ]; then if [ -x ${quotedBackupPath} ]; then ${quotedBackupPath} "$@" || exit $?; else sh ${quotedBackupPath} "$@" || exit $?; fi; fi`;
}

function buildHookRunner(hookName: string, quotedCliPath: string): string {
  const quotedHookName = shellQuote(hookName);
  const quotedNodePath = shellQuote(process.execPath);
  const commitEchoRun = `command -v commit-echo >/dev/null 2>&1; then commit-echo hook ${quotedHookName} "$@"`;

  return `if [ -f ${quotedCliPath} ]; then if [ -x ${quotedNodePath} ]; then ${quotedNodePath} ${quotedCliPath} hook ${quotedHookName} "$@"; elif command -v node >/dev/null 2>&1; then node ${quotedCliPath} hook ${quotedHookName} "$@"; elif ${commitEchoRun}; fi; elif ${commitEchoRun}; fi`;
}

export function buildHookScript(hookName: string, cliPath: string, backupPath?: string): string {
  const quotedCliPath = shellQuote(cliPath);
  const quotedBackupPath = backupPath ? shellQuote(backupPath) : '';

  return [
    '#!/bin/sh',
    buildManagedHookMarker(hookName),
    quotedBackupPath ? buildBackupRunLine(quotedBackupPath) : '',
    buildHookRunner(hookName, quotedCliPath),
    '',
  ]
    .filter((line) => line.length > 0)
    .join('\n');
}

async function stageCopyOfPath(
  source: string,
  stats: Awaited<ReturnType<typeof lstat>>,
  stagedPath: string,
): Promise<void> {
  if (stats.isSymbolicLink()) {
    await symlink(await readlink(source, 'utf8'), stagedPath, 'file');
  } else {
    await copyFile(source, stagedPath);
    await chmod(stagedPath, Number(stats.mode) & 0o7777);
  }
}

async function withStagedPath(
  targetPath: string,
  tempTag: string,
  write: (stagedPath: string) => Promise<void>,
  commit: (stagedPath: string) => Promise<void>,
): Promise<void> {
  const stagedPath = `${targetPath}.tmp-${tempTag}${randomUUID()}`;
  try {
    await write(stagedPath);
    await commit(stagedPath);
  } finally {
    await rm(stagedPath, { force: true }).catch(() => {});
  }
}

async function backupHook(
  hookPath: string,
  backupPath: string,
  hookStats: Awaited<ReturnType<typeof lstat>>,
): Promise<void> {
  await withStagedPath(
    backupPath,
    '',
    (stagedPath) => stageCopyOfPath(hookPath, hookStats, stagedPath),
    (stagedPath) => rename(stagedPath, backupPath),
  );
}

async function writeBackupOwner(ownerPath: string): Promise<void> {
  await withStagedPath(
    ownerPath,
    '',
    (stagedPath) => writeFile(stagedPath, `${BACKUP_OWNER_MARKER}\n`, 'utf-8'),
    (stagedPath) => rename(stagedPath, ownerPath),
  );
}

async function replacePreparedPath(preparedPath: string, targetPath: string): Promise<void> {
  const displacedPath = `${targetPath}.tmp-restore-${randomUUID()}`;
  const targetStats = await lstatIfExists(targetPath);
  let displaced = false;

  try {
    if (targetStats) {
      await rename(targetPath, displacedPath);
      displaced = true;
    }
    await rename(preparedPath, targetPath);
  } catch (error) {
    if (displaced) {
      await rename(displacedPath, targetPath).catch(() => {});
    }
    throw error;
  }

  if (displaced) {
    await rm(displacedPath, { force: true });
  }
}

async function restoreHookBackup(
  hookPath: string,
  backupPath: string,
  backupStats: Awaited<ReturnType<typeof lstat>>,
  ownerPath?: string,
): Promise<void> {
  if (!backupStats.isFile() && !backupStats.isSymbolicLink()) {
    throw new Error(`Refusing to restore non-regular hook backup at ${backupPath}`);
  }

  await withStagedPath(
    hookPath,
    'restore-',
    (stagedPath) => stageCopyOfPath(backupPath, backupStats, stagedPath),
    (stagedPath) => replacePreparedPath(stagedPath, hookPath),
  );

  await rm(backupPath, { force: true });
  if (ownerPath) {
    await rm(ownerPath, { force: true });
  }
}

type PathSnapshot =
  | { kind: 'missing' }
  | { kind: 'file'; content: Buffer; mode: number }
  | { kind: 'symlink'; target: string };

async function snapshotPath(path: string): Promise<PathSnapshot> {
  const stats = await lstatIfExists(path);
  if (!stats) {
    return { kind: 'missing' };
  }
  if (stats.isSymbolicLink()) {
    return { kind: 'symlink', target: await readlink(path, 'utf8') };
  }
  if (!stats.isFile()) {
    throw new Error(`Expected a file or symlink at ${path}`);
  }
  return { kind: 'file', content: await readFile(path), mode: Number(stats.mode) & 0o7777 };
}

async function restoreSnapshot(path: string, snapshot: PathSnapshot): Promise<void> {
  if (snapshot.kind === 'missing') {
    await rm(path, { force: true });
    return;
  }

  await withStagedPath(
    path,
    'rollback-',
    async (stagedPath) => {
      if (snapshot.kind === 'symlink') {
        await symlink(snapshot.target, stagedPath, 'file');
      } else {
        await writeFile(stagedPath, snapshot.content);
        await chmod(stagedPath, snapshot.mode);
      }
    },
    (stagedPath) => replacePreparedPath(stagedPath, path),
  );
}

interface InstalledHookChange {
  path: string;
  rollback: () => Promise<void>;
}

interface ManagedHookState {
  hookPath: string;
  backupPath: string;
  ownerPath: string;
  hookSnapshot: PathSnapshot;
  backupSnapshot: PathSnapshot;
  ownerSnapshot: PathSnapshot;
  isManagedHook: boolean;
  hasBackup: boolean;
  hasOwner: boolean;
  validOwner: boolean;
  referencesBackup: boolean;
}

async function inspectManagedHook(hookName: string): Promise<ManagedHookState> {
  const { hookPath, backupPath, legacyBackupSuffix, ownerPath } = resolveHookPaths(hookName);
  const hookSnapshot = await snapshotPath(hookPath);
  const backupSnapshot = await snapshotPath(backupPath);
  const ownerSnapshot = await snapshotPath(ownerPath);
  const existingHook = hookSnapshot.kind === 'file' ? hookSnapshot.content.toString('utf8') : '';
  const isManagedHook = hookSnapshot.kind === 'file' && isManagedHookContent(hookName, existingHook);

  return {
    hookPath,
    backupPath,
    ownerPath,
    hookSnapshot,
    backupSnapshot,
    ownerSnapshot,
    isManagedHook,
    hasBackup: backupSnapshot.kind !== 'missing',
    hasOwner: ownerSnapshot.kind !== 'missing',
    validOwner: ownerSnapshot.kind === 'file' && ownerSnapshot.content.toString('utf8').trim() === BACKUP_OWNER_MARKER,
    referencesBackup: isManagedHook && referencesBackupPath(existingHook, backupPath, legacyBackupSuffix),
  };
}

function validateManagedHookBackup(state: ManagedHookState): void {
  if (state.hasOwner && !state.validOwner) {
    throw new Error(
      `Refusing to use invalid backup ownership marker at ${state.ownerPath}; remove that file to reinstall the hook.`,
    );
  }
  if (state.hasBackup && !state.isManagedHook && !state.validOwner) {
    throw new Error(`Refusing to overwrite existing backup at ${state.backupPath}`);
  }
  if (
    state.validOwner &&
    state.backupSnapshot.kind !== 'missing' &&
    state.hookSnapshot.kind !== 'missing' &&
    !state.isManagedHook
  ) {
    throw new Error(
      `Refusing to reinstall over replaced hook at ${state.hookPath}; it still has the original hook backup at ${state.backupPath}. Restore the managed hook or remove the replacement and retry.`,
    );
  }
  if (state.hasBackup && state.isManagedHook && !state.referencesBackup && !state.validOwner) {
    throw new Error(`Refusing to use unowned backup at ${state.backupPath}`);
  }
}

async function prepareManagedHookBackup(state: ManagedHookState): Promise<void> {
  const isReplacement = state.hookSnapshot.kind !== 'missing' && !state.isManagedHook;
  if (isReplacement && state.validOwner) {
    await rm(state.backupPath, { force: true });
    await rm(state.ownerPath, { force: true });
  }

  const latestBackupStats = await lstatIfExists(state.backupPath);
  if (state.hookSnapshot.kind !== 'missing' && !state.isManagedHook && !latestBackupStats) {
    await backupHook(state.hookPath, state.backupPath, await lstat(state.hookPath));
    await writeBackupOwner(state.ownerPath);
  } else if (state.isManagedHook && latestBackupStats && state.referencesBackup && !state.validOwner) {
    // Adopt backups created by older commit-echo versions so future uninstall
    // operations can distinguish them from user-owned collision files.
    await writeBackupOwner(state.ownerPath);
  }
}

async function installManagedHook(hookName: string, cliPath: string): Promise<InstalledHookChange> {
  const state = await inspectManagedHook(hookName);
  await mkdir(dirname(state.hookPath), { recursive: true });
  validateManagedHookBackup(state);

  try {
    await prepareManagedHookBackup(state);

    const effectiveBackupStats = await lstatIfExists(state.backupPath);
    const script = buildHookScript(hookName, cliPath, effectiveBackupStats ? state.backupPath : undefined);
    await withStagedPath(
      state.hookPath,
      'install-',
      async (stagedPath) => {
        await writeFile(stagedPath, `${script}\n`, 'utf-8');
        await chmod(stagedPath, 0o755);
      },
      (stagedPath) => replacePreparedPath(stagedPath, state.hookPath),
    );
  } catch (error) {
    await restoreSnapshot(state.ownerPath, state.ownerSnapshot).catch(() => {});
    await restoreSnapshot(state.backupPath, state.backupSnapshot).catch(() => {});
    await restoreSnapshot(state.hookPath, state.hookSnapshot).catch(() => {});
    throw error;
  }

  return {
    path: state.hookPath,
    rollback: async () => {
      await restoreSnapshot(state.ownerPath, state.ownerSnapshot);
      await restoreSnapshot(state.backupPath, state.backupSnapshot);
      await restoreSnapshot(state.hookPath, state.hookSnapshot);
    },
  };
}

type HookUninstallAction = 'restored' | 'removed' | 'skipped' | 'missing' | 'unreadable';

interface HookUninstallState {
  hookPath: string;
  backupPath: string;
  ownerPath: string;
  hookStats: Awaited<ReturnType<typeof lstat>> | null;
  backupStats: Awaited<ReturnType<typeof lstat>> | null;
  hookContent: string;
  isManagedHook: boolean;
  backupIsOwned: boolean;
}

async function inspectHookForUninstall(hookName: string, paths: HookPaths): Promise<HookUninstallState | null> {
  const { hookPath, backupPath, ownerPath } = paths;
  const hookStats = await lstatIfExists(hookPath);
  const backupStats = await lstatIfExists(backupPath);
  const ownerStats = await lstatIfExists(ownerPath);
  let isManagedHook = false;
  let hookContent = '';

  if (hookStats) {
    try {
      hookContent = await readFile(hookPath, 'utf-8');
      isManagedHook = isManagedHookContent(hookName, hookContent);
    } catch {
      return null;
    }
  }

  let ownerIsValid = false;
  if (ownerStats) {
    try {
      ownerIsValid =
        !ownerStats.isSymbolicLink() && (await readFile(ownerPath, 'utf-8')).trim() === BACKUP_OWNER_MARKER;
    } catch {
      return null;
    }
  }

  if (backupStats && !backupStats.isFile() && !backupStats.isSymbolicLink()) {
    return null;
  }

  const backupIsOwned = Boolean(
    backupStats &&
    (ownerIsValid || (isManagedHook && referencesBackupPath(hookContent, backupPath, paths.legacyBackupSuffix))),
  );

  return { hookPath, backupPath, ownerPath, hookStats, backupStats, hookContent, isManagedHook, backupIsOwned };
}

async function restoreOwnedHookBackup(state: HookUninstallState): Promise<'restored' | 'unreadable' | null> {
  const backupStats = state.backupStats;
  if (
    !backupStats ||
    !state.backupIsOwned ||
    // An existing non-managed path may be a user replacement even when empty.
    !(state.isManagedHook || !state.hookStats)
  ) {
    return null;
  }

  try {
    await restoreHookBackup(state.hookPath, state.backupPath, backupStats, state.ownerPath);
    return 'restored';
  } catch {
    return 'unreadable';
  }
}

async function uninstallManagedHook(hookName: string): Promise<{ path: string; action: HookUninstallAction }> {
  const paths = resolveHookPaths(hookName);
  const state = await inspectHookForUninstall(hookName, paths);
  const { hookPath } = paths;
  if (!state) {
    return { path: hookPath, action: 'unreadable' };
  }

  const restoreAction = await restoreOwnedHookBackup(state);
  if (restoreAction) {
    return { path: hookPath, action: restoreAction };
  }

  if (state.isManagedHook) {
    await rm(state.hookPath, { force: true });
    await rm(state.ownerPath, { force: true });
    return { path: hookPath, action: 'removed' };
  }

  return { path: hookPath, action: state.hookStats ? 'skipped' : 'missing' };
}

export async function installCommitHooks(cliPath = process.argv[1] ?? 'dist/index.js'): Promise<InstalledCommitHooks> {
  const resolvedCliPath =
    cliPath === process.argv[1] ? fileURLToPath(new URL('../index.js', import.meta.url)) : cliPath;

  checkGitRepo();
  let postCommit: InstalledHookChange | undefined;
  let prepareCommitMsg: InstalledHookChange | undefined;
  try {
    postCommit = await installManagedHook(POST_COMMIT_HOOK_NAME, resolvedCliPath);
    prepareCommitMsg = await installManagedHook(PREPARE_COMMIT_MSG_HOOK_NAME, resolvedCliPath);
  } catch (error) {
    await prepareCommitMsg?.rollback().catch(() => {});
    await postCommit?.rollback().catch(() => {});
    throw error;
  }

  return { prepareCommitMsgPath: prepareCommitMsg.path, postCommitPath: postCommit.path };
}

export async function uninstallCommitHooks(): Promise<UninstalledCommitHooks> {
  checkGitRepo();

  const buckets: Record<HookUninstallAction, string[]> = {
    restored: [],
    removed: [],
    skipped: [],
    missing: [],
    unreadable: [],
  };
  for (const hookName of [PREPARE_COMMIT_MSG_HOOK_NAME, POST_COMMIT_HOOK_NAME]) {
    let result: { path: string; action: HookUninstallAction };
    try {
      result = await uninstallManagedHook(hookName);
    } catch {
      result = { path: resolveHookPaths(hookName).hookPath, action: 'unreadable' };
    }
    buckets[result.action].push(result.path);
  }

  return buckets;
}

function buildPendingHookEntry(config: Config, diff: string): string {
  return JSON.stringify({
    timestamp: new Date().toISOString(),
    diff,
    model: config.model,
    provider: config.provider,
  });
}

export function getStagedDiffForPrepareHook(signal?: AbortSignal): Promise<DiffResult> {
  return getStagedDiffWithSignal(process.cwd(), process.env.GIT_INDEX_FILE, signal);
}

interface HookDeadline {
  signal: AbortSignal;
  ensureWithinDeadline: () => void;
  readonly timedOut: boolean;
  readonly timeoutError: Error | undefined;
  expired: Promise<never>;
  dispose: () => void;
}

function createHookDeadline(timeoutMs: number): HookDeadline {
  const controller = new AbortController();
  const deadline = Date.now() + timeoutMs;
  let timeoutError: Error | undefined;
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;

  const abortForTimeout = () => {
    if (timedOut) {
      return;
    }
    timedOut = true;
    timeoutError = new Error('timed out after ' + timeoutMs + 'ms; leaving commit message unchanged.');
    controller.abort(timeoutError);
  };

  const ensureWithinDeadline = () => {
    if (controller.signal.aborted) {
      throw controller.signal.reason instanceof Error
        ? controller.signal.reason
        : (timeoutError ?? new Error('commit-echo hook request was cancelled'));
    }

    if (Date.now() >= deadline) {
      abortForTimeout();
      throw timeoutError!;
    }
  };

  const expired = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => {
      abortForTimeout();
      reject(timeoutError!);
    }, timeoutMs);
  });

  return {
    signal: controller.signal,
    ensureWithinDeadline,
    get timedOut() {
      return timedOut;
    },
    get timeoutError() {
      return timeoutError;
    },
    expired,
    dispose: () => {
      if (timeoutId) clearTimeout(timeoutId);
    },
  };
}

interface GeneratedHookMessage {
  config: Config;
  diff: string;
  selected: Suggestion;
}

async function generateHookMessage(
  deps: PrepareCommitMsgHookDeps,
  deadline: HookDeadline,
): Promise<GeneratedHookMessage | null> {
  await deps.checkGitRepo(deadline.signal);
  deadline.ensureWithinDeadline();

  let config: Config;
  try {
    config = await deps.loadConfig();
  } catch (err) {
    deadline.ensureWithinDeadline();
    return skipHook(
      deps,
      hasErrorCode(err, 'ENOENT')
        ? 'commit-echo hook: no configuration found; skipping.'
        : `commit-echo hook: could not load configuration: ${getErrorMessage(err)}; skipping.`,
    );
  }
  deadline.ensureWithinDeadline();

  const diffResult = await deps.getStagedDiff(deadline.signal);
  deadline.ensureWithinDeadline();

  if (!diffResult.hasChanges) {
    return skipHook(deps);
  }

  const profile = await deps.buildProfile(config.historySize);
  deadline.ensureWithinDeadline();

  const { suggestions } = await deps.generateSuggestions(config, diffResult.diff, { profile, signal: deadline.signal });
  deadline.ensureWithinDeadline();

  const selected = suggestions[0];
  if (!selected) {
    return skipHook(deps, 'commit-echo hook: no suggestions were generated; leaving commit message unchanged.');
  }

  return { config, diff: diffResult.diff, selected };
}

async function skipHook(deps: PrepareCommitMsgHookDeps, warning?: string): Promise<null> {
  if (warning) {
    deps.warn(warning);
  }
  await clearPendingEntryFile(deps.removePendingEntryFile);
  return null;
}

async function settleTimedOutHookOperation({
  deps,
  messageFile,
  hookOperation,
  messageWriteAttempted,
  originalMessage,
}: {
  deps: PrepareCommitMsgHookDeps;
  messageFile: string;
  hookOperation: Promise<void> | undefined;
  messageWriteAttempted: boolean;
  originalMessage: string | undefined;
}): Promise<string | undefined> {
  if (messageWriteAttempted) {
    await hookOperation?.catch(() => {});
  } else {
    void hookOperation?.catch(() => {});
  }

  if (messageWriteAttempted && originalMessage !== undefined) {
    try {
      await deps.writeMessageFile(messageFile, originalMessage);
    } catch (err) {
      return getErrorMessage(err);
    }
  }
  return undefined;
}

export async function runPrepareCommitMsgHook(
  args: PrepareCommitMsgHookArgs,
  deps: PrepareCommitMsgHookDeps = {
    checkGitRepo: checkGitRepoWithSignal,
    loadConfig,
    getStagedDiff: getStagedDiffForPrepareHook,
    buildProfile,
    generateSuggestions,
    readMessageFile: async (messageFile) => readFile(messageFile, 'utf-8'),
    writeMessageFile: async (messageFile, content) => writeFile(messageFile, content, 'utf-8'),
    writePendingEntryFile: async (content) => writeFile(resolvePendingEntryPath(), content, 'utf-8'),
    removePendingEntryFile: async () => rm(resolvePendingEntryPath(), { force: true }),
    warn: (message) => console.warn(message),
  },
): Promise<void> {
  if (shouldSkipPrepareCommitMsgHook(args.source)) {
    await clearPendingEntryFile(deps.removePendingEntryFile);
    return;
  }

  // Read before the deadline starts so the synchronous git spawn does not count against the timeout.
  const commentChar = readGitCommentChar();
  const timeoutMs = deps.timeoutMs ?? PREPARE_COMMIT_MSG_HOOK_TIMEOUT_MS;
  const deadline = createHookDeadline(timeoutMs);
  let originalMessage: string | undefined;
  let messageWriteAttempted = false;

  let hookOperation: Promise<void> | undefined;

  try {
    hookOperation = (async () => {
      const generated = await generateHookMessage(deps, deadline);
      if (!generated) {
        return;
      }

      originalMessage = await deps.readMessageFile(args.messageFile);
      deadline.ensureWithinDeadline();

      const nextContent = buildHookCommitMessage(generated.selected, originalMessage, commentChar);
      deadline.ensureWithinDeadline();
      messageWriteAttempted = true;
      await deps.writeMessageFile(args.messageFile, nextContent);
      deadline.ensureWithinDeadline();

      await deps.writePendingEntryFile(buildPendingHookEntry(generated.config, generated.diff));
      deadline.ensureWithinDeadline();
    })();

    await Promise.race([hookOperation, deadline.expired]);
  } catch (err) {
    let message = getErrorMessage(err);
    if (deadline.timedOut) {
      const restoreError = await settleTimedOutHookOperation({
        deps,
        messageFile: args.messageFile,
        hookOperation,
        messageWriteAttempted,
        originalMessage,
      });
      message = restoreError
        ? `timed out after ${timeoutMs}ms; restoring the original message also failed (${restoreError}); the file may still contain the suggestion.`
        : (deadline.timeoutError?.message ?? message);
    }

    await clearPendingEntryFile(deps.removePendingEntryFile);
    deps.warn('commit-echo hook: ' + message);
  } finally {
    deadline.dispose();
  }
}

function parsePendingHookEntry(raw: string, warn: PostCommitHookDeps['warn']): CommitEntry | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      warn('commit-echo hook: invalid pending hook entry; clearing stale state.');
      return undefined;
    }
    return parsed as CommitEntry;
  } catch {
    warn('commit-echo hook: invalid pending hook entry; clearing stale state.');
    return undefined;
  }
}

function resolveRecordedDiff(deps: PostCommitHookDeps, pending: CommitEntry, head: string): string {
  try {
    const committedDiff = deps.readCommitDiff(head);
    if (!isSameDiff(pending.diff, committedDiff)) {
      deps.warn('commit-echo hook: committed changes differ from the analyzed diff; recording the committed diff.');
      return committedDiff;
    }
  } catch {
    deps.warn('commit-echo hook: could not read committed diff; recording the analyzed diff.');
  }
  return pending.diff;
}

export async function runPostCommitHook(
  deps: PostCommitHookDeps = {
    checkGitRepo,
    readHeadHash: () => getHeadHash(),
    readCommitMessage: (hash) => runGitSync(['log', '-1', '--pretty=%B', hash]).trim(),
    readCommitDiff: (hash) => getCommitDiff(hash),
    readPendingEntryFile: async () => readFile(resolvePendingEntryPath(), 'utf-8'),
    appendHistoryEntry: appendEntry,
    removePendingEntryFile: async () => rm(resolvePendingEntryPath(), { force: true }),
    warn: (message) => console.warn(message),
  },
): Promise<void> {
  try {
    deps.checkGitRepo();

    const rawEntry = await deps.readPendingEntryFile().catch(() => '');
    if (!rawEntry) {
      return;
    }

    const pending = parsePendingHookEntry(rawEntry, deps.warn);
    if (!pending) {
      return;
    }

    const head = deps.readHeadHash();
    if (!head) {
      return;
    }

    const message = deps.readCommitMessage(head).trim();
    if (!message) {
      return;
    }

    const entry: CommitEntry = {
      timestamp: pending.timestamp,
      message,
      diff: resolveRecordedDiff(deps, pending, head),
      model: pending.model,
      provider: pending.provider,
    };

    await deps.appendHistoryEntry(entry);
  } catch (err) {
    const message = getErrorMessage(err);
    deps.warn(`commit-echo hook: ${message}`);
  } finally {
    await clearPendingEntryFile(deps.removePendingEntryFile);
  }
}

export async function runHookByName(
  hookName: string,
  args: { messageFile?: string; source?: string; sha?: string } = {},
): Promise<void> {
  if (hookName === PREPARE_COMMIT_MSG_HOOK_NAME) {
    if (!args.messageFile) {
      throw new Error('prepare-commit-msg requires a message file path');
    }
    await runPrepareCommitMsgHook({ messageFile: args.messageFile, source: args.source, sha: args.sha });
    return;
  }

  if (hookName === POST_COMMIT_HOOK_NAME) {
    await runPostCommitHook();
    return;
  }

  throw new Error(`Unsupported hook: ${hookName}`);
}
