import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { platform, tmpdir } from 'node:os';
import { join } from 'node:path';

function configDirFor(home) {
  return platform() === 'darwin'
    ? join(home, 'Library', 'Application Support', 'commit-echo')
    : platform() === 'win32'
      ? join(home, 'AppData', 'Roaming', 'commit-echo')
      : join(home, '.config', 'commit-echo');
}

test('COMMIT_ECHO_PROVIDER override hides stored OpenAI key and endpoint in config output', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'commit-echo-override-'));
  const configDir = configDirFor(home);

  t.after(async () => {
    await rm(home, { recursive: true, force: true });
  });

  await mkdir(configDir, { recursive: true });
  await writeFile(
    join(configDir, 'config.json'),
    JSON.stringify({
      provider: 'openai',
      model: 'gpt-4o',
      baseUrl: 'https://gateway.example.com',
      apiKey: 'sk-OPENAI-STORED',
    }),
    'utf8',
  );

  const stdout = execFileSync(process.execPath, [join(process.cwd(), 'dist/index.js'), 'config', '--json'], {
    env: {
      ...process.env,
      HOME: home,
      XDG_CONFIG_HOME: join(home, '.config'),
      APPDATA: join(home, 'AppData', 'Roaming'),
      FORCE_COLOR: '0',
      COMMIT_ECHO_PROVIDER: 'anthropic',
      COMMIT_ECHO_MODEL: '',
      COMMIT_ECHO_BASE_URL: '',
      COMMIT_ECHO_API_KEY: '',
      ANTHROPIC_API_KEY: 'sk-ANTHROPIC-ENV',
    },
    encoding: 'utf8',
  });

  const output = JSON.parse(stdout);
  assert.equal(output.provider, 'anthropic');
  assert.equal(output.model, 'not configured');
  assert.doesNotMatch(stdout, /gateway\.example\.com/);
  assert.doesNotMatch(stdout, /sk-OPENAI/);
  assert.equal(output.apiKey, 'not stored in config');
});
