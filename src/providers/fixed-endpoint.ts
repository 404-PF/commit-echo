import type { ChatParams, ChatResult, ProviderInfo, ProviderStreamChunk } from '../types.js';
import { assertProviderEndpoint } from './registry.js';
import { OpenAICompatibleProvider } from './openai-compatible.js';
import { fetchModelsJson, ProviderError } from './request.js';

function isModelEntry(entry: unknown): entry is { id: string; supported_endpoints?: string[] } {
  if (!entry || typeof entry !== 'object' || !('id' in entry) || typeof entry.id !== 'string') return false;
  if (!('supported_endpoints' in entry)) return true;
  const endpoints = entry.supported_endpoints;
  return Array.isArray(endpoints) && endpoints.every((path) => typeof path === 'string');
}

function checkResponse(value: string, key: string, model = false): void {
  if (typeof value !== 'string' || value.includes(key) || (model && /[\x00-\x1f\x7f-\x9f]/.test(value))) {
    throw new Error('Invalid provider response.');
  }
}

function safeError(error: unknown, key: string): never {
  if (error instanceof ProviderError) throw new Error(error.summary);
  if (error instanceof SyntaxError) throw new Error('Provider returned invalid JSON.');
  if (error instanceof Error && !error.message.includes(key)) throw error;
  throw new Error('Provider request failed.');
}

function safePrefixLength(text: string, key: string): number {
  checkResponse(text, key);
  // Only the longest suffix that could begin the key needs to wait for the next delta.
  let end = Math.max(0, text.length - key.length + 1);
  while (end < text.length && !key.startsWith(text.slice(end))) end++;
  return end;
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
      const result = await fetchModelsJson<{ data: unknown }>(
        `${this.info.baseUrl}/models`,
        { Authorization: `Bearer ${apiKey}` },
        this.info.name,
      );
      if (!Array.isArray(result?.data) || !result.data.every(isModelEntry)) {
        throw new Error('Invalid provider response.');
      }
      return result.data
        .filter((m) => !m.supported_endpoints || m.supported_endpoints.includes('/v1/chat/completions'))
        .map((m) => m.id)
        .filter((id) => /^[a-z0-9._:/+-]+$/i.test(id) && !id.includes(apiKey))
        .sort((a, b) => a.localeCompare(b, 'en'));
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
    // The adapter emits reasoning before content. The CLI prints both to the same stream.
    let pending = '';
    let reasoningLength = 0;
    function* release(count: number): Generator<ProviderStreamChunk> {
      const split = Math.min(reasoningLength, count);
      if (split) yield { kind: 'reasoning', text: pending.slice(0, split) };
      if (count > split) yield { kind: 'text', text: pending.slice(split, count) };
      pending = pending.slice(count);
      reasoningLength -= split;
    }

    try {
      for await (const chunk of super.completeStream(params)) {
        if (chunk.kind === 'model') {
          checkResponse(chunk.model, params.apiKey, true);
          yield chunk;
          continue;
        }
        pending += chunk.text;
        if (chunk.kind === 'reasoning') reasoningLength += chunk.text.length;
        yield* release(safePrefixLength(pending, params.apiKey));
      }
      yield* release(pending.length);
    } catch (error) {
      safeError(error, params.apiKey);
    }
  }
}
