import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getGitExecutable } from '../../dist/git/diff.js';

export function git(args, cwd) {
  return execFileSync(getGitExecutable(), args, {
    cwd,
    encoding: 'utf-8',
    stdio: 'pipe',
  });
}

export function createTempDir(prefix) {
  return realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
}
