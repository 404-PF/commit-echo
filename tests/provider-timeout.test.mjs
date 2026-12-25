import assert from 'node:assert/strict';
import test from 'node:test';

import { fetchWithTimeout, postJsonWithTimeout } from '../dist/providers/request.js';

async function errorFromResponse(body, status = 400) {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response(body, { status, statusText: 'Bad Request' });
    await postJsonWithTimeout(
      'https://example.invalid/v1',
      {},
      {},
      {
        label: 'Provider request',
        responseLabel: 'Provider response',
        errorPrefix: 'Provider error',
        controller: new AbortController(),
      },
    );
  } catch (error) {
    return error.message;
  } finally {
    globalThis.fetch = originalFetch;
  }
  throw new Error('expected request to fail');
}

test('caps provider error bodies by bytes, not characters', async () => {
  const message = await errorFromResponse('é'.repeat(3000));
  assert.equal(message, `Provider error (400): ${'é'.repeat(2048)}`);
});

test('stops reading provider error bodies once the byte cap is reached', async () => {
  let pulls = 0;
  const endless = new ReadableStream({
    pull(controller) {
      pulls++;
      controller.enqueue(new TextEncoder().encode('x'.repeat(1024)));
    },
  });
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response(endless, { status: 500, statusText: 'Server Error' });
    await assert.rejects(
      postJsonWithTimeout(
        'https://example.invalid/v1',
        {},
        {},
        {
          label: 'Provider request',
          responseLabel: 'Provider response',
          errorPrefix: 'Provider error',
          controller: new AbortController(),
        },
      ),
      (error) => error.message === `Provider error (500): ${'x'.repeat(4096)}`,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.ok(pulls < 10);
});

test('sanitizes control characters in provider error bodies while keeping printable text', async () => {
  const message = await errorFromResponse('ok\u001b[31mred\u001b[0m \u0001text');
  assert.equal(message, 'Provider error (400): okred text');
});

test('preserves the reason when the caller aborts a provider request', async () => {
  const originalFetch = globalThis.fetch;
  try {
    for (const alreadyAborted of [false, true]) {
      const controller = new AbortController();
      const reason = new DOMException('Cancelled by caller', 'AbortError');
      if (alreadyAborted) controller.abort(reason);
      globalThis.fetch = async (_url, init) => {
        init.signal.throwIfAborted();
        return new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
          controller.abort(reason);
        });
      };
      await assert.rejects(
        fetchWithTimeout(
          'https://example.invalid/models',
          {},
          { label: 'Provider request', timeoutMs: 1000, controller },
        ),
        (error) => error === reason,
      );
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('does not follow provider redirects and requests manual handling', async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (_url, init) => {
      assert.equal(init.redirect, 'manual');
      return new Response(null, { status: 307, headers: { location: 'https://attacker.invalid/' } });
    };
    await assert.rejects(
      fetchWithTimeout('https://gateway.invalid/v1', {}, { label: 'Provider request' }),
      /redirect \(307\)/,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('clears the provider timeout after the response body is consumed', async () => {
  const originalFetch = globalThis.fetch;
  const controller = new AbortController();

  globalThis.fetch = async (_url, init) => {
    assert.equal(init.signal, controller.signal);
    return new Response('ok');
  };

  try {
    const response = await fetchWithTimeout(
      'https://example.invalid/models',
      {},
      {
        label: 'Provider request',
        timeoutMs: 10,
        controller,
      },
    );
    assert.equal(await response.text(), 'ok');
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(controller.signal.aborted, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('aborts provider requests that exceed the timeout', async () => {
  const originalFetch = globalThis.fetch;
  let sawAbortSignal = false;

  globalThis.fetch = async (_url, init) => {
    sawAbortSignal = init?.signal instanceof AbortSignal;
    return new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
    });
  };

  try {
    await assert.rejects(
      fetchWithTimeout('https://example.invalid/models', {}, { label: 'Provider request', timeoutMs: 5 }),
      /Provider request timed out after 5ms/,
    );
    assert.equal(sawAbortSignal, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('times out and aborts a response body that stalls after headers', async () => {
  const originalFetch = globalThis.fetch;
  const controller = new AbortController();
  let sawAbort = false;

  globalThis.fetch = async (_url, init) => {
    init.signal.addEventListener(
      'abort',
      () => {
        sawAbort = true;
      },
      { once: true },
    );

    const body = new ReadableStream({
      pull() {
        if (init.signal.aborted) {
          return Promise.reject(init.signal.reason);
        }

        return new Promise((_resolve, reject) => {
          const fallback = setTimeout(() => {
            reject(new Error('stalled body mock did not observe the abort signal'));
          }, 1000);
          init.signal.addEventListener(
            'abort',
            () => {
              clearTimeout(fallback);
              reject(init.signal.reason);
            },
            { once: true },
          );
        });
      },
    });

    return new Response(body);
  };

  try {
    const response = await fetchWithTimeout(
      'https://example.invalid/models',
      {},
      {
        label: 'Provider request',
        timeoutMs: 5,
        controller,
      },
    );
    await assert.rejects(response.text(), /Provider request timed out after 5ms/);
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.equal(sawAbort, true);
});

test('preserves external cancellation after response headers for streaming requests', async () => {
  const originalFetch = globalThis.fetch;
  const controller = new AbortController();
  const externalController = new AbortController();
  const reason = new DOMException('Cancelled by caller', 'AbortError');
  let sawInternalAbort = false;

  globalThis.fetch = async (_url, init) => {
    init.signal.addEventListener(
      'abort',
      () => {
        sawInternalAbort = true;
      },
      { once: true },
    );

    const body = new ReadableStream({
      pull() {
        if (init.signal.aborted) {
          return Promise.reject(init.signal.reason);
        }

        return new Promise((_resolve, reject) => {
          const fallback = setTimeout(() => {
            reject(new Error('stalled body mock did not observe the abort signal'));
          }, 1000);
          init.signal.addEventListener(
            'abort',
            () => {
              clearTimeout(fallback);
              reject(init.signal.reason);
            },
            { once: true },
          );
        });
      },
    });

    return new Response(body);
  };

  try {
    const response = await fetchWithTimeout(
      'https://example.invalid/stream',
      {},
      {
        label: 'Provider streaming request',
        timeoutMs: 1000,
        controller,
        signal: externalController.signal,
        keepTimeoutThroughBody: false,
      },
    );
    const bodyPromise = response.text();
    externalController.abort(reason);

    await assert.rejects(bodyPromise, (error) => error === reason);
    assert.equal(sawInternalAbort, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('rejects oversized successful JSON response bodies', async () => {
  const { readResponseJsonWithTimeout } = await import('../dist/providers/request.js');
  const oversized = new Response('x'.repeat(10 * 1024 * 1024 + 1));
  await assert.rejects(
    readResponseJsonWithTimeout(oversized, new AbortController(), 'Provider response'),
    (error) => error.message === 'Provider response exceeded 10485760 bytes',
  );
});

test('accepts successful JSON bodies of exactly the byte limit', async () => {
  const { readResponseJsonWithTimeout } = await import('../dist/providers/request.js');
  const limit = 10 * 1024 * 1024;
  const json = JSON.stringify({ text: 'x'.repeat(limit - 11) });
  assert.equal(new TextEncoder().encode(json).byteLength, limit);
  const data = await readResponseJsonWithTimeout(new Response(json), new AbortController(), 'Provider response');
  assert.equal(data.text.length, limit - 11);
});

test('rejects successful JSON bodies that continue past the byte limit exactly at the boundary', async () => {
  const { readResponseJsonWithTimeout } = await import('../dist/providers/request.js');
  const limit = 10 * 1024 * 1024;
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode('x'.repeat(limit)));
      controller.enqueue(encoder.encode('y'));
      controller.close();
    },
  });
  await assert.rejects(
    readResponseJsonWithTimeout(new Response(body), new AbortController(), 'Provider response'),
    (error) => error.message === 'Provider response exceeded 10485760 bytes',
  );
});
