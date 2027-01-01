import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

import { getStoredApiKeyForProvider } from '../../dist/commands/init.js';
import { testConnection } from '../../dist/llm/client.js';
import { runCli } from '../helpers/cli.mjs';
import { configDirFor } from '../helpers/config-dir.mjs';
import { withTempHome } from '../helpers/temp-home.mjs';

const other = 'https://other.example/v1';

for (const [provider, url] of [
  ['cheaper-inference', 'https://api.cheaperinference.com/v1'],
  ['freeai', 'https://www.freeai.com/api/v1'],
]) {
  test(`${provider} checks the environment before replacing a working configuration`, async () => {
    await withTempHome(async (home) => {
      await mkdir(configDirFor(home), { recursive: true });
      const file = join(configDirFor(home), 'config.json');
      const saved = { provider: 'openai', model: 'original', apiKey: 'stored' };
      await writeFile(file, JSON.stringify(saved));
      const change = (baseUrl) =>
        runCli(home, ['config', 'set', 'provider', provider], { env: { COMMIT_ECHO_BASE_URL: baseUrl } });

      await assert.rejects(change(other), { code: 1, stdout: /requires/ });
      assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), saved);
      await change(`  ${url}/  `);
      assert.equal(JSON.parse(await readFile(file, 'utf8')).provider, provider);
    });
  });

  test(`${provider} keeps a key only when it belongs to the preset endpoint`, async () => {
    await withTempHome(async (home) => {
      await mkdir(configDirFor(home), { recursive: true });
      const file = join(configDirFor(home), 'config.json');
      for (const [baseUrl, replacement, expected] of [
        [other, '', undefined],
        [other, url, undefined],
        ['  ', url, 'saved'],
        [`  ${url}/  `, '', 'saved'],
      ]) {
        const saved = { provider, baseUrl, apiKey: 'saved' };
        assert.equal(getStoredApiKeyForProvider(provider, url, saved), expected);
        await writeFile(file, JSON.stringify(saved));
        await runCli(home, ['config', 'set', 'baseUrl', replacement], { env: { COMMIT_ECHO_BASE_URL: undefined } });
        assert.equal(JSON.parse(await readFile(file, 'utf8')).apiKey, expected);
      }
    });
  });
}

test('only FreeAI reserves room for reasoning in the setup probe', async (t) => {
  const limits = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    limits.push(JSON.parse(init.body).max_tokens);
    return Response.json({ choices: [{ message: { content: 'ok' } }] });
  });
  for (const provider of ['freeai', 'cheaper-inference', 'openai']) {
    await testConnection({ provider, model: 'fixture', apiKey: 'sample-key' });
  }
  assert.deepEqual(limits, [1024, 10, 10]);
});
