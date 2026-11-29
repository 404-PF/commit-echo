import type { ChatParams, ChatResult, Provider } from '../types.js';
import {
  assertOutputNotTruncated,
  DEFAULT_PROVIDER_REQUEST_TIMEOUT_MS,
  fetchModelsJson,
  fetchWithTimeout,
  readErrorBodyWithTimeout,
  readResponseJsonWithTimeout,
  splitSystemMessages,
  trimTrailingSlashes,
} from './request.js';

export class CohereProvider implements Provider {
  async complete(params: ChatParams): Promise<ChatResult> {
    const { model, messages, temperature = 0.7, maxTokens = 1024, apiKey, baseUrl } = params;
    const controller = new AbortController();

    const url = `${trimTrailingSlashes(baseUrl)}/chat`;

    const { system, conversation } = splitSystemMessages(messages);

    const chatHistory = conversation.slice(0, -1).map((m) => ({
      role: m.role === 'user' ? 'USER' : 'CHATBOT',
      message: m.content,
    }));

    const lastMessage = conversation.at(-1);

    const body: Record<string, unknown> = {
      model,
      message: lastMessage?.content ?? '',
      chat_history: chatHistory,
      temperature,
      max_tokens: maxTokens,
    };

    if (system !== undefined) {
      body['preamble'] = system;
    }

    const response = await fetchWithTimeout(
      url,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(body),
      },
      {
        label: 'Cohere API request',
        controller,
        signal: params.signal,
        keepTimeoutThroughBody: false,
      },
    );

    if (!response.ok) {
      const errorBody = await readErrorBodyWithTimeout(response, controller, 'Cohere API response');
      throw new Error(`Cohere API error (${response.status}): ${errorBody || response.statusText}`);
    }

    const data = await readResponseJsonWithTimeout<{
      text?: string;
      finish_reason?: string | null;
      meta?: { api_version?: { version?: string } };
    }>(response, controller, 'Cohere API response');

    assertOutputNotTruncated(data.finish_reason);

    if (!data.text) {
      throw new Error('Cohere returned empty response.');
    }

    return {
      content: data.text.trim(),
      model,
    };
  }

  async fetchModels(baseUrl: string, apiKey: string): Promise<string[]> {
    const url = `${trimTrailingSlashes(baseUrl)}/models`;

    const data = await fetchModelsJson<{
      models?: { name?: string; id?: string }[];
    }>(url, { Authorization: `Bearer ${apiKey}` }, 'Cohere model');

    if (!Array.isArray(data.models)) {
      throw new Error('Cohere model response did not include a models array.');
    }

    return data.models
      .map((m) => m.name ?? m.id ?? '')
      .filter(Boolean)
      .sort();
  }
}
