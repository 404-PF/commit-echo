import type { ChatParams, ChatResult, Provider, ProviderStreamChunk } from '../types.js';
import {
  DEFAULT_PROVIDER_REQUEST_TIMEOUT_MS,
  ProviderResponseTimeoutError,
  fetchWithTimeout,
  readResponseJsonWithTimeout,
  readResponseTextWithTimeout,
} from './request.js';
import { parseAnthropicSseLine, streamSseResponse } from './sse.js';

function buildAnthropicRequestBody(params: ChatParams, options: { stream?: boolean } = {}): Record<string, unknown> {
  const { model, messages, temperature = 0.7, maxTokens = 1024 } = params;

  const systemMessages = messages.filter((m) => m.role === 'system');
  const nonSystemMessages = messages.filter((m) => m.role !== 'system');

  const body: Record<string, unknown> = {
    model,
    messages: nonSystemMessages.map((m) => ({
      role: m.role,
      content: m.content,
    })),
    max_tokens: maxTokens,
    temperature,
  };

  if (options.stream) {
    body.stream = true;
  }

  if (systemMessages.length > 0) {
    body.system = systemMessages.map((m) => m.content).join('\n');
  }

  return body;
}

export class AnthropicProvider implements Provider {
  async complete(params: ChatParams): Promise<ChatResult> {
    const { model, apiKey, baseUrl } = params;
    const controller = new AbortController();

    const url = `${baseUrl.replace(/\/+$/, '')}/messages`;
    const body = buildAnthropicRequestBody(params);

    const response = await fetchWithTimeout(
      url,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify(body),
      },
      'Anthropic API request',
      DEFAULT_PROVIDER_REQUEST_TIMEOUT_MS,
      controller,
      params.signal,
      false,
    );

    if (!response.ok) {
      let errorBody = '';
      try {
        errorBody = await readResponseTextWithTimeout(response, controller, 'Anthropic API response');
      } catch (error) {
        if (error instanceof ProviderResponseTimeoutError) {
          throw error;
        }
      }
      throw new Error(`Anthropic API error (${response.status}): ${errorBody || response.statusText}`);
    }

    const data = await readResponseJsonWithTimeout<{
      content?: { type: string; text: string }[];
      model?: string;
    }>(response, controller, 'Anthropic API response');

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
    const { apiKey, baseUrl } = params;
    const controller = new AbortController();

    const url = `${baseUrl.replace(/\/+$/, '')}/messages`;
    const body = buildAnthropicRequestBody(params, { stream: true });

    const response = await fetchWithTimeout(
      url,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify(body),
      },
      'Anthropic streaming request',
      DEFAULT_PROVIDER_REQUEST_TIMEOUT_MS,
      controller,
      params.signal,
      false,
    );

    if (!response.ok) {
      const errorBody = await response.text().catch(() => '');
      throw new Error(`Anthropic API error (${response.status}): ${errorBody || response.statusText}`);
    }

    const sseState = { currentEvent: '' };
    yield* streamSseResponse(response, (line) => parseAnthropicSseLine(line, sseState), {
      controller,
      timeoutMs: DEFAULT_PROVIDER_REQUEST_TIMEOUT_MS,
      label: 'Anthropic streaming request',
    });
  }

  async fetchModels(baseUrl: string, apiKey: string): Promise<string[]> {
    const base = baseUrl.replace(/\/+$/, '');
    const ids: string[] = [];
    let afterId: string | undefined;

    do {
      const query = new URLSearchParams({ limit: '1000' });
      if (afterId) query.set('after_id', afterId);

      const controller = new AbortController();
      const response = await fetchWithTimeout(
        `${base}/models?${query.toString()}`,
        {
          headers: {
            'x-api-key': apiKey,
            'anthropic-version': '2023-06-01',
          },
        },
        'Anthropic model request',
        DEFAULT_PROVIDER_REQUEST_TIMEOUT_MS,
        controller,
        undefined,
        false,
      );

      if (!response.ok) {
        throw new Error(`Failed to fetch models (${response.status}): ${response.statusText}`);
      }

      const data = await readResponseJsonWithTimeout<{
        data?: { id: string; type?: string }[];
        has_more?: boolean;
        last_id?: string | null;
      }>(response, controller, 'Anthropic model response');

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
