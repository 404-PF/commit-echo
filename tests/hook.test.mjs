import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';

import { git } from './helpers/git.mjs';
import {
  buildHookCommitMessage,
  buildHookScript,
  getStagedDiffForPrepareHook,
  installCommitHooks,
  uninstallCommitHooks,
  runPostCommitHook,
  runPrepareCommitMsgHook,
  shouldSkipPrepareCommitMsgHook,
} from '../dist/git/hook.js';

const MOCK_PROFILE = {
  avgLength: 0,
  commonPrefixes: [],
  prefixRates: {},
  imperativeRate: 0,
  sentenceCaseRate: 0,
  usesScopeRate: 0,
  usesBodyRate: 0,
  totalCommits: 0,
};

function initRepo() {
  const repoDir = mkdtempSync(join(tmpdir(), 'commit-echo-hook-test-'));

  git(['init'], repoDir);
  git(['config', 'user.name', 'Test User'], repoDir);
  git(['config', 'user.email', 'test@example.com'], repoDir);

  return repoDir;
}

async function withCwdAsync(dir, fn) {
  const previousCwd = process.cwd();

  try {
    process.chdir(dir);
    return await fn();
  } finally {
    process.chdir(previousCwd);
  }
}

test('shouldSkipPrepareCommitMsgHook skips commit message sources that should not be rewritten', () => {
  assert.equal(shouldSkipPrepareCommitMsgHook(''), false);
  assert.equal(shouldSkipPrepareCommitMsgHook('template'), false);
  assert.equal(shouldSkipPrepareCommitMsgHook('message'), true);
  assert.equal(shouldSkipPrepareCommitMsgHook('merge'), true);
  assert.equal(shouldSkipPrepareCommitMsgHook('squash'), true);
  assert.equal(shouldSkipPrepareCommitMsgHook('commit'), true);
});

test('buildHookCommitMessage preserves commit template comments', () => {
  const result = buildHookCommitMessage(
    { index: 1, message: 'feat: add hook support', body: 'Explain the change.' },
    '# Please enter the commit message for your changes.\n\n# Lines starting with # will be ignored.',
  );

  assert.ok(result.startsWith('feat: add hook support\n\nExplain the change.'));
  assert.ok(result.includes('# Please enter the commit message for your changes.'));
  assert.ok(result.includes('# Lines starting with # will be ignored.'));
});

test('buildHookCommitMessage preserves non-comment template content', () => {
  const result = buildHookCommitMessage(
    { index: 1, message: 'feat: add hook support', body: 'Explain the change.' },
    'Ticket: ABC-123\n\nDetails:\n- add tests\n# comment',
  );

  assert.ok(result.startsWith('feat: add hook support\n\nExplain the change.'));
  assert.ok(result.includes('Ticket: ABC-123'));
  assert.ok(result.includes('Details:'));
  assert.ok(result.includes('# comment'));
});

test('buildHookCommitMessage indents suggested lines starting with # so git keeps them', () => {
  const result = buildHookCommitMessage(
    { index: 1, message: 'feat: add hook support', body: '## Changes\n- item one\n#123 related' },
    '# Please enter the commit message for your changes.',
  );

  assert.equal(
    result,
    'feat: add hook support\n\n ## Changes\n- item one\n #123 related\n\n# Please enter the commit message for your changes.',
  );
});

test('buildHookCommitMessage indents a subject starting with # so git keeps it', () => {
  const result = buildHookCommitMessage({ index: 1, message: '#42 Fix crash', body: 'Details here' });

  assert.equal(result, ' #42 Fix crash\n\nDetails here');
});

test('buildHookCommitMessage escapes lines starting with the active comment character', () => {
  const result = buildHookCommitMessage(
    { index: 1, message: ';42 Fix crash', body: ';123 related' },
    '; Please enter the commit message.',
    ';',
  );

  assert.equal(result, ' ;42 Fix crash\n\n ;123 related\n\n; Please enter the commit message.');
});

test('buildHookCommitMessage does not escape # lines when git uses another comment character', () => {
  const result = buildHookCommitMessage(
    { index: 1, message: '#42 Fix crash', body: '#123 related' },
    '; Please enter the commit message.',
    ';',
  );

  assert.equal(result, '#42 Fix crash\n\n#123 related\n\n; Please enter the commit message.');
});

test('buildHookCommitMessage picks an auto comment character unused by the message', () => {
  const result = buildHookCommitMessage(
    { index: 1, message: '#42 Fix crash', body: ';note' },
    '# template comment',
    'auto',
  );

  assert.equal(result, '#42 Fix crash\n\n;note\n\n# template comment');
});

test('buildHookCommitMessage does not indent # lines when git uses a space comment character', () => {
  const result = buildHookCommitMessage({ index: 1, message: '#42 Fix crash', body: 'Details here' }, '', ' ');

  assert.equal(result, '#42 Fix crash\n\nDetails here');
});

test('buildHookCommitMessage preserves template whitespace exactly', () => {
  const template = '\nTicket: ABC-123\n\nDetails:\n- add tests\n# comment\n\n';
  const result = buildHookCommitMessage(
    { index: 1, message: 'feat: add hook support', body: 'Explain the change.' },
    template,
  );

  assert.equal(result, `feat: add hook support\n\nExplain the change.\n\n${template}`);
});

test(
  'buildHookScript chains backup hook with the captured CLI and PATH fallback',
  { skip: process.platform !== 'win32' },
  () => {
    const script = buildHookScript(
      'prepare-commit-msg',
      'c:\\tools\\commit-echo\\dist\\index.js',
      'c:\\repo\\.git\\hooks\\prepare-commit-msg.commit-echo.bak',
    );

    const quotedExecPath = `'${process.execPath.replace(/\\/g, '/').replace(/'/g, `'"'"'`)}'`;
    assert.ok(script.includes(`then ${quotedExecPath} 'c:/tools/commit-echo/dist/index.js' hook`));
    assert.match(
      script,
      /elif command -v node >\/dev\/null 2>&1; then node 'c:\/tools\/commit-echo\/dist\/index\.js' hook/,
    );
    assert.match(
      script,
      /elif command -v commit-echo >\/dev\/null 2>&1; then commit-echo hook 'prepare-commit-msg' "\$@"; fi/,
    );
    assert.match(
      script,
      /if \[ -x 'c:\/repo\/\.git\/hooks\/prepare-commit-msg\.commit-echo\.bak' \]; then 'c:\/repo\/\.git\/hooks\/prepare-commit-msg.commit-echo.bak' "\$@" \|\| exit \$\?; else sh 'c:\/repo\/\.git\/hooks\/prepare-commit-msg.commit-echo.bak' "\$@" \|\| exit \$\?; fi/,
    );
  },
);

test('buildHookScript invokes the post-commit entry point', { skip: process.platform !== 'win32' }, () => {
  const script = buildHookScript(
    'post-commit',
    'c:\\tools\\commit-echo\\dist\\index.js',
    'c:\\repo\\.git\\hooks\\post-commit.commit-echo.bak',
  );

  assert.match(script, /commit-echo managed hook post-commit/);
  assert.match(
    script,
    /if \[ -f 'c:\/tools\/commit-echo\/dist\/index\.js' \]; then if \[ -x '[^']+' \]; then '[^']+' 'c:\/tools\/commit-echo\/dist\/index\.js' hook 'post-commit' "\$@"; elif command -v node .*elif command -v commit-echo >\/dev\/null 2>&1; then commit-echo hook 'post-commit' "\$@"; fi; elif command -v commit-echo >\/dev\/null 2>&1; then commit-echo hook 'post-commit' "\$@"; fi/,
  );
});

test('buildHookScript safely quotes paths containing shell metacharacters', () => {
  const script = buildHookScript('prepare-commit-msg', "/tmp/commit-echo/it's/$(bad)/index.js");

  assert.match(
    script,
    /if \[ -f '\/tmp\/commit-echo\/it'"'"'s\/\$\(bad\)\/index\.js' \]; then if \[ -x '[^']+' \]; then '[^']+' '\/tmp\/commit-echo\/it'"'"'s\/\$\(bad\)\/index\.js' hook 'prepare-commit-msg' "\$@"; elif command -v node .*elif command -v commit-echo >\/dev\/null 2>&1; then commit-echo hook 'prepare-commit-msg' "\$@"; fi; elif command -v commit-echo >\/dev\/null 2>&1; then commit-echo hook 'prepare-commit-msg' "\$@"; fi/,
  );
});

test(
  'buildHookScript preserves backslashes in POSIX paths',
  { skip: process.platform === 'win32' },
  () => {
    const script = buildHookScript('prepare-commit-msg', '/home/u/my\\tools/commit-echo/dist/index.js');

    assert.ok(script.includes("if [ -f '/home/u/my\\tools/commit-echo/dist/index.js' ]"));
    assert.ok(!script.includes('my/tools'));
  },
);

test(
  'generated hooks prefer the captured CLI over PATH and fall back when it is missing',
  { skip: process.platform === 'win32' },
  () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'commit-echo-hook-resolution-test-'));
    const binDir = join(tempDir, 'bin');
    const cliPath = join(tempDir, 'saved-cli.js');
    const hookPath = join(tempDir, 'hook.sh');
    const messagePath = join(tempDir, 'message');
    const resultPath = join(tempDir, 'result');
    const pathCliPath = join(binDir, 'commit-echo');

    mkdirSync(binDir, { recursive: true });
    writeFileSync(cliPath, "require('node:fs').writeFileSync(process.env.COMMIT_ECHO_RESULT, 'saved');", 'utf-8');
    writeFileSync(pathCliPath, '#!/bin/sh\nprintf "%s" path > "$COMMIT_ECHO_RESULT"\n', 'utf-8');
    chmodSync(pathCliPath, 0o755);
    writeFileSync(
      hookPath,
      `#!/bin/sh
${buildHookScript('prepare-commit-msg', cliPath)}
`,
      'utf-8',
    );
    chmodSync(hookPath, 0o755);

    const env = {
      ...process.env,
      PATH: `${binDir}${process.env.PATH ? `:${process.env.PATH}` : ''}`,
      COMMIT_ECHO_RESULT: resultPath,
    };

    try {
      const firstRun = spawnSync(hookPath, [messagePath], { env, encoding: 'utf-8' });
      assert.equal(firstRun.status, 0, firstRun.stderr);
      assert.equal(readFileSync(resultPath, 'utf-8'), 'saved');

      rmSync(cliPath);
      rmSync(resultPath);
      const fallbackRun = spawnSync(hookPath, [messagePath], { env, encoding: 'utf-8' });
      assert.equal(fallbackRun.status, 0, fallbackRun.stderr);
      assert.equal(readFileSync(resultPath, 'utf-8'), 'path');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  },
);

test('installCommitHooks writes a managed hook file inside the current repository', async () => {
  const repoDir = initRepo();

  try {
    await withCwdAsync(repoDir, async () => {
      const { prepareCommitMsgPath: resolvedHookPath } = await installCommitHooks(join(repoDir, 'dist', 'index.js'));
      assert.ok(existsSync(resolvedHookPath));
      assert.equal(isAbsolute(resolvedHookPath), true);
      assert.equal(resolvedHookPath, realpathSync(join(repoDir, '.git', 'hooks', 'prepare-commit-msg')));
      const content = readFileSync(resolvedHookPath, 'utf-8');
      const postCommitHookPath = join(repoDir, '.git', 'hooks', 'post-commit');
      assert.match(content, /commit-echo managed hook prepare-commit-msg/);
      assert.match(content, /'.*' '.*dist\/index\.js' hook 'prepare-commit-msg' "\$@"/);
      assert.ok(existsSync(postCommitHookPath));
      assert.match(readFileSync(postCommitHookPath, 'utf-8'), /hook 'post-commit' "\$@"/);
    });
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('installCommitHooks preserves existing hooks and uninstall restores them', async () => {
  const repoDir = initRepo();
  const hooksDir = join(repoDir, '.git', 'hooks');
  const originalPrepare = '#!/bin/sh\necho original prepare\n';
  const originalPost = '#!/bin/sh\necho original post\n';
  const originalPreparePath = join(hooksDir, 'prepare-commit-msg');
  const originalPostPath = join(hooksDir, 'post-commit');
  writeFileSync(originalPreparePath, originalPrepare, 'utf-8');
  writeFileSync(originalPostPath, originalPost, 'utf-8');
  chmodSync(originalPreparePath, 0o640);
  chmodSync(originalPostPath, 0o750);

  try {
    await withCwdAsync(repoDir, async () => {
      await installCommitHooks(join(repoDir, 'dist', 'index.js'));

      const prepareBackup = join(hooksDir, 'prepare-commit-msg.commit-echo.bak');
      const postBackup = join(hooksDir, 'post-commit.commit-echo.bak');
      assert.equal(readFileSync(prepareBackup, 'utf-8'), originalPrepare);
      assert.equal(readFileSync(postBackup, 'utf-8'), originalPost);

      await installCommitHooks(join(repoDir, 'dist', 'index.js'));
      assert.equal(readFileSync(prepareBackup, 'utf-8'), originalPrepare);
      assert.equal(readFileSync(postBackup, 'utf-8'), originalPost);

      const result = await uninstallCommitHooks();
      assert.equal(result.restored.length, 2);
      assert.equal(result.removed.length, 0);
      assert.equal(result.skipped.length, 0);
      assert.equal(readFileSync(join(hooksDir, 'prepare-commit-msg'), 'utf-8'), originalPrepare);
      assert.equal(readFileSync(join(hooksDir, 'post-commit'), 'utf-8'), originalPost);
      assert.equal(existsSync(prepareBackup), false);
      assert.equal(existsSync(postBackup), false);
      if (process.platform !== 'win32') {
        assert.equal(statSync(originalPreparePath).mode & 0o7777, 0o640);
        assert.equal(statSync(originalPostPath).mode & 0o7777, 0o750);
      }
    });
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('installCommitHooks refuses to reinstall over empty and whitespace-only replacement hooks', async () => {
  const repoDir = initRepo();
  const hooksDir = join(repoDir, '.git', 'hooks');
  const preparePath = join(hooksDir, 'prepare-commit-msg');
  const postPath = join(hooksDir, 'post-commit');
  const prepareBackupPath = `${preparePath}.commit-echo.bak`;
  const postBackupPath = `${postPath}.commit-echo.bak`;
  const originalPrepare = '#!/bin/sh\necho original prepare\n';
  const originalPost = '#!/bin/sh\necho original post\n';
  writeFileSync(preparePath, originalPrepare, 'utf-8');
  writeFileSync(postPath, originalPost, 'utf-8');

  try {
    await withCwdAsync(repoDir, async () => {
      await installCommitHooks(join(repoDir, 'dist', 'index.js'));

      const emptyPrepare = '';
      const whitespaceOnlyPost = ' \n\t ';
      writeFileSync(preparePath, emptyPrepare, 'utf-8');
      writeFileSync(postPath, whitespaceOnlyPost, 'utf-8');

      await assert.rejects(
        () => installCommitHooks(join(repoDir, 'dist', 'index.js')),
        /Refusing to reinstall over replaced hook/,
      );
      assert.equal(readFileSync(preparePath, 'utf-8'), emptyPrepare);
      assert.equal(readFileSync(postPath, 'utf-8'), whitespaceOnlyPost);
      assert.equal(readFileSync(prepareBackupPath, 'utf-8'), originalPrepare);
      assert.equal(readFileSync(postBackupPath, 'utf-8'), originalPost);
    });
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('installCommitHooks backs up empty and whitespace-only user hooks on first install', async () => {
  const repoDir = initRepo();
  const hooksDir = join(repoDir, '.git', 'hooks');
  const preparePath = join(hooksDir, 'prepare-commit-msg');
  const postPath = join(hooksDir, 'post-commit');
  const prepareBackupPath = `${preparePath}.commit-echo.bak`;
  const postBackupPath = `${postPath}.commit-echo.bak`;
  const emptyPrepare = '';
  const whitespaceOnlyPost = ' \n\t ';
  writeFileSync(preparePath, emptyPrepare, 'utf-8');
  writeFileSync(postPath, whitespaceOnlyPost, 'utf-8');

  try {
    await withCwdAsync(repoDir, async () => {
      await installCommitHooks(join(repoDir, 'dist', 'index.js'));

      assert.equal(readFileSync(prepareBackupPath, 'utf-8'), emptyPrepare);
      assert.equal(readFileSync(postBackupPath, 'utf-8'), whitespaceOnlyPost);

      const result = await uninstallCommitHooks();
      assert.equal(result.restored.length, 2);
      assert.equal(result.removed.length, 0);
      assert.equal(readFileSync(preparePath, 'utf-8'), emptyPrepare);
      assert.equal(readFileSync(postPath, 'utf-8'), whitespaceOnlyPost);
      assert.equal(existsSync(prepareBackupPath), false);
      assert.equal(existsSync(postBackupPath), false);
    });
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('installCommitHooks preserves and restores symlink hooks', { skip: process.platform === 'win32' }, async () => {
  const repoDir = initRepo();
  const hooksDir = join(repoDir, '.git', 'hooks');
  const sharedHooksDir = join(repoDir, 'shared-hooks');
  const targetPath = join(sharedHooksDir, 'prepare-commit-msg');
  const replacementTargetPath = join(sharedHooksDir, 'replacement-prepare-commit-msg');
  const hookPath = join(hooksDir, 'prepare-commit-msg');
  const backupPath = `${hookPath}.commit-echo.bak`;
  const original = '#!/bin/sh\necho shared hook\n';
  const replacement = '#!/bin/sh\necho replacement hook\n';
  mkdirSync(sharedHooksDir, { recursive: true });
  writeFileSync(targetPath, original, 'utf-8');
  writeFileSync(replacementTargetPath, replacement, 'utf-8');
  symlinkSync(targetPath, hookPath, 'file');

  try {
    await withCwdAsync(repoDir, async () => {
      await installCommitHooks(join(repoDir, 'dist', 'index.js'));

      assert.equal(readFileSync(targetPath, 'utf-8'), original);
      assert.equal(lstatSync(hookPath).isSymbolicLink(), false);
      assert.equal(lstatSync(backupPath).isSymbolicLink(), true);
      assert.equal(readlinkSync(backupPath), targetPath);

      rmSync(hookPath);
      symlinkSync(replacementTargetPath, hookPath, 'file');
      await assert.rejects(
        installCommitHooks(join(repoDir, 'dist', 'index.js')),
        /Refusing to reinstall over replaced hook/,
      );

      assert.equal(readFileSync(replacementTargetPath, 'utf-8'), replacement);
      assert.equal(lstatSync(backupPath).isSymbolicLink(), true);
      assert.equal(readlinkSync(backupPath), targetPath);

      rmSync(hookPath);
      await installCommitHooks(join(repoDir, 'dist', 'index.js'));

      const result = await uninstallCommitHooks();
      assert.equal(result.restored.length, 1);
      assert.equal(result.removed.length, 1);
      assert.equal(lstatSync(hookPath).isSymbolicLink(), true);
      assert.equal(readlinkSync(hookPath), targetPath);
      assert.equal(readFileSync(targetPath, 'utf-8'), original);
      assert.equal(readFileSync(replacementTargetPath, 'utf-8'), replacement);
      assert.equal(existsSync(backupPath), false);
    });
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test(
  'uninstallCommitHooks preserves an unreadable replacement and its backup',
  { skip: process.platform === 'win32' },
  async () => {
    const repoDir = initRepo();
    const hooksDir = join(repoDir, '.git', 'hooks');
    const originalPrepare = '#!/bin/sh\necho unreadable original\n';
    const originalPreparePath = join(hooksDir, 'prepare-commit-msg');
    const missingReplacementTarget = join(repoDir, 'missing-prepare-hook');
    const backupPath = `${originalPreparePath}.commit-echo.bak`;
    writeFileSync(originalPreparePath, originalPrepare, 'utf-8');
    chmodSync(originalPreparePath, 0o640);

    try {
      await withCwdAsync(repoDir, async () => {
        await installCommitHooks(join(repoDir, 'dist', 'index.js'));
        rmSync(originalPreparePath);
        symlinkSync(missingReplacementTarget, originalPreparePath, 'file');

        const result = await uninstallCommitHooks();
        assert.equal(result.restored.length, 0);
        assert.equal(result.removed.length, 1);
        assert.equal(result.skipped.length, 0);
        assert.equal(result.unreadable.length, 1);
        assert.equal(lstatSync(originalPreparePath).isSymbolicLink(), true);
        assert.equal(existsSync(backupPath), true);
      });
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  },
);

test('installCommitHooks rejects an unowned backup collision and rolls back the other hook', async () => {
  const repoDir = initRepo();
  const hooksDir = join(repoDir, '.git', 'hooks');
  const preparePath = join(hooksDir, 'prepare-commit-msg');
  const backupPath = `${preparePath}.commit-echo.bak`;
  const originalHook = '#!/bin/sh\necho existing hook\n';
  const existingBackup = '#!/bin/sh\necho unrelated backup\n';
  writeFileSync(preparePath, originalHook, 'utf-8');
  writeFileSync(backupPath, existingBackup, 'utf-8');

  try {
    await withCwdAsync(repoDir, async () => {
      await assert.rejects(
        () => installCommitHooks(join(repoDir, 'dist', 'index.js')),
        /Refusing to overwrite existing backup/,
      );
      assert.equal(readFileSync(preparePath, 'utf-8'), originalHook);
      assert.equal(readFileSync(backupPath, 'utf-8'), existingBackup);
      assert.equal(existsSync(join(hooksDir, 'post-commit')), false);
    });
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('installCommitHooks keeps the original backup when reinstalling over a replaced hook', async () => {
  const repoDir = initRepo();
  const hooksDir = join(repoDir, '.git', 'hooks');
  const preparePath = join(hooksDir, 'prepare-commit-msg');
  const backupPath = `${preparePath}.commit-echo.bak`;
  const originalHook = '#!/bin/sh\necho ORIGINAL_USER_HOOK\n';
  const replacementHook = '#!/bin/sh\necho MY_NEW_HOOK\n';
  writeFileSync(preparePath, originalHook, 'utf-8');

  try {
    await withCwdAsync(repoDir, async () => {
      await installCommitHooks(join(repoDir, 'dist', 'index.js'));
      writeFileSync(preparePath, replacementHook, 'utf-8');
      await assert.rejects(
        () => installCommitHooks(join(repoDir, 'dist', 'index.js')),
        /Refusing to reinstall over replaced hook/,
      );
      assert.equal(readFileSync(preparePath, 'utf-8'), replacementHook);
      assert.equal(readFileSync(backupPath, 'utf-8'), originalHook);
    });
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('uninstallCommitHooks preserves an empty user replacement after install', async () => {
  const repoDir = initRepo();
  const hooksDir = join(repoDir, '.git', 'hooks');
  const preparePath = join(hooksDir, 'prepare-commit-msg');
  const originalPrepare = '#!/bin/sh\necho original prepare\n';
  writeFileSync(preparePath, originalPrepare, 'utf-8');

  try {
    await withCwdAsync(repoDir, async () => {
      await installCommitHooks(join(repoDir, 'dist', 'index.js'));
      writeFileSync(preparePath, '', 'utf-8');

      const result = await uninstallCommitHooks();
      assert.equal(result.restored.length, 0);
      assert.equal(result.skipped.length, 1);
      assert.equal(readFileSync(preparePath, 'utf-8'), '');
      assert.equal(readFileSync(`${preparePath}.commit-echo.bak`, 'utf-8'), originalPrepare);
    });
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('uninstallCommitHooks keeps the original backup when the hook was replaced by the user', async () => {
  const repoDir = initRepo();
  const hooksDir = join(repoDir, '.git', 'hooks');
  const preparePath = join(hooksDir, 'prepare-commit-msg');
  const backupPath = `${preparePath}.commit-echo.bak`;
  const ownerPath = `${backupPath}.owner`;
  writeFileSync(preparePath, '#!/bin/sh\nUSER_ORIGINAL\n', 'utf-8');

  try {
    await withCwdAsync(repoDir, async () => {
      await installCommitHooks(join(repoDir, 'dist', 'index.js'));
      writeFileSync(preparePath, '#!/bin/sh\nMY_REPLACEMENT\n', 'utf-8');

      const result = await uninstallCommitHooks();
      assert.equal(result.skipped.length, 1);
      assert.match(readFileSync(preparePath, 'utf-8'), /MY_REPLACEMENT/);
      assert.equal(readFileSync(backupPath, 'utf-8'), '#!/bin/sh\nUSER_ORIGINAL\n');
      assert.equal(existsSync(ownerPath), true);
    });
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('uninstallCommitHooks restores an owned backup after a managed hook is removed', async () => {
  const repoDir = initRepo();
  const hooksDir = join(repoDir, '.git', 'hooks');
  const preparePath = join(hooksDir, 'prepare-commit-msg');
  const backupPath = join(hooksDir, 'prepare-commit-msg.commit-echo.bak');
  const originalPrepare = '#!/bin/sh\necho original prepare\n';
  writeFileSync(preparePath, originalPrepare, 'utf-8');

  try {
    await withCwdAsync(repoDir, async () => {
      await installCommitHooks(join(repoDir, 'dist', 'index.js'));
      rmSync(preparePath);

      const result = await uninstallCommitHooks();
      assert.equal(result.restored.length, 1);
      assert.equal(readFileSync(preparePath, 'utf-8'), originalPrepare);
      assert.equal(existsSync(backupPath), false);
    });
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('uninstallCommitHooks preserves a whitespace-only user replacement after install', async () => {
  const repoDir = initRepo();
  const hooksDir = join(repoDir, '.git', 'hooks');
  const postPath = join(hooksDir, 'post-commit');
  const backupPath = join(hooksDir, 'post-commit.commit-echo.bak');
  const whitespaceOnlyPost = ' \n\t ';
  const originalPost = '#!/bin/sh\necho original post\n';
  writeFileSync(postPath, originalPost, 'utf-8');

  try {
    await withCwdAsync(repoDir, async () => {
      await installCommitHooks(join(repoDir, 'dist', 'index.js'));
      writeFileSync(postPath, whitespaceOnlyPost, 'utf-8');

      const result = await uninstallCommitHooks();
      assert.equal(result.restored.length, 0);
      assert.equal(result.skipped.length, 1);
      assert.equal(readFileSync(postPath, 'utf-8'), whitespaceOnlyPost);
      assert.equal(readFileSync(backupPath, 'utf-8'), originalPost);
    });
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('uninstallCommitHooks isolates an unreadable backup from the other hook', async () => {
  const repoDir = initRepo();
  const hooksDir = join(repoDir, '.git', 'hooks');
  const preparePath = join(hooksDir, 'prepare-commit-msg');
  const backupPath = `${preparePath}.commit-echo.bak`;
  writeFileSync(preparePath, '#!/bin/sh\necho original\n', 'utf-8');

  try {
    await withCwdAsync(repoDir, async () => {
      await installCommitHooks(join(repoDir, 'dist', 'index.js'));
      rmSync(backupPath);
      mkdirSync(backupPath);

      const result = await uninstallCommitHooks();
      assert.equal(result.restored.length, 0);
      assert.equal(result.removed.length, 1);
      assert.equal(result.unreadable.length, 1);
      assert.match(readFileSync(preparePath, 'utf-8'), /commit-echo managed hook/);
      assert.equal(existsSync(backupPath), true);
      assert.equal(existsSync(join(hooksDir, 'post-commit')), false);
    });
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('init --uninstall-hook exits non-zero when a hook is unreadable', async () => {
  const repoDir = initRepo();
  const hooksDir = join(repoDir, '.git', 'hooks');
  const preparePath = join(hooksDir, 'prepare-commit-msg');
  const backupPath = `${preparePath}.commit-echo.bak`;
  const cliPath = join(process.cwd(), 'dist', 'index.js');
  writeFileSync(preparePath, '#!/bin/sh\necho original\n', 'utf-8');

  try {
    await withCwdAsync(repoDir, async () => {
      await installCommitHooks(cliPath);
      rmSync(backupPath);
      mkdirSync(backupPath);

      const result = spawnSync(process.execPath, [cliPath, 'init', '--uninstall-hook'], {
        cwd: repoDir,
        encoding: 'utf-8',
        env: { ...process.env, NO_COLOR: '1' },
      });

      assert.equal(result.status, 1, result.stderr);
      assert.match(`${result.stdout}\n${result.stderr}`, /Could not inspect 1 hook/);
    });
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('uninstallCommitHooks removes hooks created by commit-echo without deleting user hooks', async () => {
  const repoDir = initRepo();
  const hooksDir = join(repoDir, '.git', 'hooks');

  try {
    await withCwdAsync(repoDir, async () => {
      await installCommitHooks(join(repoDir, 'dist', 'index.js'));
      const userPrepare = '#!/bin/sh\necho user replacement\n';
      writeFileSync(join(hooksDir, 'prepare-commit-msg'), userPrepare, 'utf-8');

      const result = await uninstallCommitHooks();
      assert.equal(result.restored.length, 0);
      assert.equal(result.removed.length, 1);
      assert.equal(result.skipped.length, 1);
      assert.equal(readFileSync(join(hooksDir, 'prepare-commit-msg'), 'utf-8'), userPrepare);
      assert.equal(existsSync(join(hooksDir, 'post-commit')), false);
      assert.equal(existsSync(join(hooksDir, 'prepare-commit-msg.commit-echo.bak')), false);

      await installCommitHooks(join(repoDir, 'dist', 'index.js'));
      assert.equal(readFileSync(join(hooksDir, 'prepare-commit-msg.commit-echo.bak'), 'utf-8'), userPrepare);
    });
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('uninstallCommitHooks does not treat marker text in a user hook as ownership', async () => {
  const repoDir = initRepo();
  const hooksDir = join(repoDir, '.git', 'hooks');
  const preparePath = join(hooksDir, 'prepare-commit-msg');
  const userPrepare = '#!/bin/sh\necho user replacement\n# commit-echo managed hook prepare-commit-msg\n';

  try {
    await withCwdAsync(repoDir, async () => {
      await installCommitHooks(join(repoDir, 'dist', 'index.js'));
      writeFileSync(preparePath, userPrepare, 'utf-8');

      const result = await uninstallCommitHooks();
      assert.equal(result.restored.length, 0);
      assert.equal(result.removed.length, 1);
      assert.equal(result.skipped.length, 1);
      assert.equal(readFileSync(preparePath, 'utf-8'), userPrepare);
      assert.equal(existsSync(`${preparePath}.commit-echo.bak`), false);
    });
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('uninstallCommitHooks restores legacy relative backups from a different working directory', async () => {
  const repoDir = initRepo();
  const nestedDir = join(repoDir, 'nested', 'deep');
  mkdirSync(nestedDir, { recursive: true });
  const hooksDir = join(repoDir, '.git', 'hooks');
  const preparePath = join(hooksDir, 'prepare-commit-msg');
  const backupPath = `${preparePath}.commit-echo.bak`;
  const ownerPath = `${backupPath}.owner`;
  const originalPrepare = '#!/bin/sh\necho original prepare\n';
  writeFileSync(preparePath, originalPrepare, 'utf-8');

  try {
    await withCwdAsync(nestedDir, async () => {
      await installCommitHooks(join(repoDir, 'dist', 'index.js'));
      const legacyBackupPath = git(
        ['rev-parse', '--git-path', 'hooks/prepare-commit-msg.commit-echo.bak'],
        nestedDir,
      ).trim();
      const managedHook = readFileSync(preparePath, 'utf-8');
      const absoluteBackupPath = backupPath.replace(/\\/g, '/');
      const legacyPath = legacyBackupPath.replace(/\\/g, '/');

      assert.equal(isAbsolute(legacyBackupPath), false);
      assert.ok(managedHook.includes(absoluteBackupPath));
      writeFileSync(preparePath, managedHook.replaceAll(absoluteBackupPath, legacyPath), 'utf-8');
      rmSync(ownerPath);
    });

    await withCwdAsync(repoDir, async () => {
      const result = await uninstallCommitHooks();
      assert.equal(result.restored.length, 1);
      assert.equal(result.removed.length, 1);
      assert.equal(readFileSync(preparePath, 'utf-8'), originalPrepare);
      assert.equal(existsSync(backupPath), false);
    });
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('uninstallCommitHooks does not classify missing hooks as skipped user hooks', async () => {
  const repoDir = initRepo();

  try {
    await withCwdAsync(repoDir, async () => {
      const result = await uninstallCommitHooks();
      assert.equal(result.restored.length, 0);
      assert.equal(result.removed.length, 0);
      assert.equal(result.skipped.length, 0);
      assert.equal(result.missing.length, 2);
    });
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('runPrepareCommitMsgHook rewrites the message file with the first suggestion', async () => {
  const repoDir = mkdtempSync(join(tmpdir(), 'commit-echo-hook-run-'));
  const messageFile = join(repoDir, 'COMMIT_EDITMSG');
  writeFileSync(messageFile, '# comment line\n', 'utf-8');

  try {
    const deps = {
      checkGitRepo: () => {},
      loadConfig: async () => ({
        provider: 'mock',
        model: 'mock-model',
        historySize: 3,
        maxDiffSize: 4000,
      }),
      getStagedDiff: () => ({ diff: 'diff --git a/file b/file\n+hello', hasChanges: true, staged: true }),
      buildProfile: async () => MOCK_PROFILE,
      generateSuggestions: async () => ({
        suggestions: [{ index: 1, message: 'feat: prefill hook', body: 'Hook body' }],
        profile: MOCK_PROFILE,
        model: 'mock-model',
      }),
      readMessageFile: async (filePath) => readFileSync(filePath, 'utf-8'),
      writeMessageFile: async (filePath, content) => writeFileSync(filePath, content, 'utf-8'),
      writePendingEntryFile: async () => {},
      warn: () => {},
    };

    await runPrepareCommitMsgHook({ messageFile, source: 'template' }, deps);

    const result = readFileSync(messageFile, 'utf-8');
    assert.ok(result.startsWith('feat: prefill hook\n\nHook body'));
    assert.ok(result.includes('# comment line'));
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('runPrepareCommitMsgHook leaves merge and commit sources unchanged', async () => {
  const repoDir = mkdtempSync(join(tmpdir(), 'commit-echo-hook-skip-'));
  const messageFile = join(repoDir, 'COMMIT_EDITMSG');
  writeFileSync(messageFile, 'original\n', 'utf-8');

  try {
    let called = false;
    const deps = {
      checkGitRepo: () => {},
      loadConfig: async () => ({
        provider: 'mock',
        model: 'mock-model',
        historySize: 3,
        maxDiffSize: 4000,
      }),
      getStagedDiff: () => ({ diff: 'diff --git a/file b/file\n+hello', hasChanges: true, staged: true }),
      buildProfile: async () => MOCK_PROFILE,
      generateSuggestions: async () => {
        called = true;
        return {
          suggestions: [{ index: 1, message: 'feat: should not be used' }],
          profile: MOCK_PROFILE,
          model: 'mock-model',
        };
      },
      readMessageFile: async (filePath) => readFileSync(filePath, 'utf-8'),
      writeMessageFile: async (filePath, content) => writeFileSync(filePath, content, 'utf-8'),
      writePendingEntryFile: async () => {},
      warn: () => {},
    };

    await runPrepareCommitMsgHook({ messageFile, source: 'merge' }, deps);
    assert.equal(called, false);
    assert.equal(readFileSync(messageFile, 'utf-8'), 'original\n');

    await runPrepareCommitMsgHook({ messageFile, source: 'commit' }, deps);
    assert.equal(called, false);
    assert.equal(readFileSync(messageFile, 'utf-8'), 'original\n');
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('runPrepareCommitMsgHook clears stale pending state for skipped sources', async () => {
  const repoDir = mkdtempSync(join(tmpdir(), 'commit-echo-hook-stale-'));
  const messageFile = join(repoDir, 'COMMIT_EDITMSG');
  writeFileSync(messageFile, '', 'utf-8');

  try {
    let pendingEntry = '';
    const deps = {
      checkGitRepo: () => {},
      loadConfig: async () => ({
        provider: 'mock',
        model: 'mock-model',
        historySize: 3,
        maxDiffSize: 4000,
      }),
      getStagedDiff: () => ({ diff: 'diff --git a/file b/file\n+hello', hasChanges: true, staged: true }),
      buildProfile: async () => MOCK_PROFILE,
      generateSuggestions: async () => ({
        suggestions: [{ index: 1, message: 'feat: stale pending', body: 'Hook body' }],
        profile: MOCK_PROFILE,
        model: 'mock-model',
      }),
      readMessageFile: async (filePath) => readFileSync(filePath, 'utf-8'),
      writeMessageFile: async (filePath, content) => writeFileSync(filePath, content, 'utf-8'),
      writePendingEntryFile: async (content) => {
        pendingEntry = content;
      },
      removePendingEntryFile: async () => {
        pendingEntry = '';
      },
      warn: () => {},
    };

    await runPrepareCommitMsgHook({ messageFile, source: 'template' }, deps);
    assert.notEqual(pendingEntry, '');

    await runPrepareCommitMsgHook({ messageFile, source: 'message' }, deps);
    assert.equal(pendingEntry, '');

    let historyEntry = '';
    await runPostCommitHook({
      checkGitRepo: () => {},
      readHeadHash: () => 'abc123',
      readCommitMessage: () => 'fix: manual message',
      readCommitDiff: () => '',
      readPendingEntryFile: async () => pendingEntry,
      appendHistoryEntry: async (entry) => {
        historyEntry = entry;
      },
      removePendingEntryFile: async () => {
        pendingEntry = '';
      },
      warn: () => {},
    });

    assert.equal(historyEntry, '');
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('runPrepareCommitMsgHook stores a pending history entry for post-commit', async () => {
  const repoDir = mkdtempSync(join(tmpdir(), 'commit-echo-hook-pending-'));
  const messageFile = join(repoDir, 'COMMIT_EDITMSG');
  writeFileSync(messageFile, '', 'utf-8');

  try {
    let pendingEntry = '';
    const deps = {
      checkGitRepo: () => {},
      loadConfig: async () => ({
        provider: 'mock',
        model: 'mock-model',
        historySize: 3,
        maxDiffSize: 4000,
      }),
      getStagedDiff: () => ({ diff: 'diff --git a/file b/file\n+hello', hasChanges: true, staged: true }),
      buildProfile: async () => MOCK_PROFILE,
      generateSuggestions: async () => ({
        suggestions: [{ index: 1, message: 'feat: prefill hook', body: 'Hook body' }],
        profile: MOCK_PROFILE,
        model: 'mock-model',
      }),
      readMessageFile: async (filePath) => readFileSync(filePath, 'utf-8'),
      writeMessageFile: async (filePath, content) => writeFileSync(filePath, content, 'utf-8'),
      writePendingEntryFile: async (content) => {
        pendingEntry = content;
      },
      warn: () => {},
    };

    await runPrepareCommitMsgHook({ messageFile, source: 'template' }, deps);

    assert.match(pendingEntry, /"diff":"diff --git a\/file b\/file\\n\+hello"/);
    assert.match(pendingEntry, /"model":"mock-model"/);
    assert.match(pendingEntry, /"provider":"mock"/);
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('getStagedDiffForPrepareHook reads the temporary index used by partial commits', async () => {
  const repoDir = initRepo();

  try {
    writeFileSync(join(repoDir, 'a.txt'), 'alpha\n', 'utf-8');
    writeFileSync(join(repoDir, 'b.txt'), 'bravo\n', 'utf-8');
    git(['add', 'a.txt', 'b.txt'], repoDir);

    const tempIndex = join(repoDir, '.git', 'partial-index');
    copyFileSync(join(repoDir, '.git', 'index'), tempIndex);
    execFileSync('git', ['rm', '--cached', '-q', 'b.txt'], {
      cwd: repoDir,
      env: { ...process.env, GIT_INDEX_FILE: tempIndex },
      stdio: 'pipe',
    });

    const previousIndex = process.env.GIT_INDEX_FILE;
    try {
      await withCwdAsync(repoDir, async () => {
        process.env.GIT_INDEX_FILE = tempIndex;
        const { diff } = await getStagedDiffForPrepareHook();
        assert.match(diff, /a\.txt/);
        assert.doesNotMatch(diff, /b\.txt/);
      });
    } finally {
      if (previousIndex === undefined) {
        delete process.env.GIT_INDEX_FILE;
      } else {
        process.env.GIT_INDEX_FILE = previousIndex;
      }
    }
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('runPrepareCommitMsgHook clears stale pending state when suggestion generation fails', async () => {
  const repoDir = mkdtempSync(join(tmpdir(), 'commit-echo-hook-error-'));
  const messageFile = join(repoDir, 'COMMIT_EDITMSG');
  writeFileSync(messageFile, '', 'utf-8');

  try {
    let pendingEntry = 'stale';
    const deps = {
      checkGitRepo: () => {},
      loadConfig: async () => ({
        provider: 'mock',
        model: 'mock-model',
        historySize: 3,
        maxDiffSize: 4000,
      }),
      getStagedDiff: () => ({ diff: 'diff --git a/file b/file\n+hello', hasChanges: true, staged: true }),
      buildProfile: async () => MOCK_PROFILE,
      generateSuggestions: async () => {
        throw new Error('provider unavailable');
      },
      readMessageFile: async (filePath) => readFileSync(filePath, 'utf-8'),
      writeMessageFile: async (filePath, content) => writeFileSync(filePath, content, 'utf-8'),
      writePendingEntryFile: async (content) => {
        pendingEntry = content;
      },
      removePendingEntryFile: async () => {
        pendingEntry = '';
      },
      warn: () => {},
    };

    await runPrepareCommitMsgHook({ messageFile, source: 'template' }, deps);

    assert.equal(pendingEntry, '');
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('runPostCommitHook appends the committed message to history and clears the pending entry', async () => {
  let removed = false;
  const entries = [];

  await runPostCommitHook({
    checkGitRepo: () => {},
    readHeadHash: () => 'abc123',
    readCommitMessage: () => 'feat: persist hook-driven commits',
    readCommitDiff: () => 'diff --git a/file b/file\n+hello',
    readPendingEntryFile: async () =>
      JSON.stringify({
        timestamp: '2026-06-01T00:00:00.000Z',
        diff: 'diff --git a/file b/file\n+hello',
        model: 'mock-model',
        provider: 'mock',
      }),
    appendHistoryEntry: async (entry) => {
      entries.push(entry);
    },
    removePendingEntryFile: async () => {
      removed = true;
    },
    warn: () => {},
  });

  assert.equal(entries.length, 1);
  assert.equal(entries[0].message, 'feat: persist hook-driven commits');
  assert.equal(entries[0].model, 'mock-model');
  assert.equal(entries[0].provider, 'mock');
  assert.equal(entries[0].diff, 'diff --git a/file b/file\n+hello');
  assert.equal(removed, true);
});

test('runPostCommitHook records the committed diff when it differs from the analyzed diff', async () => {
  const entries = [];
  const warnings = [];

  await runPostCommitHook({
    checkGitRepo: () => {},
    readHeadHash: () => 'abc123',
    readCommitMessage: () => 'feat: formatted by pre-commit',
    readCommitDiff: () => 'diff --git a/file b/file\n+formatted',
    readPendingEntryFile: async () =>
      JSON.stringify({
        timestamp: '2026-06-01T00:00:00.000Z',
        diff: 'diff --git a/file b/file\n+unformatted',
        model: 'mock-model',
        provider: 'mock',
      }),
    appendHistoryEntry: async (entry) => {
      entries.push(entry);
    },
    removePendingEntryFile: async () => {},
    warn: (message) => warnings.push(message),
  });

  assert.equal(entries.length, 1);
  assert.equal(entries[0].diff, 'diff --git a/file b/file\n+formatted');
  assert.equal(warnings.length, 1);
});

test('runPostCommitHook reads the message and diff for the same resolved HEAD', async () => {
  const hashes = [];

  await runPostCommitHook({
    checkGitRepo: () => {},
    readHeadHash: () => 'def456',
    readCommitMessage: (hash) => {
      hashes.push(['message', hash]);
      return 'feat: pinned';
    },
    readCommitDiff: (hash) => {
      hashes.push(['diff', hash]);
      return 'diff --git a/file b/file\n+hello';
    },
    readPendingEntryFile: async () =>
      JSON.stringify({
        timestamp: '2026-06-01T00:00:00.000Z',
        diff: 'diff --git a/file b/file\n+hello',
        model: 'mock-model',
        provider: 'mock',
      }),
    appendHistoryEntry: async () => {},
    removePendingEntryFile: async () => {},
    warn: () => {},
  });

  assert.deepEqual(hashes, [
    ['message', 'def456'],
    ['diff', 'def456'],
  ]);
});

test('runPostCommitHook clears malformed pending entries', async () => {
  let removed = false;
  let appended = false;

  await runPostCommitHook({
    checkGitRepo: () => {},
    readHeadHash: () => 'abc123',
    readCommitMessage: () => 'feat: should not append',
    readCommitDiff: () => '',
    readPendingEntryFile: async () => '{not-json',
    appendHistoryEntry: async () => {
      appended = true;
    },
    removePendingEntryFile: async () => {
      removed = true;
    },
    warn: () => {},
  });

  assert.equal(appended, false);
  assert.equal(removed, true);
});

test('runPostCommitHook clears pending entry when history append fails', async () => {
  let removed = false;

  await runPostCommitHook({
    checkGitRepo: () => {},
    readHeadHash: () => 'abc123',
    readCommitMessage: () => 'feat: should still clear pending on error',
    readCommitDiff: () => 'diff --git a/file b/file\n+hello',
    readPendingEntryFile: async () =>
      JSON.stringify({
        timestamp: '2026-06-01T00:00:00.000Z',
        diff: 'diff --git a/file b/file\n+hello',
        model: 'mock-model',
        provider: 'mock',
      }),
    appendHistoryEntry: async () => {
      throw new Error('disk full');
    },
    removePendingEntryFile: async () => {
      removed = true;
    },
    warn: () => {},
  });

  assert.equal(removed, true);
});

test('runPostCommitHook clears pending entry when repository validation fails', async () => {
  let removed = false;
  let warning = '';

  await runPostCommitHook({
    checkGitRepo: () => {
      throw new Error('not a git repository');
    },
    readHeadHash: () => 'abc123',
    readCommitMessage: () => 'feat: should not read a commit message',
    readPendingEntryFile: async () => 'stale',
    appendHistoryEntry: async () => {
      throw new Error('history should not be written');
    },
    removePendingEntryFile: async () => {
      removed = true;
    },
    warn: (message) => {
      warning = message;
    },
  });

  assert.equal(removed, true);
  assert.equal(warning, 'commit-echo hook: not a git repository');
});

test('runPostCommitHook clears pending entry when reading the latest commit fails', async () => {
  let removed = false;
  let appended = false;
  let warning = '';

  await runPostCommitHook({
    checkGitRepo: () => {},
    readHeadHash: () => 'abc123',
    readCommitMessage: () => {
      throw new Error('git log failed');
    },
    readPendingEntryFile: async () =>
      JSON.stringify({
        timestamp: '2026-06-01T00:00:00.000Z',
        diff: 'diff --git a/file b/file\\n+hello',
        model: 'mock-model',
        provider: 'mock',
      }),
    appendHistoryEntry: async () => {
      appended = true;
    },
    removePendingEntryFile: async () => {
      removed = true;
    },
    warn: (message) => {
      warning = message;
    },
  });

  assert.equal(appended, false);
  assert.equal(removed, true);
  assert.equal(warning, 'commit-echo hook: git log failed');
});

test('runPrepareCommitMsgHook times out LLM work without changing the message', async () => {
  const repoDir = mkdtempSync(join(tmpdir(), 'commit-echo-hook-timeout-'));
  const messageFile = join(repoDir, 'COMMIT_EDITMSG');
  const originalMessage = 'original commit title\n';
  writeFileSync(messageFile, originalMessage, 'utf-8');

  try {
    let aborted = false;
    let pendingCleared = 0;
    let warning = '';

    const deps = {
      checkGitRepo: () => {},
      loadConfig: async () => ({
        provider: 'mock',
        model: 'mock-model',
        historySize: 3,
        maxDiffSize: 4000,
      }),
      getStagedDiff: () => ({ diff: 'diff --git a/file b/file\n+hello', hasChanges: true, staged: true }),
      buildProfile: async () => MOCK_PROFILE,
      generateSuggestions: async (_config, _diff, { signal }) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener(
            'abort',
            () => {
              aborted = true;
              reject(signal.reason);
            },
            { once: true },
          );
        }),
      readMessageFile: async (filePath) => readFileSync(filePath, 'utf-8'),
      writeMessageFile: async (filePath, content) => writeFileSync(filePath, content, 'utf-8'),
      writePendingEntryFile: async () => {
        throw new Error('pending entry should not be written after timeout');
      },
      removePendingEntryFile: async () => {
        pendingCleared += 1;
      },
      warn: (message) => {
        warning = message;
      },
      timeoutMs: 20,
    };

    await runPrepareCommitMsgHook({ messageFile, source: 'template' }, deps);

    assert.equal(aborted, true);
    assert.equal(readFileSync(messageFile, 'utf-8'), originalMessage);
    assert.equal(pendingCleared, 1);
    assert.equal(warning, 'commit-echo hook: timed out after 20ms; leaving commit message unchanged.');
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('runPrepareCommitMsgHook uses a default budget covering headers and body reads', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const repoDir = mkdtempSync(join(tmpdir(), 'commit-echo-hook-slow-llm-'));
  const messageFile = join(repoDir, 'COMMIT_EDITMSG');
  writeFileSync(messageFile, '', 'utf-8');

  try {
    let warning = '';
    let pendingWritten = false;
    let llmStarted;
    const llmStartedPromise = new Promise((resolve) => {
      llmStarted = resolve;
    });
    let answerLlm;

    const run = runPrepareCommitMsgHook(
      { messageFile, source: 'template' },
      {
        checkGitRepo: () => {},
        loadConfig: async () => ({
          provider: 'mock',
          model: 'mock-model',
          historySize: 3,
          maxDiffSize: 4000,
        }),
        getStagedDiff: () => ({ diff: 'diff --git a/file b/file\n+hello', hasChanges: true, staged: true }),
        buildProfile: async () => MOCK_PROFILE,
        generateSuggestions: () =>
          new Promise((resolve) => {
            answerLlm = () => resolve({ suggestions: [{ message: 'feat: slow but fine' }] });
            llmStarted();
          }),
        readMessageFile: async (filePath) => readFileSync(filePath, 'utf-8'),
        writeMessageFile: async (filePath, content) => writeFileSync(filePath, content, 'utf-8'),
        writePendingEntryFile: async () => {
          pendingWritten = true;
        },
        removePendingEntryFile: async () => {},
        warn: (message) => {
          warning = message;
        },
      },
    );

    await llmStartedPromise;
    // Headers can take up to one provider timeout and the body read another, so answer after 40s.
    t.mock.timers.tick(40_000);
    answerLlm();
    await run;

    assert.equal(warning, '');
    assert.equal(pendingWritten, true);
    assert.match(readFileSync(messageFile, 'utf-8'), /feat: slow but fine/);
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('runPrepareCommitMsgHook applies its deadline to config loading', async () => {
  let warning = '';
  let configLoaded = false;
  let resolveConfig;

  const configPromise = new Promise((resolve) => {
    resolveConfig = resolve;
  });

  const hookPromise = runPrepareCommitMsgHook(
    { messageFile: '/tmp/commit-echo-timeout-test', source: 'template' },
    {
      checkGitRepo: () => {},
      loadConfig: async () => {
        const config = await configPromise;
        configLoaded = true;
        return config;
      },
      getStagedDiff: () => {
        throw new Error('staged diff should not run after the config deadline expires');
      },
      buildProfile: async () => MOCK_PROFILE,
      generateSuggestions: async () => ({ suggestions: [] }),
      readMessageFile: async () => '',
      writeMessageFile: async () => {},
      writePendingEntryFile: async () => {},
      removePendingEntryFile: async () => {},
      warn: (message) => {
        warning = message;
      },
      timeoutMs: 20,
    },
  );

  await hookPromise;
  assert.equal(configLoaded, false);
  assert.equal(warning, 'commit-echo hook: timed out after 20ms; leaving commit message unchanged.');

  resolveConfig({
    provider: 'mock',
    model: 'mock-model',
    historySize: 3,
    maxDiffSize: 4000,
  });
  await configPromise;
  assert.equal(configLoaded, true);
});

test('runPrepareCommitMsgHook reports the underlying error when config loading fails', async () => {
  let warning = '';
  let pendingRemoved = false;

  await runPrepareCommitMsgHook(
    { messageFile: '/tmp/commit-echo-config-error-test', source: 'template' },
    {
      checkGitRepo: () => {},
      loadConfig: async () => {
        throw new Error('baseUrl must use https');
      },
      getStagedDiff: () => {
        throw new Error('staged diff should not run after config load fails');
      },
      buildProfile: async () => MOCK_PROFILE,
      generateSuggestions: async () => ({ suggestions: [] }),
      readMessageFile: async () => '',
      writeMessageFile: async () => {},
      writePendingEntryFile: async () => {},
      removePendingEntryFile: async () => {
        pendingRemoved = true;
      },
      warn: (message) => {
        warning = message;
      },
    },
  );

  assert.equal(warning, 'commit-echo hook: could not load configuration: baseUrl must use https; skipping.');
  assert.equal(pendingRemoved, true);
});

function waitForWriteStart(writeStarted) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('message write never started')), 2000);
  });
  return Promise.race([writeStarted, timeout]).finally(() => clearTimeout(timer));
}

test('runPrepareCommitMsgHook reports when rolling back a late message write fails', async () => {
  const repoDir = mkdtempSync(join(tmpdir(), 'commit-echo-hook-restore-fail-'));
  const messageFile = join(repoDir, 'COMMIT_EDITMSG');
  const originalMessage = 'original commit title\n';
  writeFileSync(messageFile, originalMessage, 'utf-8');

  try {
    let warning = '';
    let releaseWrite;
    let signalWriteStarted;
    const writeStarted = new Promise((resolve) => {
      signalWriteStarted = resolve;
    });

    const hookPromise = runPrepareCommitMsgHook(
      { messageFile, source: 'template' },
      {
        checkGitRepo: () => {},
        loadConfig: async () => ({
          provider: 'mock',
          model: 'mock-model',
          historySize: 3,
          maxDiffSize: 4000,
        }),
        getStagedDiff: () => ({
          diff: 'diff --git a/file b/file\n+hello',
          hasChanges: true,
          staged: true,
        }),
        buildProfile: async () => MOCK_PROFILE,
        generateSuggestions: async () => ({
          suggestions: [{ index: 1, message: 'feat: generated message' }],
        }),
        readMessageFile: async (filePath) => readFileSync(filePath, 'utf-8'),
        writeMessageFile: async (filePath, nextContent) => {
          if (nextContent === originalMessage) {
            throw new Error('restore disk failure');
          }
          await new Promise((resolve) => {
            releaseWrite = resolve;
            signalWriteStarted();
          });
          writeFileSync(filePath, nextContent, 'utf-8');
        },
        writePendingEntryFile: async () => {},
        removePendingEntryFile: async () => {},
        warn: (message) => {
          warning = message;
        },
        timeoutMs: 20,
      },
    );

    await waitForWriteStart(writeStarted);
    await new Promise((resolve) => setTimeout(resolve, 30));
    releaseWrite();
    await hookPromise;

    assert.equal(
      warning,
      'commit-echo hook: timed out after 20ms; restoring the original message also failed (restore disk failure); the file may still contain the suggestion.',
    );
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('runPrepareCommitMsgHook waits for and rolls back a late message write', async () => {
  const repoDir = mkdtempSync(join(tmpdir(), 'commit-echo-hook-write-timeout-'));
  const messageFile = join(repoDir, 'COMMIT_EDITMSG');
  const originalMessage = 'original commit title\n';
  writeFileSync(messageFile, originalMessage, 'utf-8');

  try {
    let releaseWrite;
    let signalWriteStarted;
    const writeStarted = new Promise((resolve) => {
      signalWriteStarted = resolve;
    });
    let pendingCleared = 0;
    let warning = '';

    const hookPromise = runPrepareCommitMsgHook(
      { messageFile, source: 'template' },
      {
        checkGitRepo: () => {},
        loadConfig: async () => ({
          provider: 'mock',
          model: 'mock-model',
          historySize: 3,
          maxDiffSize: 4000,
        }),
        getStagedDiff: () => ({
          diff: 'diff --git a/file b/file\n+hello',
          hasChanges: true,
          staged: true,
        }),
        buildProfile: async () => MOCK_PROFILE,
        generateSuggestions: async () => ({
          suggestions: [{ index: 1, message: 'feat: generated message' }],
        }),
        readMessageFile: async (filePath) => readFileSync(filePath, 'utf-8'),
        writeMessageFile: async (filePath, nextContent) => {
          if (nextContent !== originalMessage) {
            await new Promise((resolve) => {
              releaseWrite = resolve;
              signalWriteStarted();
            });
          }
          writeFileSync(filePath, nextContent, 'utf-8');
        },
        writePendingEntryFile: async () => {
          throw new Error('pending entry should not be written after the late message write');
        },
        removePendingEntryFile: async () => {
          pendingCleared += 1;
        },
        warn: (message) => {
          warning = message;
        },
        timeoutMs: 20,
      },
    );

    await waitForWriteStart(writeStarted);
    await new Promise((resolve) => setTimeout(resolve, 30));
    releaseWrite();
    await hookPromise;

    assert.equal(readFileSync(messageFile, 'utf-8'), originalMessage);
    assert.equal(pendingCleared, 1);
    assert.equal(warning, 'commit-echo hook: timed out after 20ms; leaving commit message unchanged.');
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});
