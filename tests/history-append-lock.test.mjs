import assert from 'node:assert/strict';
import test from 'node:test';
import { chmod, mkdir, mkdtemp, open, readFile, rm, stat, unlink, utimes, writeFile } from 'node:fs/promises';
import { platform, tmpdir } from 'node:os';
import { join } from 'node:path';

import { appendEntry, recordCommitInHistory } from '../dist/history/store.js';
import { acquireHistoryLock, restoreDetachedHistoryLock } from '../dist/history/lock.js';
import { configDirFor } from './helpers/config-dir.mjs';
import { restoreEnv } from './helpers/env.mjs';

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function fileHandlePrototype(dir) {
  const probePath = join(dir, 'probe');
  const probe = await open(probePath, 'w');
  const prototype = Object.getPrototypeOf(probe);
  await probe.close();
  await unlink(probePath);
  return prototype;
}

// The lease heartbeat is scheduled only after the owner token is written.
async function waitForLockOwner(lockPath) {
  const deadline = Date.now() + 10_000;
  while ((await readFile(lockPath, 'utf-8').catch(() => '')).length === 0) {
    if (Date.now() > deadline) throw new Error(`lock owner was not written: ${lockPath}`);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

test('appendEntry waits for an existing history lock before appending', async () => {
  const originalHome = process.env.HOME;
  const originalAppData = process.env.APPDATA;
  const originalXdgConfigHome = process.env.XDG_CONFIG_HOME;
  const home = await mkdtemp(join(tmpdir(), 'commit-echo-history-lock-'));

  try {
    process.env.HOME = home;
    process.env.APPDATA = join(home, 'AppData', 'Roaming');
    process.env.XDG_CONFIG_HOME = join(home, '.config');

    const configDir = configDirFor(home);
    const historyPath = join(configDir, 'history.jsonl');
    const lockPath = `${historyPath}.lock`;
    await mkdir(configDir, { recursive: true });
    await writeFile(lockPath, '', { flag: 'wx' });

    const entry = {
      timestamp: '2026-07-01T00:00:00.000Z',
      message: 'fix: serialize history writes',
      diff: '',
      model: 'test-model',
      provider: 'test-provider',
    };
    const appendPromise = appendEntry(entry);

    await delay(75);
    const historyBeforeUnlock = await readFile(historyPath, 'utf-8').catch((error) => {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return '';
      throw error;
    });
    assert.equal(historyBeforeUnlock, '');

    await unlink(lockPath);
    await appendPromise;

    const entries = (await readFile(historyPath, 'utf-8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.deepEqual(entries, [entry]);
  } finally {
    restoreEnv('HOME', originalHome);
    restoreEnv('APPDATA', originalAppData);
    restoreEnv('XDG_CONFIG_HOME', originalXdgConfigHome);
    await rm(home, { recursive: true, force: true });
  }
});

test('appendEntry serializes concurrent writes when taking over a stale lock', async () => {
  const originalHome = process.env.HOME;
  const originalAppData = process.env.APPDATA;
  const originalXdgConfigHome = process.env.XDG_CONFIG_HOME;
  const home = await mkdtemp(join(tmpdir(), 'commit-echo-history-stale-lock-'));

  try {
    process.env.HOME = home;
    process.env.APPDATA = join(home, 'AppData', 'Roaming');
    process.env.XDG_CONFIG_HOME = join(home, '.config');

    const configDir = configDirFor(home);
    const historyPath = join(configDir, 'history.jsonl');
    const lockPath = `${historyPath}.lock`;
    await mkdir(configDir, { recursive: true });
    await writeFile(lockPath, 'stale-owner', { flag: 'wx' });
    const staleTime = new Date(Date.now() - 2 * 60 * 1000);
    await utimes(lockPath, staleTime, staleTime);

    const entries = Array.from({ length: 8 }, (_, index) => ({
      timestamp: `2026-07-01T00:00:0${index}.000Z`,
      message: `fix: serialize concurrent entry ${index}`,
      diff: '',
      model: 'test-model',
      provider: 'test-provider',
    }));

    await Promise.all(entries.map((entry) => appendEntry(entry)));

    const lines = (await readFile(historyPath, 'utf-8')).trim().split('\n');
    assert.equal(lines.length, entries.length);
    assert.deepEqual(
      lines.map((line) => JSON.parse(line)).sort((a, b) => a.message.localeCompare(b.message)),
      entries.sort((a, b) => a.message.localeCompare(b.message)),
    );
  } finally {
    restoreEnv('HOME', originalHome);
    restoreEnv('APPDATA', originalAppData);
    restoreEnv('XDG_CONFIG_HOME', originalXdgConfigHome);
    await rm(home, { recursive: true, force: true });
  }
});

test(
  'appendEntry creates config dir and history file with owner-only permissions',
  { skip: platform() === 'win32' },
  async () => {
    const originalHome = process.env.HOME;
    const originalAppData = process.env.APPDATA;
    const originalXdgConfigHome = process.env.XDG_CONFIG_HOME;
    const home = await mkdtemp(join(tmpdir(), 'commit-echo-history-perm-new-'));

    try {
      process.env.HOME = home;
      process.env.APPDATA = join(home, 'AppData', 'Roaming');
      process.env.XDG_CONFIG_HOME = join(home, '.config');

      const configDir = configDirFor(home);
      const historyPath = join(configDir, 'history.jsonl');
      await appendEntry({
        timestamp: '2026-07-01T00:00:00.000Z',
        message: 'fix: create private history',
        diff: '',
        model: 'test-model',
        provider: 'test-provider',
      });

      assert.equal((await stat(configDir)).mode & 0o777, 0o700);
      assert.equal((await stat(historyPath)).mode & 0o777, 0o600);
    } finally {
      restoreEnv('HOME', originalHome);
      restoreEnv('APPDATA', originalAppData);
      restoreEnv('XDG_CONFIG_HOME', originalXdgConfigHome);
      await rm(home, { recursive: true, force: true });
    }
  },
);

test(
  'appendEntry tightens lax permissions and preserves existing history',
  { skip: platform() === 'win32' },
  async () => {
    const originalHome = process.env.HOME;
    const originalAppData = process.env.APPDATA;
    const originalXdgConfigHome = process.env.XDG_CONFIG_HOME;
    const home = await mkdtemp(join(tmpdir(), 'commit-echo-history-perm-lax-'));

    try {
      process.env.HOME = home;
      process.env.APPDATA = join(home, 'AppData', 'Roaming');
      process.env.XDG_CONFIG_HOME = join(home, '.config');

      const configDir = configDirFor(home);
      const historyPath = join(configDir, 'history.jsonl');
      const existing = JSON.stringify({
        timestamp: '2026-06-01T00:00:00.000Z',
        message: 'fix: existing entry',
        diff: '',
        model: 'test-model',
        provider: 'test-provider',
      });
      await mkdir(configDir, { recursive: true, mode: 0o777 });
      await chmod(configDir, 0o777);
      await writeFile(historyPath, existing + '\n', { mode: 0o644 });
      await chmod(historyPath, 0o644);

      await appendEntry({
        timestamp: '2026-07-01T00:00:00.000Z',
        message: 'fix: new entry',
        diff: '',
        model: 'test-model',
        provider: 'test-provider',
      });

      assert.equal((await stat(configDir)).mode & 0o777, 0o700);
      assert.equal((await stat(historyPath)).mode & 0o777, 0o600);
      const lines = (await readFile(historyPath, 'utf-8')).trim().split('\n');
      assert.deepEqual(
        lines.map((line) => JSON.parse(line).message),
        ['fix: existing entry', 'fix: new entry'],
      );
    } finally {
      restoreEnv('HOME', originalHome);
      restoreEnv('APPDATA', originalAppData);
      restoreEnv('XDG_CONFIG_HOME', originalXdgConfigHome);
      await rm(home, { recursive: true, force: true });
    }
  },
);

test('history lock release reports a lease lost to another writer', async () => {
  const home = await mkdtemp(join(tmpdir(), 'commit-echo-history-lease-'));
  const historyPath = join(home, 'history.jsonl');
  const lockPath = `${historyPath}.lock`;

  try {
    const release = await acquireHistoryLock(historyPath);
    await writeFile(lockPath, 'other-owner');

    await assert.rejects(release(), /taken over/);
    assert.equal(await readFile(lockPath, 'utf-8'), 'other-owner');
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('appendEntry keeps the entry and succeeds when renewal fails but the lock is still owned', async (t) => {
  const originalHome = process.env.HOME;
  const originalAppData = process.env.APPDATA;
  const originalXdgConfigHome = process.env.XDG_CONFIG_HOME;
  const home = await mkdtemp(join(tmpdir(), 'commit-echo-history-renew-fail-'));

  try {
    process.env.HOME = home;
    process.env.APPDATA = join(home, 'AppData', 'Roaming');
    process.env.XDG_CONFIG_HOME = join(home, '.config');

    const historyPath = join(configDirFor(home), 'history.jsonl');
    const entry = {
      timestamp: '2026-07-01T00:00:00.000Z',
      message: 'fix: renewal failed',
      diff: '',
      model: 'm',
      provider: 'p',
    };
    t.mock.timers.enable({ apis: ['setInterval'] });
    t.mock.method(await fileHandlePrototype(home), 'utimes', async () => {
      throw new Error('utimes failed');
    });

    const appendPromise = appendEntry(entry);
    await waitForLockOwner(`${historyPath}.lock`);
    t.mock.timers.tick(15_000);
    await appendPromise;

    const stored = (await readFile(historyPath, 'utf-8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.deepEqual(stored, [entry]);
  } finally {
    restoreEnv('HOME', originalHome);
    restoreEnv('APPDATA', originalAppData);
    restoreEnv('XDG_CONFIG_HOME', originalXdgConfigHome);
    await rm(home, { recursive: true, force: true });
  }
});

test('waitForLockOwner rejects with the lock path when the owner never gets written', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'commit-echo-lock-deadline-'));
  const lockPath = join(home, 'history.jsonl.lock');

  try {
    t.mock.timers.enable({ apis: ['Date'] });
    const pending = waitForLockOwner(lockPath);
    t.mock.timers.tick(10_001);
    await assert.rejects(pending, (error) => error.message.includes(lockPath));
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('appendEntry rejects when a foreign write lands during the append', async (t) => {
  const originalHome = process.env.HOME;
  const originalAppData = process.env.APPDATA;
  const originalXdgConfigHome = process.env.XDG_CONFIG_HOME;
  const home = await mkdtemp(join(tmpdir(), 'commit-echo-history-interleave-'));

  try {
    process.env.HOME = home;
    process.env.APPDATA = join(home, 'AppData', 'Roaming');
    process.env.XDG_CONFIG_HOME = join(home, '.config');

    const historyPath = join(configDirFor(home), 'history.jsonl');
    const prototype = await fileHandlePrototype(home);
    const originalAppendFile = prototype.appendFile;
    t.mock.method(prototype, 'appendFile', async function (payload) {
      await originalAppendFile.call(this, payload);
      await writeFile(historyPath, 'foreign line\n', { flag: 'a' });
    });

    await assert.rejects(
      appendEntry({
        timestamp: '2026-07-01T00:00:00.000Z',
        message: 'fix: interleaved',
        diff: '',
        model: 'm',
        provider: 'p',
      }),
      /interleaved by another writer/,
    );
  } finally {
    restoreEnv('HOME', originalHome);
    restoreEnv('APPDATA', originalAppData);
    restoreEnv('XDG_CONFIG_HOME', originalXdgConfigHome);
    await rm(home, { recursive: true, force: true });
  }
});

test('appendEntry does not report a takeover during release as a failure once the entry is written', async (t) => {
  const originalHome = process.env.HOME;
  const originalAppData = process.env.APPDATA;
  const originalXdgConfigHome = process.env.XDG_CONFIG_HOME;
  const home = await mkdtemp(join(tmpdir(), 'commit-echo-history-takeover-'));

  try {
    process.env.HOME = home;
    process.env.APPDATA = join(home, 'AppData', 'Roaming');
    process.env.XDG_CONFIG_HOME = join(home, '.config');

    const lockPath = `${join(configDirFor(home), 'history.jsonl')}.lock`;
    const prototype = await fileHandlePrototype(home);
    const originalAppendFile = prototype.appendFile;
    let signalWriteReached;
    const writeReached = new Promise((resolve) => {
      signalWriteReached = resolve;
    });
    let openWriteGate;
    const writeGate = new Promise((resolve) => {
      openWriteGate = resolve;
    });
    t.mock.timers.enable({ apis: ['setInterval'] });
    t.mock.method(prototype, 'utimes', async () => {
      await writeFile(lockPath, 'new-owner');
      throw new Error('utimes failed');
    });
    t.mock.method(prototype, 'appendFile', async function (...args) {
      signalWriteReached();
      await writeGate;
      return originalAppendFile.apply(this, args);
    });

    const appendPromise = appendEntry({
      timestamp: '2026-07-01T00:00:00.000Z',
      message: 'fix: takeover',
      diff: '',
      model: 'm',
      provider: 'p',
    });
    // The lock is held and its heartbeat is registered once the write is reached; gate it so release cannot run first.
    await writeReached;
    t.mock.timers.tick(15_000);
    openWriteGate();
    await appendPromise;
    assert.match(await readFile(join(configDirFor(home), 'history.jsonl'), 'utf-8'), /fix: takeover/);
    assert.equal(await readFile(lockPath, 'utf-8'), 'new-owner');
  } finally {
    restoreEnv('HOME', originalHome);
    restoreEnv('APPDATA', originalAppData);
    restoreEnv('XDG_CONFIG_HOME', originalXdgConfigHome);
    await rm(home, { recursive: true, force: true });
  }
});

test('restoreDetachedHistoryLock restores the lock and removes the detached file', async () => {
  const home = await mkdtemp(join(tmpdir(), 'commit-echo-history-restore-'));
  const lockPath = join(home, 'history.jsonl.lock');
  const detachedPath = `${lockPath}.detached`;

  try {
    await writeFile(detachedPath, 'original-owner');

    const restored = await restoreDetachedHistoryLock(detachedPath, lockPath);

    assert.equal(restored, true);
    assert.equal(await readFile(lockPath, 'utf-8'), 'original-owner');
    await assert.rejects(readFile(detachedPath, 'utf-8'), { code: 'ENOENT' });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('restoreDetachedHistoryLock leaves another writer lock and keeps the detached file on conflict', async () => {
  const home = await mkdtemp(join(tmpdir(), 'commit-echo-history-restore-conflict-'));
  const lockPath = join(home, 'history.jsonl.lock');
  const detachedPath = `${lockPath}.detached`;

  try {
    await writeFile(detachedPath, 'original-owner');
    await writeFile(lockPath, 'competing-owner');

    const restored = await restoreDetachedHistoryLock(detachedPath, lockPath);

    assert.equal(restored, false);
    assert.equal(await readFile(lockPath, 'utf-8'), 'competing-owner');
    assert.equal(await readFile(detachedPath, 'utf-8'), 'original-owner');
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('recordCommitInHistory returns undefined on success and an error message when appending fails', async () => {
  const originalHome = process.env.HOME;
  const originalAppData = process.env.APPDATA;
  const originalXdgConfigHome = process.env.XDG_CONFIG_HOME;
  const home = await mkdtemp(join(tmpdir(), 'commit-echo-record-history-'));
  const config = { model: 'test-model', provider: 'test-provider' };

  try {
    process.env.HOME = home;
    process.env.APPDATA = join(home, 'AppData', 'Roaming');
    process.env.XDG_CONFIG_HOME = join(home, '.config');

    const historyPath = join(configDirFor(home), 'history.jsonl');
    await mkdir(configDirFor(home), { recursive: true });

    const successError = await recordCommitInHistory({ message: 'fix: ok', body: 'details', diff: 'diff', config });
    assert.equal(successError, undefined);
    const entries = (await readFile(historyPath, 'utf-8')).trim().split('\n');
    assert.equal(entries.length, 1);
    const stored = JSON.parse(entries[0]);
    assert.equal(stored.message, 'fix: ok\n\ndetails');
    assert.equal(stored.diff, 'diff');
    assert.equal(stored.model, 'test-model');
    assert.equal(stored.provider, 'test-provider');
    assert.ok(!Number.isNaN(Date.parse(stored.timestamp)));

    await unlink(historyPath);
    await mkdir(historyPath);
    const failureError = await recordCommitInHistory({ message: 'fix: fail', diff: 'diff', config });
    assert.equal(typeof failureError, 'string');
    assert.ok(failureError.length > 0);
  } finally {
    restoreEnv('HOME', originalHome);
    restoreEnv('APPDATA', originalAppData);
    restoreEnv('XDG_CONFIG_HOME', originalXdgConfigHome);
    await rm(home, { recursive: true, force: true });
  }
});
