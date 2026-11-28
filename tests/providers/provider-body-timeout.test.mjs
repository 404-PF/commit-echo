import assert from 'node:assert/strict';
import test from 'node:test';

import { AnthropicProvider } from '../../dist/providers/anthropic.js';
import { CohereProvider } from '../../dist/providers/cohere.js';
import { OpenAICompatibleProvider } from '../../dist/providers/openai-compatible.js';
import { DEFAULT_PROVIDER_REQUEST_TIMEOUT_MS } from '../../dist/providers/request.js';

const originalFetch = globalThis.fetch;
const originalSetTimeout = globalThis.setTimeout;

const OPENAI = {
  name: 'OpenAI-compatible',
  create: () => new OpenAICompatibleProvider(),
  model: 'gpt-test',
  baseUrl: 'https://openai.example.com/v1',
  responseLabel: 'OpenAI-compatible API response',
  modelsLabel: 'OpenAI-compatible model response',
  streamLabel: 'OpenAI-compatible streaming response',
};
const ANTHROPIC = {
  name: 'Anthropic',
  create: () => new AnthropicProvider(),
  model: 'claude-test',
  baseUrl: 'https://anthropic.example.com',
  responseLabel: 'Anthropic API response',
  streamLabel: 'Anthropic streaming response',
};
const COHERE = {
  name: 'Cohere',
  create: () => new CohereProvider(),
  model: 'command-r',
  baseUrl: 'https://cohere.example.com',
  responseLabel: 'Cohere API response',
  modelsLabel: 'Cohere model response',
};

function timeoutPattern(label) {
  return new RegExp(`${label} timed out after ${DEFAULT_PROVIDER_REQUEST_TIMEOUT_MS}ms`);
}

function chatParams(provider) {
  return {
    model: provider.model,
    baseUrl: provider.baseUrl,
    apiKey: 'test-key',
    messages: [{ role: 'user', content: 'hello' }],
  };
}

function setupStalledResponse(t, status = 200) {
  let cancelled = false;
  let aborted = false;

  globalThis.fetch = async (_url, init = {}) =>
    new Response(
      new ReadableStream({
        start(stream) {
          init.signal?.addEventListener(
            'abort',
            () => {
              aborted = true;
            },
            { once: true },
          );
          // Simulate headers plus a partial JSON body with no completion.
          stream.enqueue(new TextEncoder().encode('{"partial":'));
        },
        cancel() {
          cancelled = true;
        },
      }),
      { status, headers: { 'Content-Type': 'application/json' } },
    );

  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  return () => ({ cancelled, aborted });
}

async function assertBodyTimeout(t, promise, label) {
  await new Promise((resolve) => originalSetTimeout(resolve, 0));
  t.mock.timers.tick(DEFAULT_PROVIDER_REQUEST_TIMEOUT_MS);
  await assert.rejects(promise, timeoutPattern(label));
}

async function drain(iterable) {
  for await (const _chunk of iterable) {
    // The error is expected before any chunk.
  }
}

for (const provider of [OPENAI, ANTHROPIC, COHERE]) {
  for (const status of [200, 500]) {
    const scenario = status === 200 ? 'when the JSON body stalls after headers arrive' : 'preserves response-body timeout errors';
    test(`${provider.name} complete times out ${scenario}`, async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const state = setupStalledResponse(t, status);

      const pending = provider.create().complete(chatParams(provider));

      await assertBodyTimeout(t, pending, provider.responseLabel);
      assert.deepEqual(state(), { cancelled: true, aborted: true });
    });
  }
}

for (const provider of [OPENAI, COHERE]) {
  test(`${provider.name} fetchModels times out when the JSON body stalls after headers arrive`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const state = setupStalledResponse(t);

    const pending = provider.create().fetchModels(provider.baseUrl, 'test-key');

    await assertBodyTimeout(t, pending, provider.modelsLabel);
    assert.deepEqual(state(), { cancelled: true, aborted: true });
  });
}

for (const provider of [OPENAI, ANTHROPIC]) {
  test(`${provider.name} streaming times out when an error body stalls after headers arrive`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const state = setupStalledResponse(t, 500);

    const pending = drain(provider.create().completeStream(chatParams(provider)));

    await assertBodyTimeout(t, pending, provider.streamLabel);
    assert.deepEqual(state(), { cancelled: true, aborted: true });
  });
}
