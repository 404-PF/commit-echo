import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const repoPkg = JSON.parse(readFileSync('package.json', 'utf-8'));
const DEFAULT_DESCRIPTION = 'LLM-powered Git commit message assistant';

function makeApp(packageJson) {
  const root = mkdtempSync(join(tmpdir(), 'commit-echo-version-'));
  cpSync('dist', join(root, 'dist'), { recursive: true });
  symlinkSync(
    join(process.cwd(), 'node_modules'),
    join(root, 'node_modules'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  if (packageJson !== undefined) {
    writeFileSync(join(root, 'package.json'), packageJson);
  }
  return { root, entry: join(root, 'dist', 'index.js'), cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

async function run(entry, args) {
  try {
    const { stdout } = await execFileAsync(process.execPath, [entry, ...args], {
      env: { ...process.env, NO_COLOR: '1' },
    });
    return { code: 0, stdout, stderr: '' };
  } catch (err) {
    return { code: err.code, stdout: err.stdout, stderr: err.stderr };
  }
}

test('--version prints the version from readable package metadata', async () => {
  const { stdout } = await execFileAsync(process.execPath, ['dist/index.js', '--version']);

  assert.equal(stdout.trim(), repoPkg.version);
});

test('versionless metadata omits --version and keeps its description', async () => {
  const app = makeApp(JSON.stringify({ type: 'module', description: 'Custom description' }));
  try {
    const version = await run(app.entry, ['--version']);
    assert.notEqual(version.code, 0);

    const help = await run(app.entry, ['--help']);
    assert.match(help.stdout, /Custom description/);

    const completion = await run(app.entry, ['completion', 'bash']);
    assert.doesNotMatch(completion.stdout, /--version/);
  } finally {
    app.cleanup();
  }
});

test('unreadable metadata leaves the description empty and omits --version', async () => {
  const app = makeApp(undefined);
  try {
    const version = await run(app.entry, ['--version']);
    assert.notEqual(version.code, 0);

    const help = await run(app.entry, ['--help']);
    assert.equal(help.code, 0);
    assert.doesNotMatch(help.stdout, new RegExp(DEFAULT_DESCRIPTION));
  } finally {
    app.cleanup();
  }
});
