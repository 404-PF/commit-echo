import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runCli } from './helpers/cli.mjs';

const ansiPattern = /\u001b\[[0-9;]*m/;

function run(homeDir, args) {
  return runCli(homeDir, args, {
    noColorFlag: false,
    cwd: homeDir,
    env: { FORCE_COLOR: '1', NO_COLOR: '' },
  });
}

const commands = [['config'], ['history'], ['batch']];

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
