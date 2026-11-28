import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const ansiPattern = /\u001b\[[0-9;]*m/;

function run(homeDir, args) {
  return execFileAsync(process.execPath, [join(process.cwd(), 'dist/index.js'), ...args], {
    cwd: homeDir,
    env: {
      ...process.env,
      APPDATA: join(homeDir, 'AppData', 'Roaming'),
      FORCE_COLOR: '1',
      HOME: homeDir,
      NO_COLOR: '',
      XDG_CONFIG_HOME: join(homeDir, '.config'),
    },
  }).catch((error) => error);
}

const commands = [
  ['config'],
  ['history'],
  ['batch'],
];

for (const args of commands) {
  test(`--no-color removes ANSI styling from "${args.join(' ')}"`, async (t) => {
    const homeDir = mkdtempSync(join(tmpdir(), 'commit-echo-no-color-'));
    t.after(() => rmSync(homeDir, { recursive: true, force: true }));

    const colored = await run(homeDir, args);
    const plain = await run(homeDir, ['--no-color', ...args]);

    assert.match(colored.stdout + colored.stderr, ansiPattern, 'control run should emit color');
    assert.doesNotMatch(plain.stdout + plain.stderr, ansiPattern);
  });
}
