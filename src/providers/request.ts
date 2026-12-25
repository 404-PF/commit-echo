import type { ChatMessage } from '../types.js';
import { sanitizeModelOutput } from '../utils/sanitize.js';

export const DEFAULT_PROVIDER_REQUEST_TIMEOUT_MS = 30_000;
const MAX_ERROR_BODY_BYTES = 4096;
const MAX_SUCCESS_BODY_BYTES = 10 * 1024 * 1024;
export const DEFAULT_CHAT_TEMPERATURE = 0.7;
export const DEFAULT_CHAT_MAX_TOKENS = 1024;

const OUTPUT_TRUNCATED_ERROR =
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

class ProviderResponseTimeoutError extends Error {
  constructor(label: string, timeoutMs: number) {
    super(`${label} timed out after ${timeoutMs}ms`);
    this.name = 'ProviderResponseTimeoutError';
  }
}

function linkExternalSignal(controller: AbortController, signal: AbortSignal): () => void {
  const abortFromExternal = () => {
    controller.abort(signal.reason);
  };
  if (signal.aborted) {
    abortFromExternal();
    return () => {};
  }
  signal.addEventListener('abort', abortFromExternal, { once: true });
  return () => signal.removeEventListener('abort', abortFromExternal);
}

function wrapBodyWithTimeout(
  body: ReadableStream<Uint8Array>,
  onSettled: () => void,
  getTimeoutError: () => ProviderResponseTimeoutError | undefined,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let readerReleased = false;
  const releaseReader = () => {
    if (!readerReleased) {
      reader.releaseLock();
      readerReleased = true;
    }
  };
  return new ReadableStream<Uint8Array>({
    async pull(streamController) {
      try {
        const result = await reader.read();
        if (result.done) {
          onSettled();
          streamController.close();
          releaseReader();
          return;
        }
        streamController.enqueue(result.value);
      } catch (error) {
        onSettled();
        streamController.error(getTimeoutError() ?? error);
        releaseReader();
      }
    },
    async cancel(reason) {
      onSettled();
      try {
        await reader.cancel(reason).catch(() => {});
      } finally {
        releaseReader();
      }
    },
  });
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
  const detachExternalSignal = externalSignal ? linkExternalSignal(controller, externalSignal) : () => {};

  let timeout: ReturnType<typeof setTimeout>;

  const cleanup = () => {
    clearTimeout(timeout);
    detachExternalSignal();
  };

  timeout = setTimeout(() => {
    timedOut = true;
    timeoutError = new ProviderResponseTimeoutError(label, timeoutMs);
    controller.abort(timeoutError);
  }, timeoutMs);

  try {
    const response = await fetch(url, {
      ...init,
      redirect: 'manual',
      signal: controller.signal,
    });

    if (response.status >= 300 && response.status < 400) {
      cleanup();
      await response.body?.cancel().catch(() => {});
      throw new Error(
        `${label} returned a redirect (${response.status}); redirects are not followed so credentials and prompts are not sent elsewhere. Update the configured base URL to its final address.`,
      );
    }

    if (!response.body) {
      cleanup();
      return response;
    }

    if (!keepTimeoutThroughBody) {
      clearTimeout(timeout);
    }

    const wrappedBody = wrapBodyWithTimeout(response.body, cleanup, () => (timedOut ? timeoutError : undefined));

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
    const errorBody = sanitizeModelOutput(
      await readErrorBodyWithTimeout(response, options.controller, options.responseLabel),
    ).trim();
    throw new Error(`${options.errorPrefix} (${response.status}): ${errorBody || response.statusText}`);
  }

  return response;
}

export async function postProviderChatRequest(options: {
  url: string;
  headers: Record<string, string>;
  body: unknown;
  label: string;
  responseLabel: string;
  errorPrefix: string;
  signal?: AbortSignal;
}): Promise<{ response: Response; controller: AbortController }> {
  const controller = new AbortController();
  const response = await postJsonWithTimeout(options.url, options.headers, options.body, {
    label: options.label,
    responseLabel: options.responseLabel,
    errorPrefix: options.errorPrefix,
    controller,
    signal: options.signal,
  });
  return { response, controller };
}

type ChunkResult = { chunk: Uint8Array; stop: boolean };
type ChunkConsumer = (value: Uint8Array, bytesRead: number) => ChunkResult;

async function readBodyTextWithTimeout(
  response: Response,
  controller: AbortController,
  label: string,
  timeoutMs: number,
  consume: ChunkConsumer,
): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) {
    return '';
  }

  let timedOut = false;
  const timeoutError = () => new ProviderResponseTimeoutError(label, timeoutMs);
  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort();
    void reader.cancel().catch(() => undefined);
  }, timeoutMs);

  try {
    const decoder = new TextDecoder();
    let text = '';
    let bytesRead = 0;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        const { chunk, stop } = consume(value, bytesRead);
        bytesRead += chunk.byteLength;
        text += decoder.decode(chunk, { stream: true });
        if (stop) {
          void reader.cancel().catch(() => undefined);
          break;
        }
      }
      if (timedOut) {
        throw timeoutError();
      }
    }

    if (timedOut) {
      throw timeoutError();
    }

    text += decoder.decode();
    return text;
  } catch (error) {
    void reader.cancel().catch(() => undefined);
    if (timedOut) {
      throw timeoutError();
    }
    throw error;
  } finally {
    clearTimeout(timeout);
    reader.releaseLock();
  }
}

function readTruncatedText(
  response: Response,
  controller: AbortController,
  label: string,
  maxBytes: number,
): Promise<string> {
  return readBodyTextWithTimeout(
    response,
    controller,
    label,
    DEFAULT_PROVIDER_REQUEST_TIMEOUT_MS,
    (value, bytesRead) => {
      const chunk = value.subarray(0, Math.max(0, maxBytes - bytesRead));
      return { chunk, stop: bytesRead + chunk.byteLength >= maxBytes };
    },
  );
}

function readRejectingText(
  response: Response,
  controller: AbortController,
  label: string,
  maxBytes: number,
): Promise<string> {
  return readBodyTextWithTimeout(
    response,
    controller,
    label,
    DEFAULT_PROVIDER_REQUEST_TIMEOUT_MS,
    (value, bytesRead) => {
      if (bytesRead + value.byteLength > maxBytes) {
        throw new Error(`${label} exceeded ${maxBytes} bytes`);
      }
      return { chunk: value, stop: false };
    },
  );
}

async function readErrorBodyWithTimeout(
  response: Response,
  controller: AbortController,
  label: string,
): Promise<string> {
  try {
    return await readTruncatedText(response, controller, label, MAX_ERROR_BODY_BYTES);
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
): Promise<T> {
  const text = await readRejectingText(response, controller, label, MAX_SUCCESS_BODY_BYTES);
  return JSON.parse(text) as T;
}
