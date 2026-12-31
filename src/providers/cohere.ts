import type { ChatParams, ChatResult, Provider } from '../types.js';
import {
  assertOutputNotTruncated,
  DEFAULT_CHAT_MAX_TOKENS,
  DEFAULT_CHAT_TEMPERATURE,
  fetchModelsJson,
  postProviderChatRequest,
  readResponseJsonWithTimeout,
  splitSystemMessages,
} from './request.js';
import { buildEndpoint } from '../utils/url.js';

const MAX_MODEL_PAGES = 100;

export class CohereProvider implements Provider {
  async complete(params: ChatParams): Promise<ChatResult> {
    const {
      model,
      messages,
      temperature = DEFAULT_CHAT_TEMPERATURE,
      maxTokens = DEFAULT_CHAT_MAX_TOKENS,
      apiKey,
      baseUrl,
    } = params;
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

    const { response, controller } = await postProviderChatRequest({
      url: buildEndpoint(baseUrl, '/chat'),
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body,
      label: 'Cohere API request',
      responseLabel: 'Cohere API response',
      errorPrefix: 'Cohere API error',
      signal: params.signal,
    });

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
    const names: string[] = [];
    const seenCursors = new Set<string>();
    let pageToken: string | undefined;
    let pages = 0;

    do {
      if (++pages > MAX_MODEL_PAGES) {
        throw new Error('Model pagination exceeded the maximum page count when fetching models');
      }
      const query = new URLSearchParams({ page_size: '1000' });
      if (pageToken) query.set('page_token', pageToken);

      const data = await fetchModelsJson<{
        models?: { name?: string; id?: string }[];
        next_page_token?: string | null;
      }>(buildEndpoint(baseUrl, '/models', query), { Authorization: `Bearer ${apiKey}` }, 'Cohere model');

      if (!Array.isArray(data.models)) {
        throw new Error('Cohere model response did not include a models array.');
      }

      names.push(...data.models.map((m) => m.name ?? m.id ?? '').filter(Boolean));
      const nextPageToken = data.next_page_token || undefined;
      if (nextPageToken) {
        if (seenCursors.has(nextPageToken)) {
          throw new Error('Model pagination cycled when fetching models');
        }
        seenCursors.add(nextPageToken);
      }
      pageToken = nextPageToken;
    } while (pageToken);

    return [...new Set(names)].sort((a, b) => a.localeCompare(b));
  }
}
