import { readFile, open, unlink, rename, link } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { hasErrorCode } from '../utils/errors.js';
import { PRIVATE_FILE_MODE } from '../config/store.js';

const HISTORY_LOCK_RETRY_MS = 25;
const HISTORY_LOCK_STALE_MS = 60_000;
const HISTORY_LOCK_TIMEOUT_MS = HISTORY_LOCK_STALE_MS + 10_000;
const HISTORY_LOCK_HEARTBEAT_MS = 15_000;
const HISTORY_LOCK_TAKEOVER_SUFFIX = '.takeover';
export const HISTORY_LOCK_LEASE_LOST_MESSAGE = 'Commit history lock lease was lost while updating history';
export const HISTORY_LOCK_OWNERSHIP_LOST_MESSAGE = 'Commit history lock was taken over while updating history';

function isHistoryLockStale(mtimeMs: number, now: number): boolean {
  return now - mtimeMs > HISTORY_LOCK_STALE_MS;
}

function historyLockTakeoverPath(lockPath: string): string {
  return `${lockPath}${HISTORY_LOCK_TAKEOVER_SUFFIX}`;
}

function historyLockTimeoutError(historyPath: string): Error {
  return new Error(`Timed out waiting to update commit history: ${historyPath}`);
}

function isRetryableHistoryLockError(error: unknown): boolean {
  if (hasErrorCode(error, 'EEXIST')) return true;
  if (process.platform !== 'win32') return false;

  // libuv maps Windows sharing violations to EBUSY. Keep ordinary permission
  // failures as errors instead of misclassifying them as lock contention.
  return hasErrorCode(error, 'EBUSY');
}

async function ignoreMissingFile<T>(operation: () => Promise<T>): Promise<T | undefined> {
  try {
    return await operation();
  } catch (error) {
    if (!hasErrorCode(error, 'ENOENT')) throw error;
    return undefined;
  }
}

async function unlinkIfExists(path: string): Promise<void> {
  await ignoreMissingFile(() => unlink(path));
}

function waitForHistoryLockRetry(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, HISTORY_LOCK_RETRY_MS));
}

async function waitForHistoryLockRetryOrTimeout(historyPath: string, deadline: number): Promise<void> {
  if (Date.now() >= deadline) throw historyLockTimeoutError(historyPath);
  await waitForHistoryLockRetry();
}

function maintainHistoryLockLease(lock: FileHandle): () => Promise<void> {
  let renewal: Promise<void> | undefined;
  let renewalError: unknown;
  const renew = () => {
    const now = new Date();
    renewal = lock.utimes(now, now).catch((error: unknown) => {
      renewalError ??= error;
    });
  };
  const heartbeat = setInterval(renew, HISTORY_LOCK_HEARTBEAT_MS);

  return async () => {
    clearInterval(heartbeat);
    await renewal;
    if (renewalError !== undefined) {
      throw new Error(HISTORY_LOCK_LEASE_LOST_MESSAGE, { cause: renewalError });
    }
  };
}

interface HistoryLockSnapshot {
  ownerToken: string;
  mtimeMs: number;
}

async function readHistoryLockSnapshot(lockPath: string): Promise<HistoryLockSnapshot> {
  const lock = await open(lockPath, 'r');
  try {
    const [ownerToken, lockStats] = await Promise.all([lock.readFile('utf-8'), lock.stat()]);
    return { ownerToken, mtimeMs: lockStats.mtimeMs };
  } finally {
    await lock.close();
  }
}

// `link` fails if a new writer already holds lockPath, so their lock is never clobbered.
// When restore fails, keep the detached file instead of unlinking it so the conflict
// stays observable and a displaced holder's lock file is not silently dropped.
export async function restoreDetachedHistoryLock(detachedPath: string, lockPath: string): Promise<boolean> {
  try {
    await link(detachedPath, lockPath);
  } catch (error) {
    if (hasErrorCode(error, 'ENOENT') || hasErrorCode(error, 'EEXIST')) return false;
    throw error;
  }
  await unlinkIfExists(detachedPath);
  return true;
}

async function removeHistoryLock(lockPath: string, ownerToken: string): Promise<boolean> {
  const releasePath = `${lockPath}.release.${ownerToken}`;
  try {
    const lockSnapshot = await readHistoryLockSnapshot(lockPath);
    if (lockSnapshot.ownerToken !== ownerToken) return false;

    const recheck = await readHistoryLockSnapshot(lockPath);
    if (recheck.ownerToken !== ownerToken) return false;

    // Atomically detach the lock from its path so no new writer can acquire it
    // while we verify ownership. This closes the race where a stale takeover
    // unlinks and a new writer creates a new lock between our recheck and unlink.
    await rename(lockPath, releasePath);
    const content = await ignoreMissingFile(() => readFile(releasePath, 'utf-8'));
    if (content === undefined) return true;
    if (content !== ownerToken) {
      await restoreDetachedHistoryLock(releasePath, lockPath);
      return false;
    }
    await unlinkIfExists(releasePath);
    return true;
  } catch (error) {
    if (!hasErrorCode(error, 'ENOENT')) throw error;
    return false;
  }
}

async function releaseHistoryLockTakeover(takeoverPath: string, claimToken: string): Promise<void> {
  const content = await ignoreMissingFile(() => readFile(takeoverPath, 'utf-8'));
  if (content === claimToken) await unlinkIfExists(takeoverPath);
}

async function hasHistoryLockTakeover(lockPath: string): Promise<boolean> {
  const takeover = historyLockTakeoverPath(lockPath);
  try {
    const lock = await open(takeover, 'r');
    const stats = await lock.stat();
    await lock.close();

    if (isHistoryLockStale(stats.mtimeMs, Date.now())) {
      await unlink(takeover).catch(() => {});
      return false;
    }
    return true;
  } catch (error) {
    if (hasErrorCode(error, 'ENOENT')) return false;
    if (isRetryableHistoryLockError(error)) return true;
    throw error;
  }
}

async function removeStaleHistoryLock(lockPath: string): Promise<void> {
  try {
    const lockSnapshot = await readHistoryLockSnapshot(lockPath);
    if (!isHistoryLockStale(lockSnapshot.mtimeMs, Date.now())) return;

    // Claim this stale lock generation with an exclusive marker. Other
    // waiters must leave the marker and lock alone until its claimant finishes.
    const takeoverPath = historyLockTakeoverPath(lockPath);
    const claimToken = randomUUID();
    try {
      const takeover = await open(takeoverPath, 'wx', PRIVATE_FILE_MODE);
      await takeover.writeFile(claimToken, 'utf-8');
      await takeover.close();
    } catch (error) {
      if (hasErrorCode(error, 'ENOENT') || isRetryableHistoryLockError(error)) return;
      throw error;
    }

    try {
      const currentSnapshot = await readHistoryLockSnapshot(lockPath);
      if (
        currentSnapshot.ownerToken === lockSnapshot.ownerToken &&
        isHistoryLockStale(currentSnapshot.mtimeMs, Date.now())
      ) {
        // Atomically detach the lock before verifying to prevent a race where
        // the owner releases and a new writer acquires between our check and unlink.
        const staleRemovalPath = `${lockPath}.stale-removal.${randomUUID()}`;
        await rename(lockPath, staleRemovalPath);
        const detachedSnapshot = await ignoreMissingFile(() => readHistoryLockSnapshot(staleRemovalPath));
        if (detachedSnapshot !== undefined) {
          const stillStale = isHistoryLockStale(detachedSnapshot.mtimeMs, Date.now());
          if (detachedSnapshot.ownerToken === lockSnapshot.ownerToken && stillStale) {
            await unlinkIfExists(staleRemovalPath);
          } else {
            // The owner renewed or a new writer took the lock after our check — restore it.
            await restoreDetachedHistoryLock(staleRemovalPath, lockPath);
          }
        }
      }
    } catch (error) {
      if (!hasErrorCode(error, 'ENOENT') && !isRetryableHistoryLockError(error)) throw error;
    } finally {
      await releaseHistoryLockTakeover(takeoverPath, claimToken).catch(() => {});
    }
  } catch (error) {
    if (!hasErrorCode(error, 'ENOENT') && !isRetryableHistoryLockError(error)) throw error;
  }
}

export async function acquireHistoryLock(historyPath: string): Promise<() => Promise<void>> {
  const lockPath = `${historyPath}.lock`;
  const deadline = Date.now() + HISTORY_LOCK_TIMEOUT_MS;

  while (true) {
    if (await hasHistoryLockTakeover(lockPath)) {
      await waitForHistoryLockRetryOrTimeout(historyPath, deadline);
      continue;
    }

    try {
      const lock = await open(lockPath, 'wx', PRIVATE_FILE_MODE);
      const ownerToken = randomUUID();
      try {
        await lock.writeFile(ownerToken, 'utf-8');
      } catch (writeError) {
        await lock.close();
        await unlink(lockPath).catch(() => {});
        throw writeError;
      }
      const stopMaintainingLease = maintainHistoryLockLease(lock);

      return async () => {
        let leaseError: unknown;
        try {
          await stopMaintainingLease();
        } catch (error) {
          leaseError = error;
        }
        await lock.close();
        // Ownership is checked first: a takeover must never be reported as a tolerable renewal failure.
        const released = await removeHistoryLock(lockPath, ownerToken);
        if (!released) throw new Error(HISTORY_LOCK_OWNERSHIP_LOST_MESSAGE);
        if (leaseError !== undefined) throw leaseError;
      };
    } catch (error) {
      if (!isRetryableHistoryLockError(error)) throw error;

      if (hasErrorCode(error, 'EEXIST')) {
        await removeStaleHistoryLock(lockPath);
      }
      await waitForHistoryLockRetryOrTimeout(historyPath, deadline);
    }
  }
}
