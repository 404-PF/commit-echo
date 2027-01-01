import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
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

export function createE2eGitRepo(repo, { extraConfig = {}, updateText, stageUpdate = true } = {}) {
  git(['init'], repo);
  for (const [key, value] of Object.entries(extraConfig)) {
    git(['config', key, value], repo);
  }
  git(['config', 'user.name', 'E2E Tester'], repo);
  git(['config', 'user.email', 'e2e@example.com'], repo);
  writeFileSync(join(repo, 'README.md'), '# fixture\n', 'utf8');
  git(['add', 'README.md'], repo);
  git(['commit', '-m', 'feat: initial fixture'], repo);
  if (updateText === undefined) {
    return;
  }
  writeFileSync(join(repo, 'README.md'), updateText, 'utf8');
  if (stageUpdate) {
    git(['add', 'README.md'], repo);
  }
}
