import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

import { getExistingApiKeyForProvider } from '../../dist/commands/init.js';
import { complete, completeStream, fetchModels, getProviderInfo } from '../../dist/providers/index.js';
import { runCli } from '../helpers/cli.mjs';
import { collectChunks } from '../helpers/collect-chunks.mjs';
import { configDirFor } from '../helpers/config-dir.mjs';
import { withTempHome } from '../helpers/temp-home.mjs';

const other = 'https://other.example/v1';
const apiKey = 'fixture-token';
const messages = [{ role: 'user', content: 'Suggest a commit' }];

function streamResponse(deltas) {
  const events = deltas.map(([model, delta]) => 'data: ' + JSON.stringify({ model, choices: [{ delta }] }));
  return new Response([...events, 'data: [DONE]', ''].join('\n\n'));
}

for (const [provider, url, variable, model] of [
  ['cheaper-inference', 'https://api.cheaperinference.com/v1', 'CHEAPER_INFERENCE_API_KEY', 'gpt-4.1-mini'],
  ['freeai', 'https://www.freeai.com/api/v1', 'FREEAI_API_KEY', 'auto/coding:free'],
]) {
  const params = { model, messages, apiKey };

  test(`${provider} rejects malformed catalog entries without exposing response details`, async (t) => {
    const fetch = t.mock.method(globalThis, 'fetch');
    for (const entry of [
      null,
      {},
      { id: 42 },
      { id: model, supported_endpoints: {} },
      { id: model, supported_endpoints: '/v1/chat/completions' },
      { id: model, supported_endpoints: ['/v1/chat/completions', null] },
    ]) {
      fetch.mock.mockImplementation(async () => Response.json({ data: [{ id: model }, entry] }));
      await assert.rejects(fetchModels(provider, url, apiKey), { message: 'Invalid provider response.' });
    }
  });

  test(`${provider} lists chat models and authenticates chat and SSE at its own endpoint`, async (t) => {
    const requests = [];
    t.mock.method(globalThis, 'fetch', async (endpoint, init) => {
      requests.push(endpoint);
      assert.equal(init.redirect, 'manual');
      assert.equal(init.headers.Authorization, 'Bearer ' + apiKey);
      if (!init.body) {
        return Response.json({
          data: [
            { id: 'Zeta-chat' },
            { id: model },
            { id: 'audio', supported_endpoints: ['/v1/audio/transcriptions'] },
            { id: apiKey },
          ],
        });
      }
      const body = JSON.parse(init.body);
      assert.equal(body.model, model);
      assert.deepEqual(body.messages, messages);
      assert.equal(init.headers['x-ci-model-lock'], provider === 'freeai' ? undefined : '1');
      assert.equal('temperature' in body, provider !== 'freeai');
      if (body.stream) return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n');
      return Response.json({ choices: [{ message: { content: 'ok' } }] });
    });

    assert.deepEqual(await fetchModels(provider, undefined, apiKey), [model, 'Zeta-chat']);
    assert.deepEqual(await complete(provider, undefined, params), { content: 'ok', model });
    assert.deepEqual(await collectChunks(completeStream(provider, undefined, params)), [{ kind: 'text', text: 'ok' }]);
    assert.deepEqual(requests, [url + '/models', url + '/chat/completions', url + '/chat/completions']);
  });

  test(`${provider} refuses stale URLs, empty keys, redirects and echoed credentials`, async (t) => {
    const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 307 }));
    await assert.rejects(fetchModels(provider, other, apiKey), /requires/);
    await assert.rejects(complete(provider, other, params), /requires/);
    await assert.rejects(collectChunks(completeStream(provider, other, params)), /requires/);
    await assert.rejects(fetchModels(provider, url, '  '), /No API key/);
    assert.equal(fetch.mock.callCount(), 0);
    await assert.rejects(complete(provider, url, params), /redirect/);
    fetch.mock.mockImplementation(async () => new Response(apiKey, { status: 401 }));
    await assert.rejects(complete(provider, url, params), { message: 'OpenAI-compatible API error (401)' });
    fetch.mock.mockImplementation(async () => Response.json({ model: apiKey, choices: [{ message: { content: 'ok' } }] }));
    await assert.rejects(complete(provider, url, params), /Invalid provider response/);
  });

  test(`${provider} keeps HTTP status without leaking truncated error bodies or status text`, async (t) => {
    const body = 'x'.repeat(4090) + apiKey;
    t.mock.method(globalThis, 'fetch', async () => new Response(body, { status: 429, statusText: 'private fixture' }));
    const chatError = { message: 'OpenAI-compatible API error (429)' };
    await assert.rejects(complete(provider, url, params), chatError);
    await assert.rejects(collectChunks(completeStream(provider, url, params)), chatError);
    await assert.rejects(fetchModels(provider, url, apiKey), { message: 'Failed to fetch models (429)' });
  });

  test(`${provider} omits remote details and invalid JSON excerpts from successful HTTP responses`, async (t) => {
    const error = { message: 'x'.repeat(4090) + apiKey };
    const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ error }));
    await assert.rejects(complete(provider, url, params), { message: 'OpenAI-compatible API error' });
    await assert.rejects(fetchModels(provider, url, apiKey), { message: 'Invalid provider response.' });
    fetch.mock.mockImplementation(async () => new Response('data: ' + JSON.stringify({ error }) + '\n\n'));
    await assert.rejects(collectChunks(completeStream(provider, url, params)), {
      message: 'OpenAI-compatible streaming error',
    });
    fetch.mock.mockImplementation(async () => new Response('private fixture'));
    const invalid = { message: 'Provider returned invalid JSON.' };
    await assert.rejects(complete(provider, url, params), invalid);
    await assert.rejects(fetchModels(provider, url, apiKey), invalid);
    fetch.mock.mockImplementation(async () => new Response('data: private fixture\n\n'));
    await assert.rejects(collectChunks(completeStream(provider, url, params)), /Malformed OpenAI SSE data: invalid JSON/);
  });

  test(`${provider} withholds credential fragments across streamed text, reasoning and model events`, async (t) => {
    const fetch = t.mock.method(globalThis, 'fetch');
    for (const [first, last] of [
      ['content', 'content'],
      ['reasoning_content', 'reasoning_content'],
      ['reasoning_content', 'content'],
    ]) {
      fetch.mock.mockImplementation(async () => streamResponse([
        [model, { [first]: 'safe fix' }],
        [model, { [last]: 'ture-' }],
        [model, { [last]: 'token!' }],
      ]));
      const seen = [];
      await assert.rejects(async () => {
        for await (const chunk of completeStream(provider, url, params)) {
          if (chunk.kind !== 'model') seen.push(chunk.text);
        }
      }, /Invalid provider response/);
      assert.deepEqual(seen, ['safe ']);
    }
  });

  test(`${provider} streams safe output immediately and flushes unmatched prefixes in their original roles`, async (t) => {
    t.mock.method(globalThis, 'fetch', async () => streamResponse([
      [undefined, { reasoning_content: 'plan fix' }],
      [model, { content: 'tures' }],
      [undefined, { content: ' fix' }],
    ]));
    assert.deepEqual(await collectChunks(completeStream(provider, url, params)), [
      { kind: 'reasoning', text: 'plan ' },
      { kind: 'model', model },
      { kind: 'reasoning', text: 'fix' },
      { kind: 'text', text: 'tures' },
      { kind: 'text', text: ' ' },
      { kind: 'text', text: 'fix' },
    ]);
  });

  test(`${provider} uses dedicated credentials in setup and rejects conflicting saved and runtime endpoints`, async () => {
    const old = { provider: 'openai', apiKey: 'stored', model: 'previous', baseUrl: other };
    const env = { COMMIT_ECHO_PROVIDER: provider, COMMIT_ECHO_API_KEY: 'generic', COMMIT_ECHO_BASE_URL: undefined };
    const existing = (config) => getExistingApiKeyForProvider(provider, url, config, variable, env);
    assert.equal(getProviderInfo(provider).apiKeyEnv, variable);
    assert.equal(existing(old), '');
    assert.equal(existing({ ...old, provider }), '');
    assert.equal(existing({ provider, apiKey: 'saved' }), 'saved');
    env[variable] = '   ';
    assert.equal(existing(old), '');
    env[variable] = apiKey;
    assert.equal(existing(old), apiKey);
    assert.equal(getExistingApiKeyForProvider('openai', undefined, old, 'OPENAI_API_KEY', env), 'generic');

    await withTempHome(async (home) => {
      await mkdir(configDirFor(home), { recursive: true });
      const file = join(configDirFor(home), 'config.json');
      await writeFile(file, JSON.stringify(old));
      const config = () => runCli(home, ['config', '--json'], { env });
      const current = JSON.parse((await config()).stdout);
      assert.equal(current.provider, provider);
      assert.equal(current.endpoint, url);
      assert.equal(current.apiKey, 'not stored in config');
      await runCli(home, ['config', 'set', 'provider', provider], { env });
      await assert.rejects(runCli(home, ['config', 'set', 'baseUrl', other], { env }));
      const saved = JSON.parse(await readFile(file, 'utf8'));
      assert.equal(saved.baseUrl, undefined);
      assert.equal(saved.model, '');
      assert.equal(saved.apiKey, undefined);
      env.COMMIT_ECHO_BASE_URL = other;
      await assert.rejects(config());
    });
  });
}
