import type { Provider, StreamingProvider, ChatParams, ChatResult, ProviderStreamChunk } from '../types.js';
import { OpenAICompatibleProvider } from './openai-compatible.js';
import { FixedEndpointProvider } from './fixed-endpoint.js';
import { AnthropicProvider } from './anthropic.js';
import { CohereProvider } from './cohere.js';
import { ExampleProvider } from './example.js';
import { BUILTIN_PROVIDERS, CUSTOM_PROVIDER_KEY, getProviderInfo } from './registry.js';

export { BUILTIN_PROVIDERS, CUSTOM_API_KEY_ENV, CUSTOM_PROVIDER_KEY, getProviderInfo } from './registry.js';

function getValidProviderKeys(): string {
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

const PROVIDER_FACTORIES: Record<string, () => Provider> = {
  anthropic: () => new AnthropicProvider(),
  cohere: () => new CohereProvider(),
  example: () => new ExampleProvider(),
};

function resolveBaseUrl(configProvider: string, baseUrlOverride?: string): string {
  const info = getProviderInfo(configProvider);
  if (configProvider === CUSTOM_PROVIDER_KEY) {
    if (baseUrlOverride) return baseUrlOverride;
    throw new Error('Custom provider requires a base URL.');
  }

  if (!info) throw unknownProviderError(configProvider);
  return baseUrlOverride || info.baseUrl;
}

export function createProvider(configProvider: string): Provider {
  assertKnownProvider(configProvider);
  const info = getProviderInfo(configProvider);
  if (info?.fixedEndpoint) return new FixedEndpointProvider(info);
  const factory = PROVIDER_FACTORIES[configProvider];
  return factory ? factory() : new OpenAICompatibleProvider();
}

function isStreamingProvider(provider: Provider): provider is StreamingProvider {
  return typeof provider.completeStream === 'function';
}

export function getStreamingProvider(configProvider: string): StreamingProvider {
  const provider = createProvider(configProvider);
  if (!isStreamingProvider(provider)) {
    throw new Error(`Streaming is not supported for the '${configProvider}' provider. Use non-streaming mode.`);
  }
  return provider;
}

export async function complete(
  configProvider: string,
  baseUrlOverride: string | undefined,
  params: Omit<ChatParams, 'baseUrl'>,
): Promise<ChatResult> {
  const provider = createProvider(configProvider);
  const baseUrl = resolveBaseUrl(configProvider, baseUrlOverride);
  return provider.complete({ ...params, baseUrl });
}

export async function* completeStream(
  configProvider: string,
  baseUrlOverride: string | undefined,
  params: Omit<ChatParams, 'baseUrl'>,
  provider?: StreamingProvider,
): AsyncIterable<ProviderStreamChunk> {
  const streaming = provider ?? getStreamingProvider(configProvider);
  const baseUrl = resolveBaseUrl(configProvider, baseUrlOverride);
  yield* streaming.completeStream({ ...params, baseUrl });
}

export async function fetchModels(
  configProvider: string,
  baseUrlOverride: string | undefined,
  apiKey: string,
): Promise<string[]> {
  const provider = createProvider(configProvider);
  return provider.fetchModels(resolveBaseUrl(configProvider, baseUrlOverride), apiKey);
}
