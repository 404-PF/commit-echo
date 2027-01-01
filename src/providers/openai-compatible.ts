import type { ChatParams, ChatResult, Provider, ProviderStreamChunk } from '../types.js';
import {
  assertOutputNotTruncated,
  DEFAULT_CHAT_MAX_TOKENS,
  DEFAULT_CHAT_TEMPERATURE,
  DEFAULT_PROVIDER_REQUEST_TIMEOUT_MS,
  fetchModelsJson,
  postProviderChatRequest,
  ProviderError,
  readResponseJsonWithTimeout,
} from './request.js';
import {
  getOpenAiErrorMessage,
  MAX_SSE_LINE_LENGTH,
  parseOpenAiSseLine,
  streamSseResponse,
  SSE_STREAM_END,
} from './sse.js';
import { buildEndpoint } from '../utils/url.js';

const MAX_BUFFERED_REASONING_CHARS = 1024 * 1024;

interface OpenAiStreamState {
  hasVisibleContent: boolean;
  bufferedReasoningChars: number;
}

function mapOpenAiStreamLine(line: string, state: OpenAiStreamState): ProviderStreamChunk[] | typeof SSE_STREAM_END {
  const parsed = parseOpenAiSseLine(line);
  if (parsed.error) throw new ProviderError('OpenAI-compatible streaming error', parsed.error);
  if (parsed.done) return SSE_STREAM_END;
  const chunks: ProviderStreamChunk[] = [];
  if (parsed.model) {
    chunks.push({ kind: 'model', model: parsed.model });
  }
  if (parsed.text) {
    state.hasVisibleContent = true;
    state.bufferedReasoningChars = 0;
    chunks.push({ kind: 'text', text: parsed.text });
  } else if (parsed.reasoning && !state.hasVisibleContent) {
    if (state.bufferedReasoningChars + parsed.reasoning.length > MAX_BUFFERED_REASONING_CHARS) {
      throw new Error('OpenAI-compatible reasoning stream exceeded the 1 MiB buffer limit');
    }
    state.bufferedReasoningChars += parsed.reasoning.length;
    chunks.push({ kind: 'reasoning', text: parsed.reasoning });
  }
  return chunks;
}

function buildHeaders(apiKey: string): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (apiKey) {
    headers['Authorization'] = `Bearer ${apiKey}`;
  }
  return headers;
}

interface ChatOptions {
  headers?: Record<string, string>;
  omitTemperature?: boolean;
}

function buildOpenAiRequestBody(
  params: ChatParams,
  options: ChatOptions & { stream?: boolean },
): Record<string, unknown> {
  const { model, messages, temperature = DEFAULT_CHAT_TEMPERATURE, maxTokens = DEFAULT_CHAT_MAX_TOKENS } = params;

  const body: Record<string, unknown> = {
    model,
    messages,
    temperature: options.omitTemperature ? undefined : temperature,
    max_tokens: maxTokens,
  };

  if (options.stream) {
    body.stream = true;
  }

  return body;
}

async function postChatRequest(
  params: ChatParams,
  options: ChatOptions & { stream?: boolean; label: string; responseLabel: string },
): Promise<{ response: Response; controller: AbortController }> {
  const { apiKey, baseUrl } = params;
  return postProviderChatRequest({
    url: buildEndpoint(baseUrl, '/chat/completions'),
    headers: { ...options.headers, ...buildHeaders(apiKey) },
    body: buildOpenAiRequestBody(params, options),
    label: options.label,
    responseLabel: options.responseLabel,
    errorPrefix: 'OpenAI-compatible API error',
    signal: params.signal,
  });
}

export class OpenAICompatibleProvider implements Provider {
  constructor(private readonly chatOptions: ChatOptions = {}) {}

  async complete(params: ChatParams): Promise<ChatResult> {
    const { model } = params;

    const { response, controller } = await postChatRequest(params, {
      ...this.chatOptions,
      label: 'OpenAI-compatible API request',
      responseLabel: 'OpenAI-compatible API response',
    });

    const data = await readResponseJsonWithTimeout<{
      choices?: { message?: { content?: string }; finish_reason?: string | null }[];
      model?: string;
      error?: unknown;
    }>(response, controller, 'OpenAI-compatible API response');

    const errorMessage = getOpenAiErrorMessage(data.error);
    if (errorMessage) {
      throw new ProviderError('OpenAI-compatible API error', errorMessage);
    }

    assertOutputNotTruncated(data.choices?.[0]?.finish_reason);

    const content = data.choices?.[0]?.message?.content;
    if (!content) {
      throw new Error('LLM returned empty response. The model may be unavailable or overloaded.');
    }

    return {
      content: content.trim(),
      model: data.model ?? model,
    };
  }

  async *completeStream(params: ChatParams): AsyncIterable<ProviderStreamChunk> {
    const { response, controller } = await postChatRequest(params, {
      ...this.chatOptions,
      stream: true,
      label: 'OpenAI-compatible streaming request',
      responseLabel: 'OpenAI-compatible streaming response',
    });

    const state: OpenAiStreamState = { hasVisibleContent: false, bufferedReasoningChars: 0 };

    yield* streamSseResponse(response, (line) => mapOpenAiStreamLine(line, state), {
      controller,
      timeoutMs: DEFAULT_PROVIDER_REQUEST_TIMEOUT_MS,
      label: 'OpenAI-compatible streaming request',
      maxLineLength: MAX_SSE_LINE_LENGTH,
    });
  }

  async fetchModels(baseUrl: string, apiKey: string): Promise<string[]> {
    const url = buildEndpoint(baseUrl, '/models');

    const data = await fetchModelsJson<{
      data?: { id: string; object?: string }[];
    }>(url, buildHeaders(apiKey), 'OpenAI-compatible model');

    if (!data.data || !Array.isArray(data.data)) {
      throw new Error('Unexpected response format when fetching models');
    }

    return data.data
      .filter((m) => !m.object || m.object === 'model')
      .map((m) => m.id)
      .filter((id) => !id.startsWith('ft:'))
      .sort();
  }
}
