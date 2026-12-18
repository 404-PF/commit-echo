import type { ChatMessage, Config, Provider, Suggestion, StyleProfile, TruncationInfo } from '../types.js';
import { CUSTOM_API_KEY_ENV, CUSTOM_PROVIDER_KEY, getProviderInfo } from '../providers/index.js';
import { complete, completeStream } from '../providers/index.js';
import { resolvePrompts, toSuggestions, NO_SUGGESTIONS_ERROR, truncateDiff } from './prompt.js';
import { buildProfile, formatProfile } from '../history/store.js';
import { getBranchName, getLastCommitMessage } from '../git/diff.js';
import { DEFAULT_CHAT_MAX_TOKENS, DEFAULT_CHAT_TEMPERATURE } from '../providers/request.js';

function getApiKeyEnv(config: Config): string | undefined {
  if (config.provider === CUSTOM_PROVIDER_KEY) {
    return CUSTOM_API_KEY_ENV;
  }

  return getProviderInfo(config.provider)?.apiKeyEnv;
}

export function resolveApiKey(config: Config): string {
  if (config.apiKey) return config.apiKey;
  const envVar = getApiKeyEnv(config);
  if (envVar && process.env[envVar]) return process.env[envVar]!;
  return '';
}

export function assertApiKeyAvailable(config: Config): string {
  const apiKey = resolveApiKey(config);
  const info = getProviderInfo(config.provider);
  const needsApiKey = config.provider === CUSTOM_PROVIDER_KEY || info?.needsApiKey;

  if (!apiKey && needsApiKey) {
    const envVar = getApiKeyEnv(config) || 'YOUR_PROVIDER_API_KEY';
    throw new Error(`No API key found. Run commit-echo init to set one, or export ${envVar}.`);
  }

  return apiKey;
}

export function assertModelConfigured(config: Config): void {
  if (!config.model?.trim()) {
    throw new Error(
      'No model configured. Run commit-echo init, pass --model, set COMMIT_ECHO_MODEL, or run `commit-echo config set model <name>`.',
    );
  }
}

const SUGGESTION_TEMPERATURE = DEFAULT_CHAT_TEMPERATURE;
const SUGGESTION_MAX_TOKENS = DEFAULT_CHAT_MAX_TOKENS;

interface BaseSuggestionOptions {
  profile?: StyleProfile;
  apiKey?: string;
  cwd?: string;
}

export interface SuggestionOptions extends BaseSuggestionOptions {
  signal?: AbortSignal;
}

export interface SuggestionStreamOptions extends BaseSuggestionOptions {
  provider?: Provider;
}

async function prepareSuggestionRequest(
  config: Config,
  diff: string,
  options: BaseSuggestionOptions,
): Promise<{
  profile: StyleProfile;
  truncation: TruncationInfo;
  messages: ChatMessage[];
  apiKey: string;
}> {
  const { apiKey: apiKeyParam, cwd: cwdParam = process.cwd() } = options;
  const profile = options.profile ?? (await buildProfile(config.historySize));

  const { diff: truncatedDiff, info: truncation } = truncateDiff(diff, config.maxDiffSize);

  const branch = getBranchName(cwdParam);
  const profileStr = formatProfile(profile);
  const message = getLastCommitMessage(cwdParam);

  const vars = {
    diff: truncatedDiff,
    profile: profileStr,
    branch,
    message,
  };

  const [systemPrompt, userPrompt] = await resolvePrompts(profile, vars, config);

  assertModelConfigured(config);
  const apiKey = apiKeyParam ?? assertApiKeyAvailable(config);

  return {
    profile,
    truncation,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
    apiKey,
  };
}

export async function generateSuggestions(
  config: Config,
  diff: string,
  options: SuggestionOptions = {},
): Promise<{
  suggestions: Suggestion[];
  profile: StyleProfile;
  model: string;
  truncation?: TruncationInfo;
}> {
  const { profile, truncation, messages, apiKey } = await prepareSuggestionRequest(config, diff, options);

  const result = await complete(config.provider, config.baseUrl, {
    model: config.model,
    messages,
    temperature: SUGGESTION_TEMPERATURE,
    maxTokens: SUGGESTION_MAX_TOKENS,
    apiKey,
    signal: options.signal,
  });

  const suggestions = toSuggestions(result.content);

  if (suggestions.length === 0) {
    throw new Error(NO_SUGGESTIONS_ERROR);
  }

  return {
    suggestions,
    profile,
    model: result.model,
    truncation: truncation.wasTruncated ? truncation : undefined,
  };
}

export type SuggestionStreamEvent =
  | { kind: 'meta'; truncation?: TruncationInfo }
  | { kind: 'model'; model: string }
  | { kind: 'reasoning'; text: string }
  | { kind: 'text'; text: string };

/**
 * Stream commit suggestions from the LLM provider.
 * Yields a meta event first (including truncation info), then text chunks.
 * After iteration completes, the caller can parse accumulated text with
 * `parseSuggestions()`.
 */
export async function* generateSuggestionsStream(
  config: Config,
  diff: string,
  options: SuggestionStreamOptions = {},
): AsyncGenerator<SuggestionStreamEvent> {
  const { truncation, messages, apiKey } = await prepareSuggestionRequest(config, diff, options);

  yield {
    kind: 'meta',
    truncation: truncation.wasTruncated ? truncation : undefined,
  };

  const stream = completeStream(
    config.provider,
    config.baseUrl,
    {
      model: config.model,
      messages,
      temperature: SUGGESTION_TEMPERATURE,
      maxTokens: SUGGESTION_MAX_TOKENS,
      apiKey,
    },
    options.provider,
  );

  for await (const chunk of stream) {
    if (chunk.kind === 'model') {
      yield { kind: 'model', model: chunk.model };
      continue;
    }
    if (chunk.kind === 'reasoning') {
      yield { kind: 'reasoning', text: chunk.text };
      continue;
    }
    yield { kind: 'text', text: chunk.text };
  }
}

export async function testConnection(config: Config): Promise<string> {
  assertModelConfigured(config);
  const apiKey = assertApiKeyAvailable(config);

  const result = await complete(config.provider, config.baseUrl, {
    model: config.model,
    messages: [{ role: 'user', content: 'Reply with exactly the word "ok".' }],
    temperature: 0,
    maxTokens: 10,
    apiKey,
  });

  return result.model;
}
