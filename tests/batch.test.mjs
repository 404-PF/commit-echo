import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { commitVerifiedStagedDiff } from '../dist/commands/suggest.js';
import { findGitRepositories, resolveCustomBody } from '../dist/commands/batch.js';
import { getStagedDiff, getUnstagedDiff, hasUnstagedChanges, commit } from '../dist/git/diff.js';

import { createTempDir as createRealTempDir, git } from './helpers/git.mjs';

function createTempDir() {
  return createRealTempDir('commit-echo-batch-test-');
}

function initRepo(root, name) {
  const repoDir = join(root, name);
  mkdirSync(repoDir, { recursive: true });
  git(['init'], repoDir);
  git(['config', 'core.fsmonitor', 'false'], repoDir);
  git(['config', 'user.name', 'Test User'], repoDir);
  git(['config', 'user.email', 'test@example.com'], repoDir);

  return repoDir;
}

// ─── findGitRepositories ────────────────────────────────────────────────────

test('findGitRepositories returns repos in a flat directory', () => {
  const root = createTempDir();
  try {
    const repoA = initRepo(root, 'repo-a');
    const repoB = initRepo(root, 'repo-b');
    const repos = findGitRepositories(root, false);

    assert.equal(repos.length, 2);
    assert.ok(repos.includes(repoA));
    assert.ok(repos.includes(repoB));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('findGitRepositories ignores hidden directories', () => {
  const root = createTempDir();
  try {
    const repo = initRepo(root, 'visible-repo');
    mkdirSync(join(root, '.hidden'), { recursive: true });
    const repos = findGitRepositories(root, false);

    assert.equal(repos.length, 1);
    assert.equal(repos[0], repo);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('findGitRepositories non-recursive does not descend into subdirectories', () => {
  const root = createTempDir();
  try {
    const topRepo = initRepo(root, 'top-repo');
    const nestedDir = join(root, 'nested');
    mkdirSync(nestedDir, { recursive: true });
    const nestedRepo = initRepo(nestedDir, 'inner-repo');

    const flat = findGitRepositories(root, false);
    assert.equal(flat.length, 1);
    assert.equal(flat[0], topRepo);

    const recursive = findGitRepositories(root, true);
    assert.equal(recursive.length, 2);
    assert.ok(recursive.includes(topRepo));
    assert.ok(recursive.includes(nestedRepo));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('findGitRepositories returns empty array for non-existent directory', () => {
  const repos = findGitRepositories('/path/does/not/exist', false);
  assert.deepEqual(repos, []);
});

test('findGitRepositories returns empty array for directory with no repos', () => {
  const root = createTempDir();
  try {
    mkdirSync(join(root, 'plain-dir'), { recursive: true });
    const repos = findGitRepositories(root, false);
    assert.deepEqual(repos, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('findGitRepositories sorts results alphabetically', () => {
  const root = createTempDir();
  try {
    const repoB = initRepo(root, 'b-repo');
    const repoA = initRepo(root, 'a-repo');
    const repoC = initRepo(root, 'c-repo');

    const repos = findGitRepositories(root, false);
    assert.equal(repos.length, 3);
    assert.equal(repos[0], repoA);
    assert.equal(repos[1], repoB);
    assert.equal(repos[2], repoC);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('findGitRepositories returns rootDir when it is itself a git repo', () => {
  const root = createTempDir();
  try {
    const repo = initRepo(root, 'inner');
    // Point directly at the repo itself, not its parent
    const repos = findGitRepositories(repo, false);

    assert.equal(repos.length, 1);
    assert.equal(repos[0], repo);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('findGitRepositories returns rootDir even with recursive flag', () => {
  const root = createTempDir();
  try {
    const repo = initRepo(root, 'inner');
    const repos = findGitRepositories(repo, true);

    assert.equal(repos.length, 1);
    assert.equal(repos[0], repo);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('getStagedDiff and getUnstagedDiff detect staged changes', () => {
  const root = createTempDir();
  try {
    const repo = initRepo(root, 'repo');
    writeFileSync(join(repo, 'file.txt'), 'content\n', 'utf-8');
    git(['add', 'file.txt'], repo);

    assert.equal(getStagedDiff(repo).hasChanges, true);
    assert.equal(getUnstagedDiff(repo).hasChanges, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('getStagedDiff and getUnstagedDiff detect unstaged changes', () => {
  const root = createTempDir();
  try {
    const repo = initRepo(root, 'repo');
    // Create a tracked file first, then modify it
    writeFileSync(join(repo, 'file.txt'), 'initial\n', 'utf-8');
    git(['add', 'file.txt'], repo);
    git(['commit', '-m', 'feat: initial'], repo);
    writeFileSync(join(repo, 'file.txt'), 'modified\n', 'utf-8');

    assert.equal(getStagedDiff(repo).hasChanges, false);
    assert.equal(getUnstagedDiff(repo).hasChanges, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('getStagedDiff and getUnstagedDiff return false for clean repo', () => {
  const root = createTempDir();
  try {
    const repo = initRepo(root, 'repo');
    writeFileSync(join(repo, 'file.txt'), 'content\n', 'utf-8');
    git(['add', 'file.txt'], repo);
    git(['commit', '-m', 'feat: initial'], repo);

    assert.equal(getStagedDiff(repo).hasChanges, false);
    assert.equal(getUnstagedDiff(repo).hasChanges, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('getStagedDiff and getUnstagedDiff detect both staged and unstaged changes', () => {
  const root = createTempDir();
  try {
    const repo = initRepo(root, 'repo');
    // Create a tracked file
    writeFileSync(join(repo, 'tracked.txt'), 'base\n', 'utf-8');
    git(['add', 'tracked.txt'], repo);
    git(['commit', '-m', 'feat: initial'], repo);
    // Modify and stage it
    writeFileSync(join(repo, 'tracked.txt'), 'staged change\n', 'utf-8');
    git(['add', 'tracked.txt'], repo);
    // Modify again (unstaged)
    writeFileSync(join(repo, 'tracked.txt'), 'staged + unstaged\n', 'utf-8');

    assert.equal(getStagedDiff(repo).hasChanges, true);
    assert.equal(getUnstagedDiff(repo).hasChanges, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ─── canonical diff regressions ──────────────────────────────────────────────

test('getStagedDiff returns the staged diff for an arbitrary repo cwd', () => {
  const root = createTempDir();
  try {
    const repo = initRepo(root, 'repo');
    writeFileSync(join(repo, 'file.txt'), 'hello\n', 'utf-8');
    git(['add', 'file.txt'], repo);

    const result = getStagedDiff(repo);
    assert.equal(result.hasChanges, true);
    assert.match(result.diff, /diff --git/);
    assert.match(result.diff, /\+hello/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('getUnstagedDiff detects an untracked-only worktree', () => {
  const root = createTempDir();
  try {
    const repo = initRepo(root, 'repo');
    writeFileSync(join(repo, 'tracked.txt'), 'initial\n', 'utf-8');
    git(['add', 'tracked.txt'], repo);
    git(['commit', '-m', 'feat: initial'], repo);

    writeFileSync(join(repo, 'untracked.txt'), 'new file\n', 'utf-8');

    const result = getUnstagedDiff(repo);
    assert.equal(result.hasChanges, true);
    assert.match(result.diff, /untracked\.txt/);
    assert.match(result.diff, /\+new file/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('hasUnstagedChanges detects tracked and untracked worktree changes', () => {
  const root = createTempDir();
  try {
    const repo = initRepo(root, 'repo');
    writeFileSync(join(repo, 'tracked.txt'), 'initial\n', 'utf-8');
    git(['add', 'tracked.txt'], repo);
    git(['commit', '-m', 'feat: initial'], repo);

    assert.equal(hasUnstagedChanges(repo), false);

    writeFileSync(join(repo, 'untracked.txt'), 'new file\n', 'utf-8');
    assert.equal(hasUnstagedChanges(repo), true);

    rmSync(join(repo, 'untracked.txt'));

    writeFileSync(join(repo, 'tracked.txt'), 'modified\n', 'utf-8');
    assert.equal(hasUnstagedChanges(repo), true);

    git(['add', 'tracked.txt'], repo);
    assert.equal(hasUnstagedChanges(repo), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('cwd-scoped git helpers ignore inherited repository environment', () => {
  const root = createTempDir();
  const gitEnvVars = [
    'GIT_DIR',
    'GIT_WORK_TREE',
    'GIT_COMMON_DIR',
    'GIT_INDEX_FILE',
    'GIT_OBJECT_DIRECTORY',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  ];
  const previousEnv = Object.fromEntries(gitEnvVars.map((name) => [name, process.env[name]]));

  try {
    const target = initRepo(root, 'target');
    const other = initRepo(root, 'other');

    writeFileSync(join(target, 'file.txt'), 'content\n', 'utf-8');
    git(['add', 'file.txt'], target);

    let targetCommitHash;
    try {
      process.env.GIT_DIR = join(other, '.git');
      process.env.GIT_WORK_TREE = other;
      process.env.GIT_COMMON_DIR = join(other, '.git');
      process.env.GIT_INDEX_FILE = join(other, '.git', 'index');
      process.env.GIT_OBJECT_DIRECTORY = join(other, '.git', 'objects');
      process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES = join(other, '.git', 'objects');

      assert.equal(getStagedDiff(target).hasChanges, true);

      writeFileSync(join(target, 'untracked.txt'), 'new file\n', 'utf-8');
      assert.equal(hasUnstagedChanges(target), true);

      const result = commit('feat: target commit', undefined, target);
      assert.ok(result.hash);

      assert.equal(getUnstagedDiff(target).hasChanges, true);

      targetCommitHash = result.hash;
    } finally {
      for (const name of gitEnvVars) {
        const value = previousEnv[name];
        if (value === undefined) {
          delete process.env[name];
        } else {
          process.env[name] = value;
        }
      }
    }

    const targetCommit = git(['show', '--format=%s', '--no-patch', targetCommitHash], target).trim();
    assert.equal(targetCommit, 'feat: target commit');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('getUnstagedDiff combines tracked and untracked changes', () => {
  const root = createTempDir();
  try {
    const repo = initRepo(root, 'repo');
    writeFileSync(join(repo, 'tracked.txt'), 'initial\n', 'utf-8');
    git(['add', 'tracked.txt'], repo);
    git(['commit', '-m', 'feat: initial'], repo);

    writeFileSync(join(repo, 'tracked.txt'), 'modified\n', 'utf-8');
    writeFileSync(join(repo, 'untracked.txt'), 'new file\n', 'utf-8');

    const result = getUnstagedDiff(repo);
    assert.equal(result.hasChanges, true);
    assert.match(result.diff, /tracked\.txt/);
    assert.match(result.diff, /-initial/);
    assert.match(result.diff, /\+modified/);
    assert.match(result.diff, /untracked\.txt/);
    assert.match(result.diff, /\+new file/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('getStagedDiff throws on non-git directory', () => {
  const root = createTempDir();
  try {
    assert.throws(() => getStagedDiff(root), /unknown option [`']cached[`']/i);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('getStagedDiff throws when git repo is corrupt (broken index)', () => {
  const root = createTempDir();
  try {
    const repo = initRepo(root, 'repo');
    writeFileSync(join(repo, 'file.txt'), 'content\n', 'utf-8');
    git(['add', 'file.txt'], repo);
    git(['commit', '-m', 'feat: initial'], repo);

    writeFileSync(join(repo, '.git', 'index'), 'not a valid index');

    assert.throws(() => getStagedDiff(repo), /fatal|index file corrupt/i);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ─── canonical commit helper ───────────────────────────────────────────────

test('commit helper creates a commit and returns hash and summary', () => {
  const root = createTempDir();
  try {
    const repo = initRepo(root, 'repo');
    writeFileSync(join(repo, 'file.txt'), 'content\n', 'utf-8');
    git(['add', 'file.txt'], repo);

    const result = commit('feat: initial commit', undefined, repo);

    assert.ok(result.hash, 'expected a commit hash');
    assert.ok(/^[0-9a-f]+$/.test(result.hash), 'hash should be hex');
    assert.ok(result.hash.length >= 7, 'hash should be at least 7 chars');
    assert.ok(result.summary.includes('feat: initial commit'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('commit helper includes body in the commit message', () => {
  const root = createTempDir();
  try {
    const repo = initRepo(root, 'repo');
    writeFileSync(join(repo, 'file.txt'), 'content\n', 'utf-8');
    git(['add', 'file.txt'], repo);

    const result = commit('feat: with body', 'Optional body text here', repo);

    assert.ok(result.hash, 'expected a commit hash');
    // Verify body is in the full commit message
    const log = git(['log', '--format=%B', '-1'], repo);
    assert.match(log, /feat: with body/);
    assert.match(log, /Optional body text here/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('cleared batch body commits without a body', () => {
  const root = createTempDir();
  try {
    const repo = initRepo(root, 'repo');
    writeFileSync(join(repo, 'file.txt'), 'content\n', 'utf-8');
    git(['add', 'file.txt'], repo);
    const diff = getStagedDiff(repo).diff;

    assert.equal(resolveCustomBody(''), undefined);
    assert.equal(resolveCustomBody('   '), undefined);
    assert.equal(resolveCustomBody('Kept body'), 'Kept body');

    commitVerifiedStagedDiff(repo, diff, 'feat: cleared body', resolveCustomBody(''));
    const log = git(['log', '--format=%B', '-1'], repo);
    assert.equal(log.trim(), 'feat: cleared body');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('commit helper throws on empty commit (nothing to commit)', () => {
  const root = createTempDir();
  try {
    const repo = initRepo(root, 'repo');
    assert.throws(() => commit('message', undefined, repo), /nothing to commit/i);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('commitVerifiedStagedDiff commits the analyzed staged diff', () => {
  const root = createTempDir();
  try {
    const repo = initRepo(root, 'repo');
    writeFileSync(join(repo, 'a.txt'), 'a\n', 'utf-8');
    git(['add', 'a.txt'], repo);
    const analyzed = getStagedDiff(repo).diff;

    const { result, committedDiff } = commitVerifiedStagedDiff(repo, analyzed, 'feat: add a');

    assert.ok(result.hash);
    assert.equal(committedDiff, analyzed);
    assert.deepEqual(git(['show', '--name-only', '--format=', 'HEAD'], repo).trim().split('\n'), ['a.txt']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('commitVerifiedStagedDiff succeeds when diff.mnemonicPrefix is enabled', () => {
  const root = createTempDir();
  try {
    const repo = initRepo(root, 'repo');
    git(['config', 'diff.mnemonicPrefix', 'true'], repo);
    writeFileSync(join(repo, 'a.txt'), 'a\n', 'utf-8');
    git(['add', 'a.txt'], repo);
    const analyzed = getStagedDiff(repo).diff;

    const { result } = commitVerifiedStagedDiff(repo, analyzed, 'feat: add a');

    assert.ok(result.hash);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('commitVerifiedStagedDiff aborts when files were staged after analysis', () => {
  const root = createTempDir();
  try {
    const repo = initRepo(root, 'repo');
    writeFileSync(join(repo, 'a.txt'), 'a\n', 'utf-8');
    git(['add', 'a.txt'], repo);
    const analyzed = getStagedDiff(repo).diff;

    writeFileSync(join(repo, 'b.txt'), 'b\n', 'utf-8');
    git(['add', 'b.txt'], repo);

    assert.throws(() => commitVerifiedStagedDiff(repo, analyzed, 'feat: add a'), /changed since suggestions/);
    assert.throws(() => git(['rev-parse', '--verify', 'HEAD'], repo), /Needed a single revision|fatal/);
    assert.equal(git(['diff', '--cached', '--name-only'], repo).trim(), 'a.txt\nb.txt');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('commitVerifiedStagedDiff rolls back when a pre-commit hook stages extra content', () => {
  const root = createTempDir();
  try {
    const repo = initRepo(root, 'repo');
    writeFileSync(join(repo, 'a.txt'), 'a\n', 'utf-8');
    git(['add', 'a.txt'], repo);
    git(['commit', '-m', 'init'], repo);
    const before = git(['rev-parse', 'HEAD'], repo).trim();

    writeFileSync(join(repo, 'b.txt'), 'b\n', 'utf-8');
    git(['add', 'b.txt'], repo);
    const analyzed = getStagedDiff(repo).diff;

    writeFileSync(join(repo, 'c.txt'), 'c\n', 'utf-8');
    writeFileSync(join(repo, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\ngit add c.txt\n', { mode: 0o755 });

    assert.throws(() => commitVerifiedStagedDiff(repo, analyzed, 'feat: add b'), /rolled back/);
    assert.equal(git(['rev-parse', 'HEAD'], repo).trim(), before);
    assert.equal(git(['diff', '--cached', '--name-only'], repo).trim(), 'b.txt');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('commitVerifiedStagedDiff aborts when a staged file was re-staged with different content', () => {
  const root = createTempDir();
  try {
    const repo = initRepo(root, 'repo');
    writeFileSync(join(repo, 'a.txt'), 'first\n', 'utf-8');
    git(['add', 'a.txt'], repo);
    const analyzed = getStagedDiff(repo).diff;

    writeFileSync(join(repo, 'a.txt'), 'second\n', 'utf-8');
    git(['add', 'a.txt'], repo);

    assert.throws(() => commitVerifiedStagedDiff(repo, analyzed, 'feat: add a'), /changed since suggestions/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('commitVerifiedStagedDiff restores merge state when rolling back a merge commit', () => {
  const root = createTempDir();
  try {
    const repo = initRepo(root, 'repo');
    writeFileSync(join(repo, 'a.txt'), 'base\n', 'utf-8');
    git(['add', 'a.txt'], repo);
    commit('init', undefined, repo);
    git(['checkout', '-q', '-b', 'feature'], repo);
    writeFileSync(join(repo, 'a.txt'), 'feature\n', 'utf-8');
    git(['commit', '-q', '-am', 'feat: feature'], repo);
    git(['checkout', '-q', '-'], repo);
    writeFileSync(join(repo, 'a.txt'), 'main\n', 'utf-8');
    git(['commit', '-q', '-am', 'feat: main'], repo);
    assert.throws(() => git(['merge', '--no-edit', 'feature'], repo));
    const before = git(['rev-parse', 'HEAD'], repo).trim();
    writeFileSync(join(repo, 'a.txt'), 'resolved\n', 'utf-8');
    git(['add', 'a.txt'], repo);
    const analyzed = getStagedDiff(repo).diff;

    writeFileSync(join(repo, 'c.txt'), 'c\n', 'utf-8');
    writeFileSync(join(repo, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\ngit add c.txt\n', { mode: 0o755 });

    assert.throws(() => commitVerifiedStagedDiff(repo, analyzed, 'merge: resolve a'), /rolled back/);
    assert.equal(git(['rev-parse', 'HEAD'], repo).trim(), before);
    assert.equal(git(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], repo).trim().length, 40);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('commitVerifiedStagedDiff reports manual reset when a rollback ref move fails', () => {
  const root = createTempDir();
  try {
    const repo = initRepo(root, 'repo');
    writeFileSync(join(repo, 'a.txt'), 'base\n', 'utf-8');
    git(['add', 'a.txt'], repo);
    git(['commit', '-m', 'init'], repo);
    const before = git(['rev-parse', 'HEAD'], repo).trim();
    const branchRef = git(['symbolic-ref', 'HEAD'], repo).trim();

    writeFileSync(join(repo, 'b.txt'), 'b\n', 'utf-8');
    git(['add', 'b.txt'], repo);
    const analyzed = getStagedDiff(repo).diff;

    writeFileSync(join(repo, 'c.txt'), 'c\n', 'utf-8');
    writeFileSync(join(repo, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\ngit add c.txt\n', { mode: 0o755 });
    writeFileSync(
      join(repo, '.git', 'hooks', 'post-commit'),
      `#!/bin/sh\ntouch "${join(repo, '.git', branchRef + '.lock')}"\n`,
      { mode: 0o755 },
    );

    assert.throws(
      () => commitVerifiedStagedDiff(repo, analyzed, 'feat: add b'),
      (err) =>
        err instanceof Error &&
        /Rollback also failed/.test(err.message) &&
        err.message.includes(`git update-ref HEAD ${before} `) &&
        !/already restored/.test(err.message),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('commitVerifiedStagedDiff reports restored HEAD and merge contents when merge-state write fails after rollback', () => {
  const root = createTempDir();
  try {
    const repo = initRepo(root, 'repo');
    writeFileSync(join(repo, 'a.txt'), 'base\n', 'utf-8');
    git(['add', 'a.txt'], repo);
    commit('init', undefined, repo);
    git(['checkout', '-q', '-b', 'feature'], repo);
    writeFileSync(join(repo, 'a.txt'), 'feature\n', 'utf-8');
    git(['commit', '-q', '-am', 'feat: feature'], repo);
    git(['checkout', '-q', '-'], repo);
    writeFileSync(join(repo, 'a.txt'), 'main\n', 'utf-8');
    git(['commit', '-q', '-am', 'feat: main'], repo);
    assert.throws(() => git(['merge', '--no-edit', 'feature'], repo));
    const mergeHead = git(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], repo).trim();
    const before = git(['rev-parse', 'HEAD'], repo).trim();
    writeFileSync(join(repo, 'a.txt'), 'resolved\n', 'utf-8');
    git(['add', 'a.txt'], repo);
    const analyzed = getStagedDiff(repo).diff;

    writeFileSync(join(repo, 'c.txt'), 'c\n', 'utf-8');
    writeFileSync(join(repo, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\ngit add c.txt\n', { mode: 0o755 });
    const mergeHeadPath = join(repo, '.git', 'MERGE_HEAD');
    writeFileSync(
      join(repo, '.git', 'hooks', 'post-commit'),
      `#!/bin/sh\nrm -f "${mergeHeadPath}" && mkdir "${mergeHeadPath}"\n`,
      { mode: 0o755 },
    );

    assert.throws(
      () => commitVerifiedStagedDiff(repo, analyzed, 'merge: resolve a'),
      (err) =>
        err instanceof Error &&
        /HEAD was already restored to the previous commit/.test(err.message) &&
        err.message.includes(`${mergeHeadPath} = ${JSON.stringify(mergeHead + '\n')}`),
    );
    assert.equal(git(['rev-parse', 'HEAD'], repo).trim(), before);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('commitVerifiedStagedDiff commits a staged merge resolution without rolling back', () => {
  const root = createTempDir();
  try {
    const repo = initRepo(root, 'repo');
    writeFileSync(join(repo, 'a.txt'), 'base\n', 'utf-8');
    git(['add', 'a.txt'], repo);
    commit('init', undefined, repo);
    git(['checkout', '-q', '-b', 'feature'], repo);
    writeFileSync(join(repo, 'a.txt'), 'feature\n', 'utf-8');
    git(['commit', '-q', '-am', 'feat: feature'], repo);
    git(['checkout', '-q', '-'], repo);
    writeFileSync(join(repo, 'a.txt'), 'main\n', 'utf-8');
    git(['commit', '-q', '-am', 'feat: main'], repo);
    assert.throws(() => git(['merge', '--no-edit', 'feature'], repo));
    writeFileSync(join(repo, 'a.txt'), 'resolved\n', 'utf-8');
    git(['add', 'a.txt'], repo);
    const analyzed = getStagedDiff(repo).diff;

    const { result, committedDiff } = commitVerifiedStagedDiff(repo, analyzed, 'merge: resolve a');

    assert.ok(result.hash);
    assert.equal(committedDiff, analyzed);
    assert.equal(git(['rev-list', '--parents', '-n', '1', 'HEAD'], repo).trim().split(' ').length, 3);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
