import type { ChatParams, ChatResult, Provider, ProviderStreamChunk } from '../types.js';
import {
  assertOutputNotTruncated,
  DEFAULT_CHAT_MAX_TOKENS,
  DEFAULT_CHAT_TEMPERATURE,
  DEFAULT_PROVIDER_REQUEST_TIMEOUT_MS,
  fetchModelsJson,
  postJsonWithTimeout,
  readResponseJsonWithTimeout,
  splitSystemMessages,
} from './request.js';
import { MAX_SSE_LINE_LENGTH, parseAnthropicSseLine, streamSseResponse } from './sse.js';
import { buildEndpoint } from '../utils/url.js';

function buildAnthropicHeaders(apiKey: string): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    'x-api-key': apiKey,
    'anthropic-version': '2023-06-01',
  };
}

function buildAnthropicRequestBody(params: ChatParams, options: { stream?: boolean } = {}): Record<string, unknown> {
  const { model, messages, temperature = DEFAULT_CHAT_TEMPERATURE, maxTokens = DEFAULT_CHAT_MAX_TOKENS } = params;

  const { system, conversation } = splitSystemMessages(messages);

  const body: Record<string, unknown> = {
    model,
    messages: conversation.map((m) => ({
      role: m.role,
      content: m.content,
    })),
    max_tokens: maxTokens,
    temperature,
  };

  if (options.stream) {
    body.stream = true;
  }

  if (system !== undefined) {
    body.system = system;
  }

  return body;
}

async function postMessagesRequest(
  params: ChatParams,
  options: { stream?: boolean; label: string; responseLabel: string },
): Promise<{ response: Response; controller: AbortController }> {
  const { apiKey, baseUrl } = params;
  const controller = new AbortController();
  const url = buildEndpoint(baseUrl, '/messages');

  const response = await postJsonWithTimeout(
    url,
    buildAnthropicHeaders(apiKey),
    buildAnthropicRequestBody(params, { stream: options.stream }),
    {
      label: options.label,
      responseLabel: options.responseLabel,
      errorPrefix: 'Anthropic API error',
      controller,
      signal: params.signal,
    },
  );

  return { response, controller };
}

export class AnthropicProvider implements Provider {
  async complete(params: ChatParams): Promise<ChatResult> {
    const { model } = params;
    const { response, controller } = await postMessagesRequest(params, {
      label: 'Anthropic API request',
      responseLabel: 'Anthropic API response',
    });

    const data = await readResponseJsonWithTimeout<{
      content?: { type: string; text: string }[];
      model?: string;
      stop_reason?: string | null;
    }>(response, controller, 'Anthropic API response');

    assertOutputNotTruncated(data.stop_reason);

    const textContent = data.content?.find((c) => c.type === 'text');
    if (!textContent?.text) {
      throw new Error('Anthropic returned empty response.');
    }

    return {
      content: textContent.text.trim(),
      model: data.model ?? model,
    };
  }

  async *completeStream(params: ChatParams): AsyncIterable<ProviderStreamChunk> {
    const { response, controller } = await postMessagesRequest(params, {
      stream: true,
      label: 'Anthropic streaming request',
      responseLabel: 'Anthropic streaming response',
    });

    const sseState = { currentEvent: '' };
    yield* streamSseResponse(response, (line) => parseAnthropicSseLine(line, sseState), {
      controller,
      timeoutMs: DEFAULT_PROVIDER_REQUEST_TIMEOUT_MS,
      label: 'Anthropic streaming request',
      maxLineLength: MAX_SSE_LINE_LENGTH,
    });
  }

  async fetchModels(baseUrl: string, apiKey: string): Promise<string[]> {
    const ids: string[] = [];
    let afterId: string | undefined;

    do {
      const query = new URLSearchParams({ limit: '1000' });
      if (afterId) query.set('after_id', afterId);

      const data = await fetchModelsJson<{
        data?: { id: string; type?: string }[];
        has_more?: boolean;
        last_id?: string | null;
      }>(buildEndpoint(baseUrl, '/models', query), buildAnthropicHeaders(apiKey), 'Anthropic model');

      if (!data.data || !Array.isArray(data.data)) {
        throw new Error('Unexpected response format when fetching models');
      }

      ids.push(...data.data.filter((m) => !m.type || m.type === 'model').map((m) => m.id));
      const nextAfterId = data.has_more && data.last_id ? data.last_id : undefined;
      if (nextAfterId && nextAfterId === afterId) {
        throw new Error('Model pagination did not advance when fetching models');
      }
      afterId = nextAfterId;
    } while (afterId);

    return [...new Set(ids)].sort((a, b) => a.localeCompare(b));
  }
}
