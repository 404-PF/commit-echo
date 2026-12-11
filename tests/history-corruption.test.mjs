import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { getConfigDir } from '../dist/config/store.js';
import { appendEntry, buildProfile, countEntries, loadEntries, readHistoryChunk } from '../dist/history/store.js';

function writeHistory(lines, { trailingNewline = true, lineEnding = '\n' } = {}) {
  const configDir = getConfigDir();
  mkdirSync(configDir, { recursive: true });
  const content = lines.join(lineEnding) + (trailingNewline ? lineEnding : '');
  writeFileSync(join(configDir, 'history.jsonl'), content, 'utf-8');
}

function restoreEnv(name, value) {
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}

function validEntry(message, timestamp) {
  return JSON.stringify({
    timestamp,
    message,
    diff: '',
    model: 'test-model',
    provider: 'local',
  });
}

test('readHistoryChunk retries short reads from the unread offset', async () => {
  const source = Buffer.from('history entry with a short read');
  const destination = Buffer.alloc(source.length);
  const reads = [];
  const history = {
    async read(buffer, offset, length, position) {
      reads.push({ offset, length, position });
      const bytesToCopy = Math.min(5, length);
      source.copy(buffer, offset, position, position + bytesToCopy);
      return { bytesRead: bytesToCopy, buffer };
    },
  };

  assert.equal(await readHistoryChunk(history, destination, 0, source.length), source.length);
  assert.deepEqual(destination, source);
  assert.deepEqual(
    reads.map(({ offset, position }) => ({ offset, position })),
    [
      { offset: 0, position: 0 },
      { offset: 5, position: 5 },
      { offset: 10, position: 10 },
      { offset: 15, position: 15 },
      { offset: 20, position: 20 },
      { offset: 25, position: 25 },
      { offset: 30, position: 30 },
    ],
  );
});

async function withIsolatedHistory(lines, assertion, writeOptions) {
  const originalHome = process.env.HOME;
  const originalAppData = process.env.APPDATA;
  const originalXdgConfigHome = process.env.XDG_CONFIG_HOME;
  const tempHome = mkdtempSync(join(tmpdir(), 'commit-echo-history-'));
  const warnings = [];
  const originalWarn = console.warn;

  try {
    process.env.HOME = tempHome;
    process.env.APPDATA = join(tempHome, 'AppData', 'Roaming');
    process.env.XDG_CONFIG_HOME = join(tempHome, '.config');
    console.warn = (message) => warnings.push(String(message));

    writeHistory(lines, writeOptions);
    await assertion({ warnings });
  } finally {
    console.warn = originalWarn;
    restoreEnv('HOME', originalHome);
    restoreEnv('APPDATA', originalAppData);
    restoreEnv('XDG_CONFIG_HOME', originalXdgConfigHome);
    rmSync(tempHome, { recursive: true, force: true });
  }
}

test('loadEntries warns about corrupted history lines and keeps valid entries', async () => {
  await withIsolatedHistory(
    [
      validEntry('fix: keep first valid entry', '2026-06-01T00:00:00Z'),
      '{not valid json',
      validEntry('feat: keep latest valid entry', '2026-06-01T00:00:01Z'),
    ],
    async ({ warnings }) => {
      const entries = await loadEntries(2);

      assert.deepEqual(
        entries.map((entry) => entry.message),
        ['feat: keep latest valid entry', 'fix: keep first valid entry'],
      );
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /ignored 1 corrupted commit history entry/);
      assert.match(warnings[0], /line 2/);
    },
  );
});

test('loadEntries warns about multiple corrupted lines', async () => {
  await withIsolatedHistory(
    [
      validEntry('fix: keep first valid entry', '2026-06-01T00:00:00Z'),
      '{invalid line 1',
      '{invalid line 2',
      validEntry('feat: keep latest valid entry', '2026-06-01T00:00:01Z'),
    ],
    async ({ warnings }) => {
      const entries = await loadEntries(10);

      assert.deepEqual(
        entries.map((entry) => entry.message),
        ['feat: keep latest valid entry', 'fix: keep first valid entry'],
      );
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /ignored 2 corrupted commit history entries/);
      assert.match(warnings[0], /line 2, 3/);
    },
  );
});

test('loadEntries ignores schema-invalid JSON rows and buildProfile uses valid entries', async () => {
  const invalidEntries = [
    JSON.stringify({
      timestamp: '2026-06-01T00:00:02Z',
      message: 123,
      diff: '',
      model: 'test-model',
      provider: 'local',
    }),
    JSON.stringify({
      timestamp: '2026-06-01T00:00:01Z',
      message: 'fix: valid entry',
      diff: '',
      model: 'test-model',
      provider: null,
    }),
    JSON.stringify({
      timestamp: 'not-a-date',
      message: 'fix: invalid timestamp',
      diff: '',
      model: 'test-model',
      provider: 'local',
    }),
  ];

  await withIsolatedHistory(
    [
      validEntry('chore: older valid entry', '2026-06-01T00:00:00Z'),
      ...invalidEntries,
      validEntry('feat: newest valid entry', '2026-06-01T00:00:03Z'),
    ],
    async ({ warnings }) => {
      const entries = await loadEntries(10);

      assert.deepEqual(
        entries.map((entry) => entry.message),
        ['feat: newest valid entry', 'chore: older valid entry'],
      );
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /ignored 3 corrupted commit history entries/);
      assert.match(warnings[0], /line 2, 3, 4/);

      const profile = await buildProfile(10);
      assert.equal(profile.totalCommits, 2);
      assert.equal(profile.avgLength, 24);
    },
  );
});

test('loadEntries truncates long corrupted line lists', async () => {
  await withIsolatedHistory(
    [
      validEntry('fix: keep oldest valid entry', '2026-06-01T00:00:00Z'),
      '{invalid line 2',
      '{invalid line 3',
      '{invalid line 4',
      '{invalid line 5',
      '{invalid line 6',
      '{invalid line 7',
      '{invalid line 8',
      validEntry('feat: keep newest valid entry', '2026-06-01T00:00:01Z'),
    ],
    async ({ warnings }) => {
      const entries = await loadEntries(10);

      assert.deepEqual(
        entries.map((entry) => entry.message),
        ['feat: keep newest valid entry', 'fix: keep oldest valid entry'],
      );
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /ignored 7 corrupted commit history entries/);
      assert.match(warnings[0], /\+2 more/);
    },
  );
});

test('loadEntries warns and returns empty entries when all lines are corrupted', async () => {
  await withIsolatedHistory(['{invalid line 1', '{invalid line 2'], async ({ warnings }) => {
    const entries = await loadEntries(10);

    assert.deepEqual(entries, []);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /ignored 2 corrupted commit history entries/);
    assert.match(warnings[0], /line 1, 2/);
  });
});

test('loadEntries stops parsing once it has enough recent valid entries', async () => {
  await withIsolatedHistory(
    [
      '{invalid old line',
      validEntry('fix: keep older valid entry', '2026-06-01T00:00:00Z'),
      validEntry('feat: keep newest valid entry', '2026-06-01T00:00:01Z'),
    ],
    async ({ warnings }) => {
      const entries = await loadEntries(1);

      assert.deepEqual(entries.map((entry) => entry.message), ['feat: keep newest valid entry']);
      assert.deepEqual(warnings, []);
    },
  );
});

test('loadEntries uses a generic location for corrupted rows in a partial scan', async () => {
  const olderEntries = Array.from({ length: 700 }, (_, index) =>
    validEntry(`chore: keep older entry ${index}`, `2026-06-01T00:00:${String(index).padStart(2, '0')}Z`),
  );

  await withIsolatedHistory(
    [...olderEntries, validEntry('fix: keep newest valid entry', '2026-06-01T00:01:00Z'), '{invalid newest line'],
    async ({ warnings }) => {
      const entries = await loadEntries(1);

      assert.deepEqual(entries.map((entry) => entry.message), ['fix: keep newest valid entry']);
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /ignored 1 corrupted commit history entry/);
      assert.match(warnings[0], /recently scanned rows/);
    },
  );
});

test('countEntries counts only valid commit rows, skipping malformed and schema-invalid lines', async () => {
  await withIsolatedHistory(
    [
      validEntry('fix: keep first valid entry', '2026-06-01T00:00:00Z'),
      '',
      '{invalid line',
      '{"bad":1}',
      validEntry('feat: keep latest valid entry', '2026-06-01T00:00:01Z'),
    ],
    async () => {
      assert.equal(await countEntries(), 2);
      assert.equal((await loadEntries()).length, 2);
    },
  );
});

test('countEntries handles empty CRLF rows and a final row without a newline', async () => {
  await withIsolatedHistory(
    [validEntry('fix: first entry', '2026-06-01T00:00:00Z'), '', validEntry('feat: final entry', '2026-06-01T00:00:01Z')],
    async () => {
      assert.equal(await countEntries(), 2);
    },
    { trailingNewline: false, lineEnding: '\r\n' },
  );
});

test('countEntries preserves standalone carriage returns inside LF-delimited rows', async () => {
  const timestamp = '2026-06-01T00:00:00Z';
  const firstEntry = validEntry('x'.repeat(65525 - Buffer.byteLength(validEntry('', timestamp), 'utf8')), timestamp);
  assert.equal(Buffer.byteLength(firstEntry, 'utf8'), 65525);

  await withIsolatedHistory(
    [firstEntry, `malformed\r${validEntry('feat: second entry', '2026-06-01T00:00:01Z')}`],
    async ({ warnings }) => {
      assert.equal(await countEntries(), 1);

      const entries = await loadEntries();
      assert.equal(entries.length, 1);
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /\(line 2\)\.$/);
    },
  );
});

test('loadEntries preserves UTF-8 characters split across backward-read chunks', async () => {
  const prefix = '{"timestamp":"2026-06-01T00:00:00Z","message":"a';
  const suffix = '","diff":"","model":"test-model","provider":"local"}';
  const messageTailLength = 2 * 1024 * 1024 - Buffer.byteLength(suffix) - 1;
  const row = `${prefix}\u00e9x\u00e9${'b'.repeat(messageTailLength)}${suffix}`;

  const originalConcat = Buffer.concat;
  let concatCalls = 0;
  Buffer.concat = (...args) => {
    concatCalls += 1;
    return originalConcat(...args);
  };

  await withIsolatedHistory([row], async () => {
    try {
      const entries = await loadEntries(1);

      assert.equal(entries.length, 1);
      assert.equal(entries[0].message, `a\u00e9x\u00e9${'b'.repeat(messageTailLength)}`);
      assert.doesNotMatch(entries[0].message, /\uFFFD/);
    } finally {
      Buffer.concat = originalConcat;
    }
  });

  assert.equal(concatCalls, 1);
});

test('loadEntries reports line 1 for a single corrupted row without trailing newline', async () => {
  const originalHome = process.env.HOME;
  const originalAppData = process.env.APPDATA;
  const originalXdgConfigHome = process.env.XDG_CONFIG_HOME;
  const tempHome = mkdtempSync(join(tmpdir(), 'commit-echo-history-'));
  const warnings = [];
  const originalWarn = console.warn;

  try {
    process.env.HOME = tempHome;
    process.env.APPDATA = join(tempHome, 'AppData', 'Roaming');
    process.env.XDG_CONFIG_HOME = join(tempHome, '.config');
    console.warn = (message) => warnings.push(String(message));

    const configDir = getConfigDir();
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'history.jsonl'), '{not valid json', 'utf-8');

    const entries = await loadEntries(10);

    assert.deepEqual(entries, []);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /ignored 1 corrupted commit history entry/);
    assert.match(warnings[0], /line 1/);
  } finally {
    console.warn = originalWarn;
    restoreEnv('HOME', originalHome);
    restoreEnv('APPDATA', originalAppData);
    restoreEnv('XDG_CONFIG_HOME', originalXdgConfigHome);
    rmSync(tempHome, { recursive: true, force: true });
  }
});

test('appendEntry starts a new line when the previous append was torn', async () => {
  const originalHome = process.env.HOME;
  const originalAppData = process.env.APPDATA;
  const originalXdgConfigHome = process.env.XDG_CONFIG_HOME;
  const tempHome = mkdtempSync(join(tmpdir(), 'commit-echo-history-'));
  const warnings = [];
  const originalWarn = console.warn;

  try {
    process.env.HOME = tempHome;
    process.env.APPDATA = join(tempHome, 'AppData', 'Roaming');
    process.env.XDG_CONFIG_HOME = join(tempHome, '.config');
    console.warn = (message) => warnings.push(String(message));

    writeHistory([validEntry('feat: old entry', '2024-01-01T00:00:00.000Z')], { trailingNewline: false });
    const historyPath = join(getConfigDir(), 'history.jsonl');
    writeFileSync(historyPath, readFileSync(historyPath, 'utf-8') + '\n{"timestamp":"2024-01-', 'utf-8');

    await appendEntry({
      timestamp: '2024-01-02T00:00:00.000Z',
      message: 'feat: new entry',
      diff: '',
      model: 'test-model',
      provider: 'local',
    });

    const entries = await loadEntries(10);
    assert.deepEqual(
      entries.map((entry) => entry.message),
      ['feat: new entry', 'feat: old entry'],
    );
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /line 2/);
  } finally {
    console.warn = originalWarn;
    restoreEnv('HOME', originalHome);
    restoreEnv('APPDATA', originalAppData);
    restoreEnv('XDG_CONFIG_HOME', originalXdgConfigHome);
    rmSync(tempHome, { recursive: true, force: true });
  }
});
