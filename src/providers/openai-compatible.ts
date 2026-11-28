import type { ChatParams, ChatResult, Provider, ProviderStreamChunk } from '../types.js';
import {
  DEFAULT_PROVIDER_REQUEST_TIMEOUT_MS,
  ProviderResponseTimeoutError,
  fetchWithTimeout,
  readResponseJsonWithTimeout,
  readResponseTextWithTimeout,
} from './request.js';
import { parseOpenAiSseLine, streamSseResponse, SSE_STREAM_END } from './sse.js';

const MAX_BUFFERED_REASONING_CHARS = 1024 * 1024;
const MAX_SSE_LINE_LENGTH = 1024 * 1024;

function buildOpenAiRequestBody(params: ChatParams, options: { stream?: boolean } = {}): Record<string, unknown> {
  const { model, messages, temperature = 0.7, maxTokens = 1024 } = params;

  const body: Record<string, unknown> = {
    model,
    messages,
    temperature,
    max_tokens: maxTokens,
  };

  if (options.stream) {
    body.stream = true;
  }

  return body;
}

export class OpenAICompatibleProvider implements Provider {
  async complete(params: ChatParams): Promise<ChatResult> {
    const { model, apiKey, baseUrl } = params;
    const controller = new AbortController();

    const url = `${baseUrl.replace(/\/+$/, '')}/chat/completions`;

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (apiKey) {
      headers['Authorization'] = `Bearer ${apiKey}`;
    }

    const response = await fetchWithTimeout(
      url,
      {
        method: 'POST',
        headers,
        body: JSON.stringify(buildOpenAiRequestBody(params)),
      },
      'OpenAI-compatible API request',
      DEFAULT_PROVIDER_REQUEST_TIMEOUT_MS,
      controller,
      params.signal,
      false,
    );

    if (!response.ok) {
      let errorBody = '';
      try {
        errorBody = await readResponseTextWithTimeout(response, controller, 'OpenAI-compatible API response');
      } catch (error) {
        if (error instanceof ProviderResponseTimeoutError) {
          throw error;
        }
      }
      throw new Error(`OpenAI-compatible API error (${response.status}): ${errorBody || response.statusText}`);
    }

    const data = await readResponseJsonWithTimeout<{
      choices?: { message?: { content?: string } }[];
      model?: string;
    }>(response, controller, 'OpenAI-compatible API response');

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
    const { apiKey, baseUrl } = params;
    const controller = new AbortController();

    const url = `${baseUrl.replace(/\/+$/, '')}/chat/completions`;

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (apiKey) {
      headers['Authorization'] = `Bearer ${apiKey}`;
    }

    const response = await fetchWithTimeout(
      url,
      {
        method: 'POST',
        headers,
        body: JSON.stringify(buildOpenAiRequestBody(params, { stream: true })),
      },
      'OpenAI-compatible streaming request',
      DEFAULT_PROVIDER_REQUEST_TIMEOUT_MS,
      controller,
      params.signal,
      false,
    );

    if (!response.ok) {
      let errorBody = '';
      try {
        errorBody = await readResponseTextWithTimeout(response, controller, 'OpenAI-compatible streaming response');
      } catch (error) {
        if (error instanceof ProviderResponseTimeoutError) {
          throw error;
        }
      }
      throw new Error(`OpenAI-compatible API error (${response.status}): ${errorBody || response.statusText}`);
    }

    let reasoning = '';
    let hasVisibleContent = false;

    yield* streamSseResponse(
      response,
      (line) => {
        const parsed = parseOpenAiSseLine(line);
        if (parsed.error) throw new Error(`OpenAI-compatible streaming error: ${parsed.error}`);
        if (parsed.done) return SSE_STREAM_END;
        const chunks: ProviderStreamChunk[] = [];
        if (parsed.model) {
          chunks.push({ kind: 'model', model: parsed.model });
        }
        if (parsed.text) {
          hasVisibleContent = true;
          reasoning = '';
          chunks.push({ kind: 'text', text: parsed.text });
        } else if (parsed.reasoning && !hasVisibleContent) {
          if (reasoning.length + parsed.reasoning.length > MAX_BUFFERED_REASONING_CHARS) {
            throw new Error('OpenAI-compatible reasoning stream exceeded the 1 MiB buffer limit');
          }
          reasoning += parsed.reasoning;
          chunks.push({ kind: 'reasoning', text: parsed.reasoning });
        }
        if (chunks.length > 0) {
          return chunks;
        }
        return null;
      },
      {
        controller,
        timeoutMs: DEFAULT_PROVIDER_REQUEST_TIMEOUT_MS,
        label: 'OpenAI-compatible streaming request',
        maxLineLength: MAX_SSE_LINE_LENGTH,
      },
    );
  }

  async fetchModels(baseUrl: string, apiKey: string): Promise<string[]> {
    const controller = new AbortController();
    const url = `${baseUrl.replace(/\/+$/, '')}/models`;

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (apiKey) {
      headers['Authorization'] = `Bearer ${apiKey}`;
    }

    const response = await fetchWithTimeout(
      url,
      { headers },
      'OpenAI-compatible model request',
      DEFAULT_PROVIDER_REQUEST_TIMEOUT_MS,
      controller,
      undefined,
      false,
    );

    if (!response.ok) {
      throw new Error(`Failed to fetch models (${response.status}): ${response.statusText}`);
    }

    const data = await readResponseJsonWithTimeout<{
      data?: { id: string; object?: string }[];
    }>(response, controller, 'OpenAI-compatible model response');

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
