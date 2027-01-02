import type { ProviderInfo } from '../types.js';
import { trimTrailingSlashes } from '../utils/url.js';

export const CUSTOM_PROVIDER_KEY = '__custom__';
export const CUSTOM_API_KEY_ENV = 'CUSTOM_API_KEY';

export const BUILTIN_PROVIDERS: ProviderInfo[] = [
  {
    key: 'openai',
    name: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    apiKeyEnv: 'OPENAI_API_KEY',
    website: 'https://openai.com',
    needsApiKey: true,
  },
  {
    key: 'openrouter',
    name: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKeyEnv: 'OPENROUTER_API_KEY',
    website: 'https://openrouter.ai',
    needsApiKey: true,
  },
  {
    key: 'anthropic',
    name: 'Anthropic',
    baseUrl: 'https://api.anthropic.com/v1',
    apiKeyEnv: 'ANTHROPIC_API_KEY',
    website: 'https://anthropic.com',
    needsApiKey: true,
  },
  {
    key: 'google',
    name: 'Google Gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    apiKeyEnv: 'GOOGLE_API_KEY',
    website: 'https://ai.google.dev',
    needsApiKey: true,
  },
  {
    key: 'mistral',
    name: 'Mistral',
    baseUrl: 'https://api.mistral.ai/v1',
    apiKeyEnv: 'MISTRAL_API_KEY',
    website: 'https://mistral.ai',
    needsApiKey: true,
  },
  {
    key: 'groq',
    name: 'Groq',
    baseUrl: 'https://api.groq.com/openai/v1',
    apiKeyEnv: 'GROQ_API_KEY',
    website: 'https://groq.com',
    needsApiKey: true,
  },
  {
    key: 'cohere',
    name: 'Cohere',
    baseUrl: 'https://api.cohere.com/v1',
    apiKeyEnv: 'COHERE_API_KEY',
    website: 'https://cohere.com',
    needsApiKey: true,
  },
  {
    key: 'deepseek',
    name: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    apiKeyEnv: 'DEEPSEEK_API_KEY',
    website: 'https://deepseek.com',
    needsApiKey: true,
  },
  {
    key: 'ollama',
    name: 'Ollama',
    baseUrl: 'http://localhost:11434/v1',
    apiKeyEnv: 'OLLAMA_API_KEY',
    website: 'https://ollama.ai',
    needsApiKey: false,
  },
  {
    key: 'together',
    name: 'Together AI',
    baseUrl: 'https://api.together.xyz/v1',
    apiKeyEnv: 'TOGETHER_API_KEY',
    website: 'https://together.ai',
    needsApiKey: true,
  },
  {
    key: 'fireworks',
    name: 'Fireworks AI',
    baseUrl: 'https://api.fireworks.ai/inference/v1',
    apiKeyEnv: 'FIREWORKS_API_KEY',
    website: 'https://fireworks.ai',
    needsApiKey: true,
  },
  {
    key: 'cheaper-inference',
    name: 'Cheaper Inference',
    baseUrl: 'https://api.cheaperinference.com/v1',
    apiKeyEnv: 'CHEAPER_INFERENCE_API_KEY',
    website: 'https://www.cheaperinference.com',
    needsApiKey: true,
    fixedEndpoint: true,
  },
  {
    key: 'freeai',
    name: 'FreeAI',
    baseUrl: 'https://www.freeai.com/api/v1',
    apiKeyEnv: 'FREEAI_API_KEY',
    website: 'https://www.freeai.com',
    needsApiKey: true,
    fixedEndpoint: true,
  },
  {
    key: 'example',
    name: 'Example (no API key)',
    baseUrl: '',
    apiKeyEnv: '',
    website: '',
    needsApiKey: false,
  },
];

export function getProviderInfo(key: string): ProviderInfo | undefined {
  return BUILTIN_PROVIDERS.find((p) => p.key === key);
}

export function hasConflictingEndpoint(info: ProviderInfo, baseUrl?: string): boolean {
  const url = baseUrl?.trim();
  return Boolean(info.fixedEndpoint && url && trimTrailingSlashes(url) !== info.baseUrl);
}

export function assertProviderEndpoint(info: ProviderInfo | undefined, baseUrl?: string): void {
  if (info && hasConflictingEndpoint(info, baseUrl)) {
    throw new Error(`${info.name} requires ${info.baseUrl}. Clear the base URL override or use a custom provider.`);
  }
}
