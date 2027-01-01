import type {
  ChatMessage,
  Config,
  ProviderStreamChunk,
  StreamingProvider,
  Suggestion,
  StyleProfile,
  TruncationInfo,
} from '../types.js';
import {
  CUSTOM_API_KEY_ENV,
  CUSTOM_PROVIDER_KEY,
  complete,
  completeStream,
  getProviderInfo,
} from '../providers/index.js';
import { resolvePrompts, toSuggestions, NO_SUGGESTIONS_ERROR, truncateDiff, type TemplateVars } from './prompt.js';
import { buildProfile, formatProfile } from '../history/store.js';
import { getBranchName, getLastCommitMessage } from '../git/diff.js';
import { DEFAULT_CHAT_MAX_TOKENS, DEFAULT_CHAT_TEMPERATURE } from '../providers/request.js';

function getApiKeyEnv(config: Config): string | undefined {
  if (config.provider === CUSTOM_PROVIDER_KEY) {
    return CUSTOM_API_KEY_ENV;
  }

  return getProviderInfo(config.provider)?.apiKeyEnv;
}

function providerNeedsApiKey(config: Config): boolean {
  return config.provider === CUSTOM_PROVIDER_KEY || Boolean(getProviderInfo(config.provider)?.needsApiKey);
}

export function resolveApiKey(config: Config): string {
  if (config.apiKey) return config.apiKey;
  const envVar = getApiKeyEnv(config);
  const fromEnv = envVar ? process.env[envVar] : undefined;
  if (getProviderInfo(config.provider)?.fixedEndpoint) return fromEnv?.trim() ?? '';
  if (fromEnv) return fromEnv;
  return '';
}

export function assertApiKeyAvailable(config: Config): string {
  const apiKey = resolveApiKey(config);

  if (!apiKey && providerNeedsApiKey(config)) {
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

function suggestionChatParams(config: Config, messages: ChatMessage[], apiKey: string) {
  return {
    model: config.model,
    messages,
    temperature: SUGGESTION_TEMPERATURE,
    maxTokens: SUGGESTION_MAX_TOKENS,
    apiKey,
  };
}

function reportedTruncation(truncation: TruncationInfo): TruncationInfo | undefined {
  return truncation.wasTruncated ? truncation : undefined;
}

export interface SuggestionOptions extends BaseSuggestionOptions {
  signal?: AbortSignal;
}

export interface SuggestionStreamOptions extends BaseSuggestionOptions {
  provider?: StreamingProvider;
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

  const { systemPrompt, userPrompt } = await buildPromptMessages(config, profile, truncatedDiff, cwdParam);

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

export async function buildPromptMessages(
  config: Config,
  profile: StyleProfile,
  diff: string,
  cwd: string = process.cwd(),
): Promise<{ systemPrompt: string; userPrompt: string; vars: TemplateVars }> {
  const vars: TemplateVars = {
    diff,
    profile: formatProfile(profile),
    branch: getBranchName(cwd),
    message: getLastCommitMessage(cwd),
  };

  const [systemPrompt, userPrompt] = await resolvePrompts(profile, vars, config);
  return { systemPrompt, userPrompt, vars };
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
    ...suggestionChatParams(config, messages, apiKey),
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
    truncation: reportedTruncation(truncation),
  };
}

export type SuggestionStreamEvent = { kind: 'meta'; truncation?: TruncationInfo } | ProviderStreamChunk;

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
    truncation: reportedTruncation(truncation),
  };

  const stream = completeStream(
    config.provider,
    config.baseUrl,
    suggestionChatParams(config, messages, apiKey),
    options.provider,
  );

  yield* stream;
}

export async function testConnection(config: Config): Promise<string> {
  assertModelConfigured(config);
  const apiKey = assertApiKeyAvailable(config);

  const result = await complete(config.provider, config.baseUrl, {
    model: config.model,
    messages: [{ role: 'user', content: 'Reply with exactly the word "ok".' }],
    temperature: 0,
    // FreeAI counts reasoning tokens against the response limit.
    maxTokens: config.provider === 'freeai' ? DEFAULT_CHAT_MAX_TOKENS : 10,
    apiKey,
  });

  return result.model;
}
