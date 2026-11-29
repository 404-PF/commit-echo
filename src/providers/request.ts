import type { ChatMessage } from '../types.js';

export const DEFAULT_PROVIDER_REQUEST_TIMEOUT_MS = 30_000;

export const OUTPUT_TRUNCATED_ERROR =
  'LLM output was truncated because it reached the token limit; the suggestion is incomplete.';

export function assertOutputNotTruncated(stopReason: string | null | undefined): void {
  if (
    stopReason === 'length' ||
    stopReason === 'max_tokens' ||
    stopReason === 'MAX_TOKENS' ||
    stopReason === 'model_context_window_exceeded'
  ) {
    throw new Error(OUTPUT_TRUNCATED_ERROR);
  }
}

export function trimTrailingSlashes(url: string): string {
  return url.replace(/\/+$/, '');
}

export function splitSystemMessages(messages: ChatMessage[]): {
  system: string | undefined;
  conversation: ChatMessage[];
} {
  const systemMessages = messages.filter((m) => m.role === 'system');
  return {
    system: systemMessages.length > 0 ? systemMessages.map((m) => m.content).join('\n') : undefined,
    conversation: messages.filter((m) => m.role !== 'system'),
  };
}

export class ProviderResponseTimeoutError extends Error {
  constructor(label: string, timeoutMs: number) {
    super(`${label} timed out after ${timeoutMs}ms`);
    this.name = 'ProviderResponseTimeoutError';
  }
}
export async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  options: {
    label: string;
    timeoutMs?: number;
    controller?: AbortController;
    signal?: AbortSignal;
    keepTimeoutThroughBody?: boolean;
  },
): Promise<Response> {
  const {
    label,
    timeoutMs = DEFAULT_PROVIDER_REQUEST_TIMEOUT_MS,
    controller = new AbortController(),
    signal: externalSignal,
    keepTimeoutThroughBody = true,
  } = options;
  let timedOut = false;
  let timeoutError: ProviderResponseTimeoutError | undefined;
  let externalAbortListener: (() => void) | undefined;

  if (externalSignal) {
    const abortFromExternal = () => {
      controller.abort(externalSignal.reason);
    };
    if (externalSignal.aborted) {
      abortFromExternal();
    } else {
      externalAbortListener = abortFromExternal;
      externalSignal.addEventListener('abort', abortFromExternal, { once: true });
    }
  }

  let timeout: ReturnType<typeof setTimeout>;

  const cleanup = () => {
    clearTimeout(timeout);
    if (externalSignal && externalAbortListener) {
      externalSignal.removeEventListener('abort', externalAbortListener);
      externalAbortListener = undefined;
    }
  };

  timeout = setTimeout(() => {
    timedOut = true;
    timeoutError = new ProviderResponseTimeoutError(label, timeoutMs);
    controller.abort(timeoutError);
  }, timeoutMs);

  try {
    const response = await fetch(url, {
      ...init,
      signal: controller.signal,
    });

    if (!response.body) {
      cleanup();
      return response;
    }

    if (!keepTimeoutThroughBody) {
      clearTimeout(timeout);
    }

    const reader = response.body.getReader();
    let readerReleased = false;
    const releaseReader = () => {
      if (!readerReleased) {
        reader.releaseLock();
        readerReleased = true;
      }
    };
    const wrappedBody = new ReadableStream<Uint8Array>({
      async pull(streamController) {
        try {
          const result = await reader.read();
          if (result.done) {
            cleanup();
            streamController.close();
            releaseReader();
            return;
          }
          streamController.enqueue(result.value);
        } catch (error) {
          cleanup();
          streamController.error(timedOut ? timeoutError : error);
          releaseReader();
        }
      },
      async cancel(reason) {
        cleanup();
        try {
          await reader.cancel(reason).catch(() => {});
        } finally {
          releaseReader();
        }
      },
    });

    return new Response(wrappedBody, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  } catch (error) {
    cleanup();
    if (timedOut) {
      throw timeoutError;
    }
    throw error;
  }
}

export async function postJsonWithTimeout(
  url: string,
  headers: Record<string, string>,
  body: unknown,
  options: {
    label: string;
    responseLabel: string;
    errorPrefix: string;
    controller: AbortController;
    signal?: AbortSignal;
  },
): Promise<Response> {
  const response = await fetchWithTimeout(
    url,
    {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    },
    {
      label: options.label,
      controller: options.controller,
      signal: options.signal,
      keepTimeoutThroughBody: false,
    },
  );

  if (!response.ok) {
    const errorBody = await readErrorBodyWithTimeout(response, options.controller, options.responseLabel);
    throw new Error(`${options.errorPrefix} (${response.status}): ${errorBody || response.statusText}`);
  }

  return response;
}

export async function readResponseTextWithTimeout(
  response: Response,
  controller: AbortController,
  label: string,
  timeoutMs = DEFAULT_PROVIDER_REQUEST_TIMEOUT_MS,
): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) {
    return '';
  }

  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort();
    void reader.cancel().catch(() => undefined);
  }, timeoutMs);

  try {
    const decoder = new TextDecoder();
    let text = '';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        text += decoder.decode(value, { stream: true });
      }
      if (timedOut) {
        throw new ProviderResponseTimeoutError(label, timeoutMs);
      }
    }

    if (timedOut) {
      throw new ProviderResponseTimeoutError(label, timeoutMs);
    }

    text += decoder.decode();
    return text;
  } catch (error) {
    if (timedOut) {
      throw new ProviderResponseTimeoutError(label, timeoutMs);
    }
    throw error;
  } finally {
    clearTimeout(timeout);
    reader.releaseLock();
  }
}

export async function readErrorBodyWithTimeout(
  response: Response,
  controller: AbortController,
  label: string,
): Promise<string> {
  try {
    return await readResponseTextWithTimeout(response, controller, label);
  } catch (error) {
    if (error instanceof ProviderResponseTimeoutError) {
      throw error;
    }
    return '';
  }
}

export async function fetchModelsJson<T>(url: string, headers: Record<string, string>, label: string): Promise<T> {
  const controller = new AbortController();
  const response = await fetchWithTimeout(
    url,
    { headers },
    {
      label: `${label} request`,
      controller,
      keepTimeoutThroughBody: false,
    },
  );

  if (!response.ok) {
    throw new Error(`Failed to fetch models (${response.status}): ${response.statusText}`);
  }

  return readResponseJsonWithTimeout<T>(response, controller, `${label} response`);
}

export async function readResponseJsonWithTimeout<T>(
  response: Response,
  controller: AbortController,
  label: string,
  timeoutMs = DEFAULT_PROVIDER_REQUEST_TIMEOUT_MS,
): Promise<T> {
  const text = await readResponseTextWithTimeout(response, controller, label, timeoutMs);
  return JSON.parse(text) as T;
}
