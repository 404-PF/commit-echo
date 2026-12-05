import type { Provider, ChatParams, ChatResult, ProviderStreamChunk } from '../types.js';
import { OpenAICompatibleProvider } from './openai-compatible.js';
import { AnthropicProvider } from './anthropic.js';
import { CohereProvider } from './cohere.js';
import { ExampleProvider } from './example.js';
import { BUILTIN_PROVIDERS, CUSTOM_PROVIDER_KEY, getProviderInfo } from './registry.js';

export {
  BUILTIN_PROVIDERS,
  CUSTOM_API_KEY_ENV,
  CUSTOM_PROVIDER_KEY,
  getProviderInfo,
  getProviderNames,
} from './registry.js';

export function getValidProviderKeys(): string {
  return [...BUILTIN_PROVIDERS.map((provider) => provider.key), CUSTOM_PROVIDER_KEY].join(', ');
}

function unknownProviderError(configProvider: string): Error {
  return new Error(`Unknown provider: '${configProvider}'. Valid providers: ${getValidProviderKeys()}`);
}

export function assertKnownProvider(configProvider: string): void {
  if (configProvider !== CUSTOM_PROVIDER_KEY && !getProviderInfo(configProvider)) {
    throw unknownProviderError(configProvider);
  }
}

function resolveBaseUrl(configProvider: string, baseUrlOverride?: string): string {
  if (configProvider === CUSTOM_PROVIDER_KEY) {
    if (baseUrlOverride) return baseUrlOverride;
    throw new Error('Custom provider requires a base URL.');
  }

  const info = getProviderInfo(configProvider);
  if (!info) throw unknownProviderError(configProvider);
  return baseUrlOverride || info.baseUrl;
}

function resolveProvider(
  configProvider: string,
  baseUrlOverride: string | undefined,
  provider?: Provider,
): { provider: Provider; baseUrl: string } {
  const resolved = provider ?? createProvider(configProvider);
  return { provider: resolved, baseUrl: resolveBaseUrl(configProvider, baseUrlOverride) };
}

export function createProvider(configProvider: string): Provider {
  assertKnownProvider(configProvider);
  if (configProvider === 'anthropic') return new AnthropicProvider();
  if (configProvider === 'cohere') return new CohereProvider();
  if (configProvider === 'example') return new ExampleProvider();
  return new OpenAICompatibleProvider();
}

export function getStreamingProvider(configProvider: string): Provider {
  const provider = createProvider(configProvider);
  if (!provider.completeStream) {
    throw new Error(`Streaming is not supported for the '${configProvider}' provider. Use non-streaming mode.`);
  }
  return provider;
}

export async function complete(
  configProvider: string,
  baseUrlOverride: string | undefined,
  params: Omit<ChatParams, 'baseUrl'>,
): Promise<ChatResult> {
  const resolved = resolveProvider(configProvider, baseUrlOverride);
  return resolved.provider.complete({ ...params, baseUrl: resolved.baseUrl });
}

export async function* completeStream(
  configProvider: string,
  baseUrlOverride: string | undefined,
  params: Omit<ChatParams, 'baseUrl'>,
  provider?: Provider,
): AsyncIterable<ProviderStreamChunk> {
  const resolved = resolveProvider(configProvider, baseUrlOverride, provider ?? getStreamingProvider(configProvider));
  yield* resolved.provider.completeStream!({ ...params, baseUrl: resolved.baseUrl });
}

export async function fetchModels(
  configProvider: string,
  baseUrlOverride: string | undefined,
  apiKey: string,
): Promise<string[]> {
  const resolved = resolveProvider(configProvider, baseUrlOverride);
  return resolved.provider.fetchModels(resolved.baseUrl, apiKey);
}
