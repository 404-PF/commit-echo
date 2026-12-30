import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { configDirFor } from '../helpers/config-dir.mjs';

function onceExit(child) {
  return new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('exit', (code, signal) => resolve({ code, signal }));
  });
}

async function setupFixture(t, prefix) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const home = join(root, 'home');
  const repo = join(root, 'repo');
  const configDir = configDirFor(home);

  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  await mkdir(configDir, { recursive: true });
  await mkdir(repo, { recursive: true });
  execFileSync('git', ['init'], { cwd: repo });
  execFileSync('git', ['config', 'user.name', 'E2E Tester'], { cwd: repo });
  execFileSync('git', ['config', 'user.email', 'e2e@example.com'], { cwd: repo });
  await writeFile(join(repo, 'README.md'), '# fixture\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: repo });
  execFileSync('git', ['commit', '-m', 'feat: initial fixture'], { cwd: repo });
  await writeFile(join(repo, 'README.md'), '# fixture\n\nunstaged update\n', 'utf8');

  await writeFile(
    join(configDir, 'config.json'),
    JSON.stringify(
      {
        provider: 'openai',
        model: 'gpt-4.1',
        historySize: 5,
        maxDiffSize: 4000,
      },
      null,
      2,
    ),
    'utf8',
  );

  const env = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    APPDATA: join(home, 'AppData', 'Roaming'),
    FORCE_COLOR: '0',
    OPENAI_API_KEY: '',
  };

  return { repo, env };
}

async function runSuggest(args, fixture, input = '', { waitForPrompt } = {}) {
  const child = spawn(process.execPath, [join(process.cwd(), 'dist/index.js'), 'suggest', ...args], {
    cwd: fixture.repo,
    env: fixture.env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => {
    stdout += chunk.toString();
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
  });

  const answer = () => {
    if (input) {
      child.stdin.write(input);
    }
    child.stdin.end();
  };
  if (waitForPrompt) {
    // Keys sent before the prompt attaches its listeners can be lost (seen on Windows), and Enter then
    // submits the default ("No"). Send the keys, resend until the prompt re-renders (proof they were
    // processed), then submit with Enter. Closing stdin early makes the prompt read EOF and cancel.
    const keys = input.replace(/\n$/, '');
    const renderCount = () => (stdout.match(new RegExp(waitForPrompt.source, 'g')) || []).length;
    let stage = 0;
    let baseline = 0;
    let lastSent = 0;
    const interval = setInterval(() => {
      const now = Date.now();
      if (stage === 0 && renderCount() > 0) {
        stage = 1;
        baseline = renderCount();
        lastSent = now;
        if (keys) child.stdin.write(keys);
      } else if (stage === 1) {
        if (renderCount() > baseline) {
          stage = 2;
          child.stdin.write('\n');
        } else if (keys && now - lastSent > 200) {
          lastSent = now;
          child.stdin.write(keys);
        }
      } else if (stage === 2 && /Dry run: no LLM|Cancelled\./.test(stdout)) {
        clearInterval(interval);
        child.stdin.end();
      }
    }, 10);
    child.on('exit', () => clearInterval(interval));
  } else {
    answer();
  }

  const result = await onceExit(child);
  return { ...result, stdout, stderr };
}

test('suggest does not use unstaged changes without confirmation', async (t) => {
  const fixture = await setupFixture(t, 'commit-echo-unstaged-confirm-');
  const result = await runSuggest(['--dry-run'], fixture, 'n');

  assert.equal(result.code, 0);
  assert.match(result.stdout, /Cancelled\. Stage changes with `git add` and try again\./);
  assert.doesNotMatch(result.stdout, /Dry run: no LLM API call will be made\./);
  assert.doesNotMatch(result.stdout, /Failed to read git diff/);
  // Ignore Git CRLF warnings on Windows
  assert.equal(result.stderr.replace(/warning:.*CRLF.*\n/g, ''), '');
});

test('suggest --commit does not offer unstaged changes it cannot commit', async (t) => {
  const fixture = await setupFixture(t, 'commit-echo-unstaged-commit-');
  const result = await runSuggest(['--commit'], fixture, 'y\n');

  assert.equal(result.code, 0);
  assert.match(result.stdout, /No staged changes found\. Stage changes with `git add` and try again\./);
  assert.doesNotMatch(result.stdout, /Use unstaged changes for suggestions/);
  assert.doesNotMatch(result.stdout, /Failed to read git diff/);
  // Ignore Git CRLF warnings on Windows
  assert.equal(result.stderr.replace(/warning:.*CRLF.*\n/g, ''), '');
});

test(
  'suggest --commit --dry-run previews unstaged changes after confirmation',
  // The confirm prompt does not render over piped stdin on Windows; the failure is swallowed and reported as cancel.
  { skip: process.platform === 'win32' },
  async (t) => {
    const fixture = await setupFixture(t, 'commit-echo-unstaged-commit-dry-preview-');
    const result = await runSuggest(['--commit', '--dry-run'], fixture, 'y\n', {
      waitForPrompt: /Use unstaged changes for suggestions\?/,
    });

    assert.equal(result.code, 0);
    assert.match(result.stdout, /Dry run: no LLM API call will be made\./);
    assert.match(result.stdout, /unstaged update/);
    assert.doesNotMatch(result.stdout, /No staged changes found\. Stage changes/);
    assert.equal(result.stderr.replace(/warning:.*CRLF.*\n/g, ''), '');
  },
);

test('suggest --commit --yes --dry-run refuses unstaged changes it cannot commit', async (t) => {
  const fixture = await setupFixture(t, 'commit-echo-unstaged-commit-yes-dry-');
  const result = await runSuggest(['--commit', '--yes', '--dry-run'], fixture);

  assert.equal(result.code, 0);
  assert.match(result.stdout, /No staged changes found\. Stage changes with `git add` and try again\./);
  assert.doesNotMatch(result.stdout, /Dry run: no LLM API call will be made\./);
  assert.doesNotMatch(result.stdout, /unstaged update/);
  // Ignore Git CRLF warnings on Windows
  assert.equal(result.stderr.replace(/warning:.*CRLF.*\n/g, ''), '');
});

test('suggest --yes allows unstaged changes for noninteractive dry runs', async (t) => {
  const fixture = await setupFixture(t, 'commit-echo-unstaged-yes-');
  const result = await runSuggest(['--yes', '--dry-run'], fixture);

  assert.equal(result.code, 0);
  assert.match(result.stdout, /Dry run: no LLM API call will be made\./);
  assert.match(result.stdout, /unstaged update/);
  assert.doesNotMatch(result.stdout, /No staged changes found\. Use unstaged changes/);
  // Ignore Git CRLF warnings on Windows
  assert.equal(result.stderr.replace(/warning:.*CRLF.*\n/g, ''), '');
});

test('suggest --auto allows unstaged changes for noninteractive dry runs', async (t) => {
  const fixture = await setupFixture(t, 'commit-echo-unstaged-auto-');
  const result = await runSuggest(['--auto', '--dry-run'], fixture);

  assert.equal(result.code, 0);
  assert.match(result.stdout, /Dry run: no LLM API call will be made\./);
  assert.match(result.stdout, /unstaged update/);
  assert.doesNotMatch(result.stdout, /No staged changes found\. Use unstaged changes/);
  // Ignore Git CRLF warnings on Windows
  assert.equal(result.stderr.replace(/warning:.*CRLF.*\n/g, ''), '');
});

test('suggest --yes refuses unstaged changes before any LLM call', async (t) => {
  const fixture = await setupFixture(t, 'commit-echo-unstaged-yes-llm-');
  await writeFile(join(fixture.repo, 'secrets.env'), 'API_TOKEN=supersecret123\n', 'utf8');

  let requestCount = 0;
  const server = createServer((req, res) => {
    requestCount += 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ model: 'fixture-model', choices: [{ message: { content: 'feat: stub' } }] }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();

  await writeFile(
    join(configDirFor(fixture.env.HOME), 'config.json'),
    JSON.stringify({
      provider: '__custom__',
      model: 'fixture-model',
      baseUrl: `http://127.0.0.1:${port}`,
      apiKey: 'test-key',
      historySize: 5,
    }),
    'utf8',
  );

  const result = await runSuggest(['--yes'], fixture);

  assert.equal(result.code, 1);
  assert.match(result.stdout, /Auto mode requires staged changes/);
  assert.equal(requestCount, 0);
  assert.doesNotMatch(result.stdout, /API key/i);
  assert.doesNotMatch(result.stdout, /No staged changes found\. Use unstaged changes/);
  // Ignore Git CRLF warnings on Windows
  assert.equal(result.stderr.replace(/warning:.*CRLF.*\n/g, ''), '');
});
