import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';

import { AnthropicProvider } from '../../dist/providers/anthropic.js';
import { CohereProvider } from '../../dist/providers/cohere.js';
import { OpenAICompatibleProvider } from '../../dist/providers/openai-compatible.js';
import { collectChunks } from '../helpers/collect-chunks.mjs';

const originalFetch = globalThis.fetch;
const originalSetTimeout = globalThis.setTimeout;

function mockFetch(t, implementation) {
  globalThis.fetch = implementation;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
}

function forceImmediateTimeout(t) {
  globalThis.setTimeout = (callback, _delay, ...args) => originalSetTimeout(callback, 0, ...args);

  t.after(() => {
    globalThis.setTimeout = originalSetTimeout;
  });
}

function readJsonBody(init) {
  return JSON.parse(String(init?.body ?? '{}'));
}

function abortOnSignal() {
  return async (_url, init) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
    });
}

test('AnthropicProvider complete builds the expected request and trims the response', async (t) => {
  const provider = new AnthropicProvider();
  const requestLog = [];

  mockFetch(t, async (url, init) => {
    requestLog.push({ url, init });
    return new Response(
      JSON.stringify({
        content: [{ type: 'text', text: '  concise answer  ' }],
        model: 'claude-test',
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  });

  const result = await provider.complete({
    model: 'claude-test',
    baseUrl: 'https://anthropic.example.com/',
    apiKey: 'test-key',
    temperature: 0.2,
    maxTokens: 256,
    messages: [
      { role: 'system', content: 'Be concise.' },
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'hi' },
      { role: 'user', content: 'summarize this' },
    ],
  });

  assert.equal(requestLog.length, 1);
  assert.equal(requestLog[0].url, 'https://anthropic.example.com/messages');
  assert.equal(requestLog[0].init?.headers['x-api-key'], 'test-key');
  assert.equal(requestLog[0].init?.headers['anthropic-version'], '2023-06-01');
  assert.deepEqual(readJsonBody(requestLog[0].init), {
    model: 'claude-test',
    messages: [
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'hi' },
      { role: 'user', content: 'summarize this' },
    ],
    max_tokens: 256,
    temperature: 0.2,
    system: 'Be concise.',
  });
  assert.deepEqual(result, {
    content: 'concise answer',
    model: 'claude-test',
  });
});

test('AnthropicProvider complete surfaces API errors with the response body', async (t) => {
  const provider = new AnthropicProvider();

  mockFetch(t, async () => new Response('invalid request', { status: 400, statusText: 'Bad Request' }));

  await assert.rejects(
    provider.complete({
      model: 'claude-test',
      baseUrl: 'https://anthropic.example.com',
      apiKey: 'test-key',
      messages: [{ role: 'user', content: 'hello' }],
    }),
    /Anthropic API error \(400\): invalid request/,
  );
});

test('AnthropicProvider complete rejects empty text responses', async (t) => {
  const provider = new AnthropicProvider();

  mockFetch(
    t,
    async () =>
      new Response(JSON.stringify({ content: [{ type: 'tool_use', text: '' }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
  );

  await assert.rejects(
    provider.complete({
      model: 'claude-test',
      baseUrl: 'https://anthropic.example.com',
      apiKey: 'test-key',
      messages: [{ role: 'user', content: 'hello' }],
    }),
    /Anthropic returned empty response\./,
  );
});

test('AnthropicProvider complete reports request timeouts', async (t) => {
  const provider = new AnthropicProvider();

  forceImmediateTimeout(t);
  mockFetch(t, abortOnSignal());

  await assert.rejects(
    provider.complete({
      model: 'claude-test',
      baseUrl: 'https://anthropic.example.com',
      apiKey: 'test-key',
      messages: [{ role: 'user', content: 'hello' }],
    }),
    /Anthropic API request timed out after 30000ms/,
  );
});

test('AnthropicProvider completeStream parses model and text SSE events', async (t) => {
  const provider = new AnthropicProvider();

  mockFetch(
    t,
    async () =>
      new Response(
        [
          'event: message_start',
          'data: {"message":{"model":"claude-stream"}}',
          'event: content_block_delta',
          'data: {"delta":{"text":"hello"}}',
          'event: content_block_delta',
          'data: {"delta":{"text":" world"}}',
          'event: message_stop',
          'data: {}',
        ].join('\n'),
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      ),
  );

  const chunks = await collectChunks(
    provider.completeStream({
      model: 'claude-test',
      baseUrl: 'https://anthropic.example.com',
      apiKey: 'test-key',
      messages: [{ role: 'user', content: 'hello' }],
    }),
  );

  assert.deepEqual(chunks, [
    { kind: 'model', model: 'claude-stream' },
    { kind: 'text', text: 'hello' },
    { kind: 'text', text: ' world' },
  ]);
});

test('CohereProvider complete builds chat history and trims the response text', async (t) => {
  const provider = new CohereProvider();
  const requestLog = [];

  mockFetch(t, async (url, init) => {
    requestLog.push({ url, init });
    return new Response(JSON.stringify({ text: '  commit message  ' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  });

  const result = await provider.complete({
    model: 'command-r',
    baseUrl: 'https://cohere.example.com/',
    apiKey: 'test-key',
    temperature: 0.3,
    maxTokens: 200,
    messages: [
      { role: 'system', content: 'Be sharp.' },
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'hi' },
      { role: 'user', content: 'write a summary' },
    ],
  });

  assert.equal(requestLog.length, 1);
  assert.equal(requestLog[0].url, 'https://cohere.example.com/chat');
  assert.equal(requestLog[0].init?.headers.Authorization, 'Bearer test-key');
  assert.deepEqual(readJsonBody(requestLog[0].init), {
    model: 'command-r',
    message: 'write a summary',
    chat_history: [
      { role: 'USER', message: 'hello' },
      { role: 'CHATBOT', message: 'hi' },
    ],
    temperature: 0.3,
    max_tokens: 200,
    preamble: 'Be sharp.',
  });
  assert.deepEqual(result, {
    content: 'commit message',
    model: 'command-r',
  });
});

test('CohereProvider complete surfaces API errors with the response body', async (t) => {
  const provider = new CohereProvider();

  mockFetch(t, async () => new Response('rate limited', { status: 429, statusText: 'Too Many Requests' }));

  await assert.rejects(
    provider.complete({
      model: 'command-r',
      baseUrl: 'https://cohere.example.com',
      apiKey: 'test-key',
      messages: [{ role: 'user', content: 'hello' }],
    }),
    /Cohere API error \(429\): rate limited/,
  );
});

test('CohereProvider fetchModels surfaces API errors', async (t) => {
  const provider = new CohereProvider();

  mockFetch(
    t,
    async () =>
      new Response('unauthorized', {
        status: 401,
        statusText: 'Unauthorized',
      }),
  );

  await assert.rejects(
    provider.fetchModels('https://cohere.example.com', 'test-key'),
    /Failed to fetch models \(401\): Unauthorized/,
  );
});

test('CohereProvider fetchModels returns an empty list for a successful empty catalogue response', async (t) => {
  const provider = new CohereProvider();

  mockFetch(
    t,
    async () =>
      new Response(JSON.stringify({ models: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
  );

  assert.deepEqual(await provider.fetchModels('https://cohere.example.com', 'test-key'), []);
});

test('CohereProvider fetchModels rejects HTTP 200 responses without a models array', async (t) => {
  const provider = new CohereProvider();

  mockFetch(
    t,
    async () =>
      new Response(JSON.stringify({}), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
  );

  await assert.rejects(
    provider.fetchModels('https://cohere.example.com', 'test-key'),
    /did not include a models array/,
  );
});

test('CohereProvider fetchModels merges models across paginated responses from a local server', async (t) => {
  const provider = new CohereProvider();
  const pageTokens = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    assert.equal(url.pathname, '/v1/models');
    assert.equal(url.searchParams.get('page_size'), '1000');
    const token = url.searchParams.get('page_token');
    pageTokens.push(token);
    const body = token
      ? { models: [{ name: 'command-r-plus' }], next_page_token: null }
      : { models: [{ name: 'command-r' }], next_page_token: 'page-2' };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();

  const models = await provider.fetchModels(`http://127.0.0.1:${port}/v1`, 'test-key');

  assert.deepEqual(models, ['command-r', 'command-r-plus']);
  assert.deepEqual(pageTokens, [null, 'page-2']);
});

test('CohereProvider fetchModels rejects when a page repeats its next_page_token', async (t) => {
  const provider = new CohereProvider();
  let requests = 0;

  mockFetch(t, async () => {
    requests++;
    return new Response(JSON.stringify({ models: [{ name: 'command-r' }], next_page_token: 'same' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  });

  await assert.rejects(provider.fetchModels('https://cohere.example.com', 'test-key'), /Model pagination cycled/);
  assert.equal(requests, 2);
});

test('CohereProvider complete rejects empty text responses', async (t) => {
  const provider = new CohereProvider();

  mockFetch(
    t,
    async () =>
      new Response(JSON.stringify({ text: '' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
  );

  await assert.rejects(
    provider.complete({
      model: 'command-r',
      baseUrl: 'https://cohere.example.com',
      apiKey: 'test-key',
      messages: [{ role: 'user', content: 'hello' }],
    }),
    /Cohere returned empty response\./,
  );
});

test('CohereProvider complete reports request timeouts', async (t) => {
  const provider = new CohereProvider();

  forceImmediateTimeout(t);
  mockFetch(t, abortOnSignal());

  await assert.rejects(
    provider.complete({
      model: 'command-r',
      baseUrl: 'https://cohere.example.com',
      apiKey: 'test-key',
      messages: [{ role: 'user', content: 'hello' }],
    }),
    /Cohere API request timed out after 30000ms/,
  );
});

test('OpenAICompatibleProvider complete forwards messages and trims the first choice', async (t) => {
  const provider = new OpenAICompatibleProvider();
  const requestLog = [];

  mockFetch(t, async (url, init) => {
    requestLog.push({ url, init });
    return new Response(
      JSON.stringify({
        model: 'gpt-test',
        choices: [{ message: { content: '  polished answer  ' } }],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  });

  const messages = [
    { role: 'system', content: 'Follow the repo style.' },
    { role: 'user', content: 'Draft a commit message.' },
  ];

  const result = await provider.complete({
    model: 'gpt-test',
    baseUrl: 'https://openai.example.com/v1/',
    apiKey: 'test-key',
    temperature: 0.1,
    maxTokens: 128,
    messages,
  });

  assert.equal(requestLog.length, 1);
  assert.equal(requestLog[0].url, 'https://openai.example.com/v1/chat/completions');
  assert.equal(requestLog[0].init?.headers.Authorization, 'Bearer test-key');
  assert.deepEqual(readJsonBody(requestLog[0].init), {
    model: 'gpt-test',
    messages,
    temperature: 0.1,
    max_tokens: 128,
  });
  assert.deepEqual(result, {
    content: 'polished answer',
    model: 'gpt-test',
  });
});

test('OpenAICompatibleProvider complete surfaces API errors with the response body', async (t) => {
  const provider = new OpenAICompatibleProvider();

  mockFetch(t, async () => new Response('server exploded', { status: 500, statusText: 'Server Error' }));

  await assert.rejects(
    provider.complete({
      model: 'gpt-test',
      baseUrl: 'https://openai.example.com/v1',
      apiKey: 'test-key',
      messages: [{ role: 'user', content: 'hello' }],
    }),
    /OpenAI-compatible API error \(500\): server exploded/,
  );
});

test('OpenAICompatibleProvider complete surfaces 200 responses with an error and no choices', async (t) => {
  const provider = new OpenAICompatibleProvider();
  const request = {
    model: 'gpt-test',
    baseUrl: 'https://openai.example.com/v1',
    apiKey: 'test-key',
    messages: [{ role: 'user', content: 'hello' }],
  };

  mockFetch(
    t,
    async () =>
      new Response(JSON.stringify({ error: 'quota exceeded' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
  );
  await assert.rejects(provider.complete(request), { message: 'OpenAI-compatible API error: quota exceeded' });

  globalThis.fetch = async () =>
    new Response(JSON.stringify({ error: { message: 'invalid api key' } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  await assert.rejects(provider.complete(request), { message: 'OpenAI-compatible API error: invalid api key' });
});

test('OpenAICompatibleProvider fetchModels returns an empty list for a successful empty catalogue response', async (t) => {
  const provider = new OpenAICompatibleProvider();

  mockFetch(t, async (url) => {
    assert.equal(url, 'https://openai.example.com/v1/models');
    return new Response(JSON.stringify({ data: [] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  });

  assert.deepEqual(await provider.fetchModels('https://openai.example.com/v1', 'test-key'), []);
});

test('OpenAICompatibleProvider complete rejects empty choices', async (t) => {
  const provider = new OpenAICompatibleProvider();

  mockFetch(
    t,
    async () =>
      new Response(JSON.stringify({ choices: [{ message: { content: '' } }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
  );

  await assert.rejects(
    provider.complete({
      model: 'gpt-test',
      baseUrl: 'https://openai.example.com/v1',
      apiKey: 'test-key',
      messages: [{ role: 'user', content: 'hello' }],
    }),
    /LLM returned empty response\./,
  );
});

test('OpenAICompatibleProvider complete omits Authorization header when apiKey is empty (Ollama)', async (t) => {
  const provider = new OpenAICompatibleProvider();
  const requestLog = [];

  mockFetch(t, async (url, init) => {
    requestLog.push({ url, init });
    return new Response(
      JSON.stringify({
        model: 'llama-test',
        choices: [{ message: { content: 'feat: add cool stuff' } }],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  });

  const result = await provider.complete({
    model: 'llama-test',
    baseUrl: 'http://localhost:11434/v1',
    apiKey: '',
    temperature: 0.7,
    maxTokens: 128,
    messages: [
      { role: 'system', content: 'Be concise.' },
      { role: 'user', content: 'Draft a commit message.' },
    ],
  });

  assert.equal(requestLog.length, 1);
  assert.equal(requestLog[0].init?.headers.Authorization, undefined);
  assert.deepEqual(result, {
    content: 'feat: add cool stuff',
    model: 'llama-test',
  });
});

test('OpenAICompatibleProvider completeStream omits Authorization header when apiKey is empty (Ollama)', async (t) => {
  const provider = new OpenAICompatibleProvider();
  const requestLog = [];

  mockFetch(t, async (url, init) => {
    requestLog.push({ url, init });
    return new Response(
      ['data: {"model":"llama-stream","choices":[{"delta":{"content":"hello"}}]}', 'data: [DONE]'].join('\n'),
      { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
    );
  });

  const chunks = await collectChunks(
    provider.completeStream({
      model: 'llama-test',
      baseUrl: 'http://localhost:11434/v1',
      apiKey: '',
      messages: [{ role: 'user', content: 'hello' }],
    }),
  );

  assert.equal(requestLog.length, 1);
  assert.equal(requestLog[0].init?.headers.Authorization, undefined);
  assert.deepEqual(chunks, [
    { kind: 'model', model: 'llama-stream' },
    { kind: 'text', text: 'hello' },
  ]);
});

test('OpenAICompatibleProvider complete reports request timeouts', async (t) => {
  const provider = new OpenAICompatibleProvider();

  forceImmediateTimeout(t);
  mockFetch(t, abortOnSignal());

  await assert.rejects(
    provider.complete({
      model: 'gpt-test',
      baseUrl: 'https://openai.example.com/v1',
      apiKey: 'test-key',
      messages: [{ role: 'user', content: 'hello' }],
    }),
    /OpenAI-compatible API request timed out after 30000ms/,
  );
});

test('OpenAICompatibleProvider completeStream parses streaming chunks and stops at DONE', async (t) => {
  const provider = new OpenAICompatibleProvider();

  mockFetch(
    t,
    async () =>
      new Response(
        [
          'data: {"model":"gpt-stream","choices":[{"delta":{"content":"hello"}}]}',
          'data: {"choices":[{"delta":{"content":" world"}}]}',
          'data: [DONE]',
        ].join('\n'),
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      ),
  );

  const chunks = await collectChunks(
    provider.completeStream({
      model: 'gpt-test',
      baseUrl: 'https://openai.example.com/v1',
      apiKey: 'test-key',
      messages: [{ role: 'user', content: 'hello' }],
    }),
  );

  assert.deepEqual(chunks, [
    { kind: 'model', model: 'gpt-stream' },
    { kind: 'text', text: 'hello' },
    { kind: 'text', text: ' world' },
  ]);
});

test('AnthropicProvider fetchModels maps the live model list across pages', async (t) => {
  const provider = new AnthropicProvider();
  const requestLog = [];

  mockFetch(t, async (url, init) => {
    requestLog.push({ url, init });
    const page =
      requestLog.length === 1
        ? { data: [{ type: 'model', id: 'claude-sonnet-live' }], has_more: true, last_id: 'claude-sonnet-live' }
        : { data: [{ type: 'model', id: 'claude-haiku-live' }], has_more: false, last_id: 'claude-haiku-live' };
    return new Response(JSON.stringify(page), { status: 200, headers: { 'Content-Type': 'application/json' } });
  });

  const models = await provider.fetchModels('https://anthropic.example.com/v1/', 'test-key');

  assert.deepEqual(models, ['claude-haiku-live', 'claude-sonnet-live']);
  assert.equal(requestLog[0].url, 'https://anthropic.example.com/v1/models?limit=1000');
  assert.equal(requestLog[1].url, 'https://anthropic.example.com/v1/models?limit=1000&after_id=claude-sonnet-live');
  assert.equal(requestLog[0].init.headers['x-api-key'], 'test-key');
  assert.equal(requestLog[0].init.headers['anthropic-version'], '2023-06-01');
});

test('AnthropicProvider fetchModels returns an empty list when the account has no models', async (t) => {
  const provider = new AnthropicProvider();

  mockFetch(t, async () => new Response(JSON.stringify({ data: [], has_more: false }), { status: 200 }));

  assert.deepEqual(await provider.fetchModels('https://anthropic.example.com/v1', 'test-key'), []);
});

test('AnthropicProvider fetchModels rejects when discovery is unavailable', async (t) => {
  const provider = new AnthropicProvider();

  mockFetch(t, async () => new Response('not found', { status: 404, statusText: 'Not Found' }));

  await assert.rejects(
    provider.fetchModels('https://anthropic.example.com/v1', 'test-key'),
    /Failed to fetch models \(404\): Not Found/,
  );
});

function anthropicModelPage(lastId, hasMore = true) {
  return new Response(
    JSON.stringify({ data: [{ type: 'model', id: `model-${lastId}` }], has_more: hasMore, last_id: lastId }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

test('AnthropicProvider fetchModels rejects when a page repeats its own cursor', async (t) => {
  const provider = new AnthropicProvider();
  let requests = 0;

  mockFetch(t, async () => {
    requests++;
    return anthropicModelPage('same-cursor');
  });

  await assert.rejects(provider.fetchModels('https://anthropic.example.com/v1', 'test-key'), /Model pagination cycled/);
  assert.equal(requests, 2);
});

test('AnthropicProvider fetchModels rejects when cursors alternate A to B to A', async (t) => {
  const provider = new AnthropicProvider();
  let requests = 0;

  mockFetch(t, async () => {
    requests++;
    return anthropicModelPage(requests % 2 === 1 ? 'cursor-a' : 'cursor-b');
  });

  await assert.rejects(provider.fetchModels('https://anthropic.example.com/v1', 'test-key'), /Model pagination cycled/);
  assert.equal(requests, 3);
});

test('AnthropicProvider fetchModels accepts completion on the 100th page', async (t) => {
  const provider = new AnthropicProvider();
  let requests = 0;

  mockFetch(t, async () => {
    requests++;
    return anthropicModelPage(`cursor-${requests}`, requests < 100);
  });

  const models = await provider.fetchModels('https://anthropic.example.com/v1', 'test-key');

  assert.equal(models.length, 100);
  assert.equal(requests, 100);
});

test('AnthropicProvider fetchModels rejects after 100 pages with fresh cursors', async (t) => {
  const provider = new AnthropicProvider();
  let requests = 0;

  mockFetch(t, async () => {
    requests++;
    return anthropicModelPage(`cursor-${requests}`);
  });

  await assert.rejects(
    provider.fetchModels('https://anthropic.example.com/v1', 'test-key'),
    /exceeded the maximum page count/,
  );
  assert.equal(requests, 100);
});

test('OpenAICompatibleProvider complete rejects responses truncated at the token limit', async (t) => {
  const provider = new OpenAICompatibleProvider();

  mockFetch(t, async () => {
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: 'feat: add thing\n\n- partial' }, finish_reason: 'length' }],
        model: 'gpt-test',
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  });

  await assert.rejects(
    provider.complete({
      model: 'gpt-test',
      messages: [{ role: 'user', content: 'hi' }],
      apiKey: 'test-key',
      baseUrl: 'https://openai.example.com/v1',
    }),
    /LLM output was truncated/,
  );
});

test('CohereProvider complete rejects responses truncated at the token limit', async (t) => {
  const provider = new CohereProvider();

  mockFetch(t, async () => {
    return new Response(JSON.stringify({ text: 'feat: add thing\n\n- partial', finish_reason: 'MAX_TOKENS' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  });

  await assert.rejects(
    provider.complete({
      model: 'command-test',
      messages: [{ role: 'user', content: 'hi' }],
      apiKey: 'test-key',
      baseUrl: 'https://cohere.example.com/v1',
    }),
    /LLM output was truncated/,
  );
});

test('AnthropicProvider complete rejects responses cut off by the context window', async (t) => {
  const provider = new AnthropicProvider();

  mockFetch(t, async () => {
    return new Response(
      JSON.stringify({
        content: [{ type: 'text', text: 'feat: add thing\n\n- partial' }],
        model: 'claude-test',
        stop_reason: 'model_context_window_exceeded',
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  });

  await assert.rejects(
    provider.complete({
      model: 'claude-test',
      messages: [{ role: 'user', content: 'hi' }],
      apiKey: 'test-key',
      baseUrl: 'https://anthropic.example.com/v1',
    }),
    /LLM output was truncated/,
  );
});

test('OpenAICompatibleProvider preserves a base URL query across complete, stream, and model discovery', async (t) => {
  const provider = new OpenAICompatibleProvider();
  const urls = [];

  mockFetch(t, async (url) => {
    urls.push(String(url));
    if (String(url).includes('/models')) {
      return new Response(JSON.stringify({ data: [{ id: 'gpt-test' }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (urls.length === 1) {
      return new Response(JSON.stringify({ model: 'gpt-test', choices: [{ message: { content: 'ok' } }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response('data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n', {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    });
  });

  const baseUrl = 'https://openai.example.com/v1?api-version=2024-06-01';
  const messages = [{ role: 'user', content: 'hello' }];

  await provider.complete({ model: 'gpt-test', baseUrl, apiKey: 'test-key', messages });
  await collectChunks(provider.completeStream({ model: 'gpt-test', baseUrl, apiKey: 'test-key', messages }));
  await provider.fetchModels(baseUrl, 'test-key');

  assert.deepEqual(urls, [
    'https://openai.example.com/v1/chat/completions?api-version=2024-06-01',
    'https://openai.example.com/v1/chat/completions?api-version=2024-06-01',
    'https://openai.example.com/v1/models?api-version=2024-06-01',
  ]);
});

test('AnthropicProvider preserves a base URL query across complete, stream, and model discovery', async (t) => {
  const provider = new AnthropicProvider();
  const urls = [];

  mockFetch(t, async (url) => {
    urls.push(String(url));
    if (String(url).includes('/models')) {
      return new Response(JSON.stringify({ data: [{ type: 'model', id: 'claude-test' }], has_more: false }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (urls.length === 1) {
      return new Response(JSON.stringify({ content: [{ type: 'text', text: 'ok' }], model: 'claude-test' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response('event: message_stop\ndata: {}\n', {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    });
  });

  const baseUrl = 'https://anthropic.example.com/v1?tenant=acme';
  const messages = [{ role: 'user', content: 'hello' }];

  await provider.complete({ model: 'claude-test', baseUrl, apiKey: 'test-key', messages });
  await collectChunks(provider.completeStream({ model: 'claude-test', baseUrl, apiKey: 'test-key', messages }));
  await provider.fetchModels(baseUrl, 'test-key');

  assert.deepEqual(urls, [
    'https://anthropic.example.com/v1/messages?tenant=acme',
    'https://anthropic.example.com/v1/messages?tenant=acme',
    'https://anthropic.example.com/v1/models?tenant=acme&limit=1000',
  ]);
});

test('AnthropicProvider fetchModels rejects a base URL query that conflicts with the page size', async (t) => {
  const provider = new AnthropicProvider();
  let called = false;

  mockFetch(t, async () => {
    called = true;
    return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
  });

  await assert.rejects(
    provider.fetchModels('https://anthropic.example.com/v1?limit=7', 'test-key'),
    /Base URL query parameter "limit" conflicts/,
  );
  assert.equal(called, false);
});

test('AnthropicProvider complete rejects responses truncated at the token limit', async (t) => {
  const provider = new AnthropicProvider();

  mockFetch(t, async () => {
    return new Response(
      JSON.stringify({
        content: [{ type: 'text', text: 'feat: add thing\n\n- partial' }],
        model: 'claude-test',
        stop_reason: 'max_tokens',
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  });

  await assert.rejects(
    provider.complete({
      model: 'claude-test',
      messages: [{ role: 'user', content: 'hi' }],
      apiKey: 'test-key',
      baseUrl: 'https://anthropic.example.com/v1',
    }),
    /LLM output was truncated/,
  );
});
