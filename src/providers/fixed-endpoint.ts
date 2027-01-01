import type { ChatParams, ChatResult, ProviderInfo, ProviderStreamChunk } from '../types.js';
import { assertProviderEndpoint } from './registry.js';
import { OpenAICompatibleProvider } from './openai-compatible.js';
import { fetchModelsJson } from './request.js';

function checkResponse(value: string, key: string, model = false): void {
  if (typeof value !== 'string' || value.includes(key) || (model && /[\x00-\x1f\x7f-\x9f]/.test(value))) {
    throw new Error('Invalid provider response.');
  }
}

function safeError(error: unknown, key: string): never {
  if (error instanceof Error && !error.message.includes(key)) throw error;
  throw new Error('Provider request failed.');
}

export class FixedEndpointProvider extends OpenAICompatibleProvider {
  constructor(private readonly info: ProviderInfo) {
    super({
      headers: info.key === 'cheaper-inference' ? { 'x-ci-model-lock': '1' } : undefined,
      omitTemperature: info.key === 'freeai',
    });
  }

  private checkRequest(baseUrl: string, apiKey: string): void {
    assertProviderEndpoint(this.info, baseUrl);
    if (!apiKey.trim()) throw new Error(`No API key found. Set ${this.info.apiKeyEnv}.`);
  }

  override async fetchModels(baseUrl: string, apiKey: string): Promise<string[]> {
    this.checkRequest(baseUrl, apiKey);
    try {
      const { data } = await fetchModelsJson<{ data: { id: string; supported_endpoints?: string[] }[] }>(
        `${this.info.baseUrl}/models`,
        { Authorization: `Bearer ${apiKey}` },
        this.info.name,
      );
      return data
        .filter((m) => !m.supported_endpoints || m.supported_endpoints.includes('/v1/chat/completions'))
        .map((m) => m.id)
        .filter((id) => typeof id === 'string' && /^[a-z0-9._:/+-]+$/i.test(id) && !id.includes(apiKey))
        .sort();
    } catch (error) {
      safeError(error, apiKey);
    }
  }

  override async complete(params: ChatParams): Promise<ChatResult> {
    this.checkRequest(params.baseUrl, params.apiKey);
    try {
      const result = await super.complete(params);
      checkResponse(result.content, params.apiKey);
      checkResponse(result.model, params.apiKey, true);
      return result;
    } catch (error) {
      safeError(error, params.apiKey);
    }
  }

  override async *completeStream(params: ChatParams): AsyncIterable<ProviderStreamChunk> {
    this.checkRequest(params.baseUrl, params.apiKey);
    try {
      for await (const chunk of super.completeStream(params)) {
        if (chunk.kind === 'model') checkResponse(chunk.model, params.apiKey, true);
        else checkResponse(chunk.text, params.apiKey);
        yield chunk;
      }
    } catch (error) {
      safeError(error, params.apiKey);
    }
  }
}
