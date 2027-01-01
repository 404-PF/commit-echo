import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, delimiter, join } from 'node:path';
import test from 'node:test';

import {
  checkGitRepo,
  commit,
  createIndexSnapshot,
  getBranchName,
  getGitErrorDetail,
  getHeadHash,
  getLastCommitMessage,
  getStagedDiff,
  getUnstagedDiff,
  hasCommits,
} from '../dist/git/diff.js';

import { createTempDir as createRealTempDir, git } from './helpers/git.mjs';

function createTempDir() {
  return createRealTempDir('commit-echo-git-diff-test-');
}

function createLargeDiffText() {
  return 'large diff line\n'.repeat(90_000);
}

function initRepo() {
  const repoDir = createTempDir();

  git(['init'], repoDir);
  git(['config', 'core.fsmonitor', 'false'], repoDir);
  git(['config', 'user.name', 'Test User'], repoDir);
  git(['config', 'user.email', 'test@example.com'], repoDir);

  return repoDir;
}

function withCwd(dir, fn) {
  const previousCwd = process.cwd();

  try {
    process.chdir(dir);
    return fn();
  } finally {
    process.chdir(previousCwd);
  }
}

test('checkGitRepo returns successfully inside a git repo', () => {
  const repoDir = initRepo();

  try {
    withCwd(repoDir, () => {
      assert.doesNotThrow(() => checkGitRepo());
    });
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('checkGitRepo throws outside a git repo', () => {
  const dir = createTempDir();

  try {
    withCwd(dir, () => {
      assert.throws(() => checkGitRepo(), /git repository/i);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test(
  'checkGitRepo keeps the command error message when git prints no stderr',
  { skip: process.platform === 'win32' },
  () => {
    const stubDir = createTempDir();

    try {
      writeFileSync(join(stubDir, 'git'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
      const script = `import { checkGitRepo } from ${JSON.stringify(new URL('../dist/git/diff.js', import.meta.url).href)};
try { checkGitRepo(); } catch (err) { console.log(err.message); }`;
      const { GIT_EXEC_PATH: _unused, ...env } = process.env;
      const output = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
        encoding: 'utf-8',
        env: { ...env, PATH: stubDir },
      });

      assert.match(output, /Command failed/);
    } finally {
      rmSync(stubDir, { recursive: true, force: true });
    }
  },
);

test('hasCommits returns false in an empty git repo', () => {
  const repoDir = initRepo();

  try {
    withCwd(repoDir, () => {
      assert.equal(hasCommits(), false);
    });
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('hasCommits returns true after the first commit', () => {
  const repoDir = initRepo();

  try {
    git(['commit', '--allow-empty', '-m', 'initial commit'], repoDir);

    withCwd(repoDir, () => {
      assert.equal(hasCommits(), true);
    });
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('hasCommits propagates a fatal HEAD error', () => {
  const repoDir = initRepo();

  try {
    git(['commit', '--allow-empty', '-m', 'initial commit'], repoDir);
    const headRef = git(['symbolic-ref', '--quiet', 'HEAD'], repoDir).trim();
    const headPath = join(repoDir, '.git', 'refs', 'heads', headRef.slice('refs/heads/'.length));
    writeFileSync(headPath, 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef\n', 'utf-8');

    withCwd(repoDir, () => {
      assert.throws(() => hasCommits(), /unknown revision|bad object|ambiguous argument/i);
    });
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('getStagedDiff returns diff when changes are staged', () => {
  const repoDir = initRepo();

  try {
    writeFileSync(join(repoDir, 'file.txt'), 'hello\n', 'utf-8');
    git(['add', 'file.txt'], repoDir);

    withCwd(repoDir, () => {
      const result = getStagedDiff();

      assert.equal(result.hasChanges, true);
      assert.equal(result.staged, true);
      assert.ok(result.diff.includes('diff --git'));
      assert.ok(result.diff.includes('+hello'));
    });
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('getStagedDiff preserves trailing whitespace on the final changed line', () => {
  const repoDir = initRepo();

  try {
    writeFileSync(join(repoDir, 'file.txt'), 'initial\n', 'utf-8');
    git(['add', 'file.txt'], repoDir);
    git(['commit', '-m', 'initial commit'], repoDir);
    writeFileSync(join(repoDir, 'file.txt'), 'initial\nfinal line with spaces   \n', 'utf-8');
    git(['add', 'file.txt'], repoDir);

    withCwd(repoDir, () => {
      const result = getStagedDiff();

      assert.equal(result.hasChanges, true);
      assert.match(result.diff, /\+final line with spaces   \r?\n$/);
    });
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('getStagedDiff handles diffs larger than the default execSync buffer', () => {
  const repoDir = initRepo();

  try {
    writeFileSync(join(repoDir, 'large.txt'), createLargeDiffText(), 'utf-8');
    git(['add', 'large.txt'], repoDir);

    withCwd(repoDir, () => {
      const result = getStagedDiff();

      assert.equal(result.hasChanges, true);
      assert.equal(result.staged, true);
      assert.ok(result.diff.length > 1024 * 1024);
      assert.ok(result.diff.includes('large diff line'));
    });
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('getStagedDiff returns empty diff when no changes are staged', () => {
  const repoDir = initRepo();

  try {
    withCwd(repoDir, () => {
      const result = getStagedDiff();

      assert.equal(result.diff, '');
      assert.equal(result.hasChanges, false);
      assert.equal(result.staged, true);
    });
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('getUnstagedDiff returns diff for unstaged changes', () => {
  const repoDir = initRepo();

  try {
    writeFileSync(join(repoDir, 'file.txt'), 'hello\n', 'utf-8');
    git(['add', 'file.txt'], repoDir);
    git(['commit', '-m', 'initial commit'], repoDir);

    writeFileSync(join(repoDir, 'file.txt'), 'hello\nworld\n', 'utf-8');

    withCwd(repoDir, () => {
      const result = getUnstagedDiff();

      assert.equal(result.hasChanges, true);
      assert.equal(result.staged, false);
      assert.ok(result.diff.includes('diff --git'));
      assert.ok(result.diff.includes('+world'));
    });
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('getUnstagedDiff includes untracked files', () => {
  const repoDir = initRepo();

  try {
    git(['commit', '--allow-empty', '-m', 'initial commit'], repoDir);
    writeFileSync(join(repoDir, 'new-file.txt'), 'untracked content\n', 'utf-8');

    withCwd(repoDir, () => {
      const result = getUnstagedDiff();

      assert.equal(result.hasChanges, true);
      assert.equal(result.staged, false);
      assert.ok(result.diff.includes('new-file.txt'));
      assert.ok(result.diff.includes('+untracked content'));
    });
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('getUnstagedDiff handles many untracked files whose paths exceed the argv limit', () => {
  const repoDir = initRepo();

  try {
    git(['commit', '--allow-empty', '-m', 'initial commit'], repoDir);
    const dir = join(repoDir, 'a'.repeat(100));
    mkdirSync(dir);
    const count = 45_000;
    for (let i = 0; i < count; i++) {
      writeFileSync(join(dir, `${String(i).padStart(6, '0')}-${'b'.repeat(95)}.txt`), `file ${i}\n`, 'utf-8');
    }

    withCwd(repoDir, () => {
      const result = getUnstagedDiff();

      assert.equal(result.hasChanges, true);
      assert.equal(result.diff.match(/^diff --git /gm).length, count);
      assert.ok(result.diff.includes(`+file ${count - 1}\n`));
    });
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('getUnstagedDiff includes root-level untracked files when run from a subdirectory', () => {
  const repoDir = initRepo();

  try {
    git(['commit', '--allow-empty', '-m', 'initial commit'], repoDir);
    mkdirSync(join(repoDir, 'sub'));
    writeFileSync(join(repoDir, 'top-only.txt'), 'top content\n', 'utf-8');

    withCwd(join(repoDir, 'sub'), () => {
      const result = getUnstagedDiff();

      assert.equal(result.hasChanges, true);
      assert.ok(result.diff.includes('top-only.txt'));
      assert.ok(result.diff.includes('+top content'));
    });
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('getUnstagedDiff combines tracked and untracked changes without duplication', () => {
  const repoDir = initRepo();

  try {
    writeFileSync(join(repoDir, 'file.txt'), 'hello\n', 'utf-8');
    git(['add', 'file.txt'], repoDir);
    git(['commit', '-m', 'initial commit'], repoDir);
    writeFileSync(join(repoDir, 'file.txt'), 'hello\nworld\n', 'utf-8');
    writeFileSync(join(repoDir, 'new-file.txt'), 'untracked content\n', 'utf-8');

    withCwd(repoDir, () => {
      const result = getUnstagedDiff();
      const trackedHunks = result.diff.match(/^diff --git a\/file\.txt b\/file\.txt$/gm) ?? [];

      assert.equal(trackedHunks.length, 1);
      assert.equal((result.diff.match(/\+world/g) ?? []).length, 1);
      assert.ok(result.diff.includes('+untracked content'));
    });
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('getUnstagedDiff handles untracked filenames with pathspec magic', { skip: process.platform === 'win32' }, () => {
  const repoDir = initRepo();
  const filename = ':(top)foo';

  try {
    git(['commit', '--allow-empty', '-m', 'initial commit'], repoDir);
    writeFileSync(join(repoDir, filename), 'untracked content\n', 'utf-8');

    withCwd(repoDir, () => {
      const result = getUnstagedDiff();

      assert.equal(result.hasChanges, true);
      assert.ok(result.diff.includes(filename));
      assert.ok(result.diff.includes('+untracked content'));
    });
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('getUnstagedDiff includes an untracked embedded git repository', () => {
  const repoDir = initRepo();

  try {
    git(['commit', '--allow-empty', '-m', 'initial commit'], repoDir);
    const nestedRepoDir = join(repoDir, 'nested');
    mkdirSync(nestedRepoDir);
    git(['init'], nestedRepoDir);
    writeFileSync(join(nestedRepoDir, 'nested-file.txt'), 'nested content\n', 'utf-8');
    git(['config', 'user.name', 'Nested Test User'], nestedRepoDir);
    git(['config', 'user.email', 'nested-test@example.com'], nestedRepoDir);
    git(['add', 'nested-file.txt'], nestedRepoDir);
    git(['commit', '-m', 'initial nested commit'], nestedRepoDir);

    withCwd(repoDir, () => {
      const result = getUnstagedDiff();

      assert.equal(result.hasChanges, true);
      assert.ok(result.diff.includes('nested'));
      assert.ok(result.diff.includes('new file mode 160000'));
    });
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('getUnstagedDiff skips an uncommitted embedded repo without dropping other untracked files', () => {
  const repoDir = initRepo();

  try {
    git(['commit', '--allow-empty', '-m', 'initial commit'], repoDir);
    const nestedRepoDir = join(repoDir, 'nested');
    mkdirSync(nestedRepoDir);
    git(['init'], nestedRepoDir);
    writeFileSync(join(repoDir, 'plain.txt'), 'plain content\n', 'utf-8');

    withCwd(repoDir, () => {
      const result = getUnstagedDiff();

      assert.equal(result.hasChanges, true);
      assert.ok(result.diff.includes('plain.txt'));
      assert.ok(!result.diff.includes('new file mode 160000'));
    });
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('getUnstagedDiff includes staged and deeply nested files of an unborn embedded repo', () => {
  const repoDir = initRepo();

  try {
    git(['commit', '--allow-empty', '-m', 'initial commit'], repoDir);
    const nestedRepoDir = join(repoDir, 'nested');
    const deepRepoDir = join(nestedRepoDir, 'deep');
    mkdirSync(deepRepoDir, { recursive: true });
    git(['init'], nestedRepoDir);
    writeFileSync(join(nestedRepoDir, 'staged.txt'), 'staged content\n', 'utf-8');
    git(['add', 'staged.txt'], nestedRepoDir);
    git(['init'], deepRepoDir);
    writeFileSync(join(deepRepoDir, 'deep.txt'), 'deep content\n', 'utf-8');

    withCwd(repoDir, () => {
      const result = getUnstagedDiff();

      assert.equal(result.hasChanges, true);
      assert.ok(result.diff.includes('nested/staged.txt'));
      assert.ok(result.diff.includes('nested/deep/deep.txt'));
      assert.ok(!result.diff.includes('new file mode 160000'));
    });
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('getUnstagedDiff diffs committed nested repos under an unborn nested repo against their HEAD', () => {
  const repoDir = initRepo();

  try {
    git(['commit', '--allow-empty', '-m', 'initial commit'], repoDir);
    const nestedRepoDir = join(repoDir, 'nested');
    const innerRepoDir = join(nestedRepoDir, 'inner');
    mkdirSync(innerRepoDir, { recursive: true });
    git(['init'], nestedRepoDir);
    writeFileSync(join(nestedRepoDir, 'n.txt'), 'n content\n', 'utf-8');
    git(['init'], innerRepoDir);
    git(['config', 'user.name', 'Inner Test User'], innerRepoDir);
    git(['config', 'user.email', 'inner-test@example.com'], innerRepoDir);
    writeFileSync(join(innerRepoDir, 'c.txt'), 'committed content\n', 'utf-8');
    git(['add', 'c.txt'], innerRepoDir);
    git(['commit', '-m', 'inner commit'], innerRepoDir);
    writeFileSync(join(innerRepoDir, 'u.txt'), 'untracked content\n', 'utf-8');

    withCwd(repoDir, () => {
      const result = getUnstagedDiff();

      assert.ok(result.diff.includes('diff --git a/nested/inner/u.txt b/nested/inner/u.txt'));
      assert.ok(!result.diff.includes('nested/inner/c.txt'));
      assert.ok(!result.diff.includes('committed content'));
    });
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('getUnstagedDiff keeps nested rename header quoting consistent when core.quotePath is disabled', () => {
  const repoDir = initRepo();

  try {
    git(['commit', '--allow-empty', '-m', 'initial commit'], repoDir);
    const nestedRepoDir = join(repoDir, 'nested');
    const innerRepoDir = join(nestedRepoDir, 'inner');
    mkdirSync(innerRepoDir, { recursive: true });
    git(['init'], nestedRepoDir);
    git(['init'], innerRepoDir);
    git(['config', 'user.name', 'Inner Test User'], innerRepoDir);
    git(['config', 'user.email', 'inner-test@example.com'], innerRepoDir);
    writeFileSync(join(innerRepoDir, 'café.txt'), 'content\n', 'utf-8');
    git(['add', 'café.txt'], innerRepoDir);
    git(['commit', '-m', 'add file'], innerRepoDir);
    git(['config', 'diff.renames', 'true'], innerRepoDir);
    git(['config', 'core.quotePath', 'false'], innerRepoDir);
    git(['mv', 'café.txt', 'ümlaut.txt'], innerRepoDir);

    withCwd(repoDir, () => {
      const result = getUnstagedDiff();

      assert.ok(
        result.diff.includes('diff --git "a/nested/inner/caf\\303\\251.txt" "b/nested/inner/\\303\\274mlaut.txt"'),
      );
      assert.ok(result.diff.includes('rename from "nested/inner/caf\\303\\251.txt"'));
      assert.ok(result.diff.includes('rename to "nested/inner/\\303\\274mlaut.txt"'));
      assert.ok(!result.diff.includes('café'));
    });
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('getUnstagedDiff renders staged embedded repos inside an unborn nested repo as gitlinks', () => {
  const repoDir = initRepo();

  try {
    git(['commit', '--allow-empty', '-m', 'initial commit'], repoDir);
    const nestedRepoDir = join(repoDir, 'nested');
    const embeddedDir = join(nestedRepoDir, 'embedded');
    mkdirSync(embeddedDir, { recursive: true });
    git(['init'], nestedRepoDir);
    git(['init'], embeddedDir);
    git(['config', 'user.name', 'Embedded Test User'], embeddedDir);
    git(['config', 'user.email', 'embedded-test@example.com'], embeddedDir);
    writeFileSync(join(embeddedDir, 'inner.txt'), 'inner\n', 'utf-8');
    git(['add', 'inner.txt'], embeddedDir);
    git(['commit', '-m', 'inner commit'], embeddedDir);
    const embeddedSha = git(['rev-parse', 'HEAD'], embeddedDir).trim();
    git(['add', 'embedded'], nestedRepoDir);

    withCwd(repoDir, () => {
      const result = getUnstagedDiff();

      assert.equal(result.hasChanges, true);
      assert.ok(result.diff.includes('diff --git a/nested/embedded b/nested/embedded'));
      assert.ok(result.diff.includes('new file mode 160000'));
      assert.ok(result.diff.includes(`+Subproject commit ${embeddedSha}`));
    });
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('getUnstagedDiff handles diffs larger than the default execSync buffer', () => {
  const repoDir = initRepo();

  try {
    writeFileSync(join(repoDir, 'large.txt'), 'initial\n', 'utf-8');
    git(['add', 'large.txt'], repoDir);
    git(['commit', '-m', 'initial commit'], repoDir);

    writeFileSync(join(repoDir, 'large.txt'), createLargeDiffText(), 'utf-8');

    withCwd(repoDir, () => {
      const result = getUnstagedDiff();

      assert.equal(result.hasChanges, true);
      assert.equal(result.staged, false);
      assert.ok(result.diff.length > 1024 * 1024);
      assert.ok(result.diff.includes('large diff line'));
    });
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('commit commits staged changes and returns output with the commit hash', () => {
  const repoDir = initRepo();

  try {
    writeFileSync(join(repoDir, 'file.txt'), 'hello\n', 'utf-8');
    git(['add', 'file.txt'], repoDir);

    withCwd(repoDir, () => {
      const result = commit('test: add file');

      assert.match(result.hash, /^[a-f0-9]{7,}$/);
      assert.equal(result.summary, 'test: add file');
      assert.match(result.output, /\[[^\]]*[a-f0-9]{7,}\] test: add file/);
    });

    const hash = git(['rev-parse', 'HEAD'], repoDir).trim();
    const log = git(['log', '--oneline', '-1'], repoDir);

    assert.match(hash, /^[a-f0-9]{40}$/);
    assert.ok(log.includes('test: add file'));
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('commit uses the provided index snapshot instead of a later index change', () => {
  const repoDir = initRepo();

  try {
    writeFileSync(join(repoDir, 'file.txt'), 'initial\n', 'utf-8');
    git(['add', 'file.txt'], repoDir);
    git(['commit', '-m', 'initial commit'], repoDir);

    writeFileSync(join(repoDir, 'file.txt'), 'verified content\n', 'utf-8');
    git(['add', 'file.txt'], repoDir);
    const indexSnapshot = createIndexSnapshot(repoDir);

    try {
      writeFileSync(join(repoDir, 'file.txt'), 'changed after verification\n', 'utf-8');
      git(['add', 'file.txt'], repoDir);

      commit('test: commit verified snapshot', undefined, repoDir, indexSnapshot.path);
    } finally {
      indexSnapshot.cleanup();
    }

    assert.equal(git(['show', 'HEAD:file.txt'], repoDir), 'verified content\n');
    assert.equal(git(['show', ':file.txt'], repoDir), 'changed after verification\n');
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('commit parses detached HEAD commit output', () => {
  const repoDir = initRepo();

  try {
    writeFileSync(join(repoDir, 'file.txt'), 'hello\n', 'utf-8');
    git(['add', 'file.txt'], repoDir);
    git(['commit', '-m', 'initial commit'], repoDir);
    git(['checkout', '--detach'], repoDir);

    writeFileSync(join(repoDir, 'file.txt'), 'hello\ndetached\n', 'utf-8');
    git(['add', 'file.txt'], repoDir);

    withCwd(repoDir, () => {
      const result = commit('test: detached commit');

      assert.match(result.hash, /^[a-f0-9]{7,}$/);
      assert.equal(result.summary, 'test: detached commit');
      assert.match(
        result.output,
        /\[(?:detached HEAD|\(HEAD detached at [^)]+\)) [a-f0-9]{7,}\] test: detached commit/,
      );
    });
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('commit succeeds when a pre-commit hook writes more than 1 MB', () => {
  const repoDir = initRepo();

  try {
    writeFileSync(join(repoDir, 'file.txt'), 'hello\n', 'utf-8');
    git(['add', 'file.txt'], repoDir);
    const hooksDir = join(repoDir, '.git', 'hooks');
    git(['config', 'core.hooksPath', hooksDir], repoDir);
    const hookBody = 'require("fs").writeFileSync(".git/hook-ran", ""); process.stdout.write("x".repeat(2097152));';
    const quotedExecPath = `'${process.execPath.replace(/'/g, `'\\''`)}'`;
    writeFileSync(join(hooksDir, 'pre-commit'), `#!/bin/sh\nexec ${quotedExecPath} -e '${hookBody}'\n`, {
      encoding: 'utf-8',
      mode: 0o755,
    });

    withCwd(repoDir, () => {
      const result = commit('test: chatty hook');

      assert.match(result.hash, /^[a-f0-9]{7,}$/);
      assert.equal(result.summary, 'test: chatty hook');
    });
    assert.equal(existsSync(join(repoDir, '.git', 'hook-ran')), true);
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('commit passes the message to git through stdin', () => {
  const distModule = new URL('../dist/git/diff.js', import.meta.url).href;
  const script = [
    'import { createRequire, syncBuiltinESMExports } from "node:module";',
    '',
    'const require = createRequire(import.meta.url);',
    'const childProcess = require("node:child_process");',
    'const calls = [];',
    'childProcess.spawnSync = (file, args, options) => {',
    '  calls.push({ file, args, input: options?.input });',
    '  return { error: undefined, status: 0, stderr: "", stdout: "[main abc1234] test: message\\n" };',
    '};',
    'syncBuiltinESMExports();',
    '',
    'const { commit } = await import(' + JSON.stringify(distModule) + ');',
    'const result = commit("test: message", "body text");',
    'process.stdout.write(JSON.stringify({ result, calls }));',
  ].join('\n');

  const output = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf-8',
  });
  const { result, calls } = JSON.parse(output);

  assert.equal(result.summary, 'test: message');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, ['commit', '-F', '-']);
  assert.equal(calls[0].input, 'test: message\n\nbody text');
});

test('getBranchName returns the current branch name', () => {
  const repoDir = initRepo();

  try {
    git(['commit', '--allow-empty', '-m', 'initial commit'], repoDir);
    const branchName = git(['rev-parse', '--abbrev-ref', 'HEAD'], repoDir).trim();

    withCwd(repoDir, () => {
      assert.equal(getBranchName(), branchName);
    });
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('getBranchName returns the unborn branch name on a repo without commits', () => {
  const repoDir = initRepo();

  try {
    const branchName = git(['symbolic-ref', '--short', 'HEAD'], repoDir).trim();
    const diffModuleUrl = new URL('../dist/git/diff.js', import.meta.url).href;
    const child = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { getBranchName } = await import(${JSON.stringify(diffModuleUrl)});
         process.stdout.write(getBranchName());`,
      ],
      { cwd: repoDir, encoding: 'utf8' },
    );

    assert.equal(child.status, 0);
    assert.equal(child.stdout, branchName);
    assert.equal(child.stderr, '');
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('getBranchName returns unknown when git command fails', () => {
  const dir = createTempDir();

  try {
    withCwd(dir, () => {
      assert.equal(getBranchName(), 'unknown');
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('getStagedDiff and getUnstagedDiff return plain diffs when color.ui=always', () => {
  const repoDir = initRepo();

  try {
    git(['config', 'color.ui', 'always'], repoDir);
    git(['commit', '--allow-empty', '-m', 'initial commit'], repoDir);
    writeFileSync(join(repoDir, 'f.txt'), 'one\n');
    git(['add', 'f.txt'], repoDir);

    withCwd(repoDir, () => {
      assert.match(getStagedDiff().diff, /^diff --git/);
    });

    git(['commit', '-m', 'add f'], repoDir);
    writeFileSync(join(repoDir, 'f.txt'), 'one\ntwo\n');
    writeFileSync(join(repoDir, 'untracked.txt'), 'new\nfile\n');

    withCwd(repoDir, () => {
      const { diff } = getUnstagedDiff();
      assert.match(diff, /^diff --git/);
      assert.match(diff, /untracked\.txt/);
      assert.doesNotMatch(diff, /\u001b/);
    });
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('getLastCommitMessage returns the last commit message in a repo with commits', () => {
  const repoDir = initRepo();

  try {
    git(['commit', '--allow-empty', '-m', 'initial commit'], repoDir);
    git(['commit', '--allow-empty', '-m', 'second commit'], repoDir);

    withCwd(repoDir, () => {
      assert.equal(getLastCommitMessage(), 'second commit');
    });
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('getLastCommitMessage returns empty string when there are no commits or in a non-git repo', () => {
  const repoDir = initRepo();
  const nonGitDir = createTempDir();

  try {
    withCwd(repoDir, () => {
      assert.equal(getLastCommitMessage(), '');
    });

    withCwd(nonGitDir, () => {
      assert.equal(getLastCommitMessage(), '');
    });
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
    rmSync(nonGitDir, { recursive: true, force: true });
  }
});

test('getHeadHash returns undefined for an unborn HEAD or a non-git directory', () => {
  const repoDir = initRepo();
  const nonGitDir = createTempDir();

  try {
    assert.equal(getHeadHash(repoDir), undefined);
    assert.equal(getHeadHash(nonGitDir), undefined);
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
    rmSync(nonGitDir, { recursive: true, force: true });
  }
});

test('getHeadHash returns the HEAD hash after the first commit', () => {
  const repoDir = initRepo();

  try {
    git(['commit', '--allow-empty', '-m', 'initial commit'], repoDir);
    const expected = git(['rev-parse', 'HEAD'], repoDir).trim();

    assert.equal(getHeadHash(repoDir), expected);
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('getGitExecutable ignores empty and relative PATH entries', () => {
  const cwdDir = createTempDir();
  const gitName = process.platform === 'win32' ? 'git.exe' : 'git';
  try {
    writeFileSync(join(cwdDir, gitName), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const modulePath = new URL('../dist/git/diff.js', import.meta.url).href;
    const script = `import(${JSON.stringify(modulePath)}).then((m) => console.log(m.getGitExecutable()))`;
    const env = { ...process.env };
    for (const key of Object.keys(env)) {
      if (key.toUpperCase() === 'PATH' || key.toUpperCase() === 'GIT_EXEC_PATH') {
        delete env[key];
      }
    }
    env.PATH = ['', '.', process.env.PATH ?? process.env.Path ?? ''].join(delimiter);
    const output = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: cwdDir,
      encoding: 'utf-8',
      env,
    }).trim();
    assert.notEqual(output, join(cwdDir, gitName));
    assert.equal(basename(output).toLowerCase(), gitName);
  } finally {
    rmSync(cwdDir, { recursive: true, force: true });
  }
});

test('getGitErrorDetail prefers trimmed stderr, then message, then fallback', () => {
  assert.equal(getGitErrorDetail({ stderr: Buffer.from('  fatal: boom\n') }, 'fb'), 'fatal: boom');
  assert.equal(getGitErrorDetail({ stderr: '   \n', message: 'Command failed' }, 'fb'), 'Command failed');
  assert.equal(getGitErrorDetail({ message: '' }, 'fb'), 'fb');
  assert.equal(getGitErrorDetail(undefined, 'fb'), 'fb');
});

test(
  'oversized and failing diff reads report errors through the diff wrappers',
  { skip: process.platform === 'win32' },
  () => {
    const repoDir = initRepo();
    const stubDir = createTempDir();
    const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf-8' }).trim();

    try {
      writeFileSync(
        join(stubDir, 'git'),
        [
          '#!/bin/sh',
          'case " $* " in *" diff "*)',
          '  if [ "$STUB_MODE" = big ]; then yes "large diff line" | head -c 105000000; exit 0; fi',
          '  if [ "$STUB_MODE" = fatal ]; then echo "fatal: boom" >&2; exit 128; fi;;',
          'esac',
          'exec "$REAL_GIT" "$@"',
          '',
        ].join('\n'),
        { mode: 0o755 },
      );

      const runChild = (mode, call) => {
        const moduleUrl = new URL('../dist/git/diff.js', import.meta.url).href;
        const script = `import * as diff from ${JSON.stringify(moduleUrl)};
const call = ${JSON.stringify(call)};
try {
  const result = call === 'staged-async' ? await diff.getStagedDiffWithSignal(process.cwd())
    : call === 'staged' ? diff.getStagedDiff() : diff.getUnstagedDiff();
  console.log(JSON.stringify({ ok: true, length: result.diff.length }));
} catch (err) {
  console.log(JSON.stringify({ code: err.code ?? null, message: err.message }));
}`;
        const output = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
          cwd: repoDir,
          encoding: 'utf-8',
          env: {
            ...process.env,
            PATH: `${stubDir}${delimiter}${process.env.PATH}`,
            REAL_GIT: realGit,
            STUB_MODE: mode,
          },
        });
        return JSON.parse(output.trim().split('\n').pop());
      };

      const staged = runChild('big', 'staged');
      assert.match(staged.message, /^Staged diff is larger than 100 MB/);
      assert.match(staged.message, /`git diff --cached --stat`/);

      const unstaged = runChild('big', 'unstaged');
      assert.match(unstaged.message, /^Unstaged diff is larger than 100 MB/);
      assert.match(unstaged.message, /`git diff --stat`/);

      const stagedAsync = runChild('big', 'staged-async');
      assert.match(stagedAsync.message, /^Staged diff is larger than 100 MB/);

      const unrelated = runChild('fatal', 'staged');
      assert.match(unrelated.message, /fatal: boom/);
      assert.doesNotMatch(unrelated.message, /larger than/);
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
      rmSync(stubDir, { recursive: true, force: true });
    }
  },
);
