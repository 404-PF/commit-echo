import { intro, outro } from '@clack/prompts';
import { resolve } from 'node:path';
import pc from 'picocolors';
import {
  BASE_URL_ENV_VAR,
  configExists,
  envValue,
  loadConfig,
  loadRawConfigForUpdate,
  NO_CONFIG_JSON_ERROR,
  NO_CONFIG_MESSAGE,
  normalizeBaseUrl,
  parsePositiveInteger,
  saveConfig,
  withConfigDefaults,
} from '../config/store.js';
import { assertKnownProvider, CUSTOM_PROVIDER_KEY, getProviderInfo } from '../providers/index.js';
import { assertProviderEndpoint, hasConflictingEndpoint } from '../providers/registry.js';
import type { Config } from '../types.js';
import { getErrorMessage } from '../utils/errors.js';
import { inspectTemplatePath } from '../llm/prompt.js';

type ConfigCommandOptions = {
  json?: boolean;
};

type ConfigJsonOutput = {
  provider: string;
  model: string;
  endpoint: string;
  historySize: number;
  maxDiffSize: number;
  apiKey: string;
};

export const CONFIG_SET_KEYS = [
  'provider',
  'model',
  'baseUrl',
  'apiKey',
  'historySize',
  'maxDiffSize',
  'systemPromptTemplate',
  'userPromptTemplate',
  'templatePath',
] as const;

type ConfigSetKey = (typeof CONFIG_SET_KEYS)[number];
type ConfigSetValueMap = Pick<Config, ConfigSetKey>;

const CUSTOM_BASE_URL_REQUIRED_MESSAGE = `Custom provider requires a configured baseUrl (run \`config set baseUrl <url>\` or set ${BASE_URL_ENV_VAR}).`;

function isConfigSetKey(key: string): key is ConfigSetKey {
  return CONFIG_SET_KEYS.includes(key as ConfigSetKey);
}

function resolveTemplatePathValue(rawValue: string): string {
  switch (inspectTemplatePath(rawValue)) {
    case 'missing':
      throw new Error(`templatePath does not exist: ${rawValue}`);
    case 'not-file':
      throw new Error(`templatePath is not a file: ${rawValue}`);
    case 'unreadable':
      throw new Error(`templatePath is not readable: ${rawValue}`);
    case 'ok':
      return resolve(rawValue);
  }
}

function emptyAsUnset<T>(parse: (rawValue: string) => T): (rawValue: string) => T | undefined {
  return (rawValue) => (rawValue ? parse(rawValue) : undefined);
}

function positiveIntegerParser(key: ConfigSetKey): (rawValue: string) => number {
  return (rawValue) => {
    const value = parsePositiveInteger(Number(rawValue));
    if (value === undefined) {
      throw new Error(`${key} must be a positive integer.`);
    }
    return value;
  };
}

const CONFIG_SET_PARSERS: { [K in ConfigSetKey]: (rawValue: string) => ConfigSetValueMap[K] } = {
  provider: (rawValue) => {
    assertKnownProvider(rawValue);
    return rawValue as ConfigSetValueMap['provider'];
  },
  model: (rawValue) => rawValue as ConfigSetValueMap['model'],
  baseUrl: emptyAsUnset(normalizeBaseUrl),
  apiKey: (rawValue) => rawValue as ConfigSetValueMap['apiKey'],
  historySize: positiveIntegerParser('historySize') as (rawValue: string) => ConfigSetValueMap['historySize'],
  maxDiffSize: positiveIntegerParser('maxDiffSize') as (rawValue: string) => ConfigSetValueMap['maxDiffSize'],
  systemPromptTemplate: (rawValue) => rawValue as ConfigSetValueMap['systemPromptTemplate'],
  userPromptTemplate: (rawValue) => rawValue as ConfigSetValueMap['userPromptTemplate'],
  templatePath: emptyAsUnset(resolveTemplatePathValue) as (rawValue: string) => ConfigSetValueMap['templatePath'],
};

function parseConfigSetValue<K extends ConfigSetKey>(key: K, rawValue: string): ConfigSetValueMap[K] {
  return CONFIG_SET_PARSERS[key](rawValue);
}

function updateConfigField<K extends ConfigSetKey>(config: Config, key: K, value: ConfigSetValueMap[K]): Config {
  return {
    ...config,
    [key]: value,
  };
}

function applyProviderChange(config: Config, provider: Config['provider']): Config {
  const nextConfig = updateConfigField(config, 'provider', provider);
  if (config.provider.trim() === provider) {
    return nextConfig;
  }

  if (provider === CUSTOM_PROVIDER_KEY) {
    return {
      ...nextConfig,
      model: '',
      apiKey: undefined,
    };
  }

  return {
    ...nextConfig,
    model: '',
    baseUrl: undefined,
    apiKey: undefined,
  };
}

function updateConfigFromRawValue(config: Config, key: ConfigSetKey, rawValue: string): Config {
  const updatedConfig =
    key === 'provider'
      ? applyProviderChange(config, parseConfigSetValue('provider', rawValue))
      : updateConfigField(config, key, parseConfigSetValue(key, rawValue));

  if (key === 'baseUrl' || key === 'provider') {
    const info = getProviderInfo(updatedConfig.provider.trim());
    assertProviderEndpoint(info, updatedConfig.baseUrl);
    assertProviderEndpoint(info, envValue(BASE_URL_ENV_VAR));
    if (key === 'baseUrl' && info && hasConflictingEndpoint(info, config.baseUrl)) {
      return { ...updatedConfig, apiKey: undefined };
    }
  }

  // The custom provider requires an endpoint, so validate whenever the update can
  // change the effective endpoint: switching to it, or editing baseUrl while on it.
  // Other config sets on an already-custom provider must not be blocked by a
  // missing or invalid endpoint. The COMMIT_ECHO_BASE_URL override (applied by
  // loadConfig() but not by loadRawConfig()) is folded in, and the effective
  // endpoint is trimmed and validated with the same URL rules as baseUrl. A blank
  // override is treated as unset, matching loadConfig().
  const affectsEndpoint = updatedConfig.provider === CUSTOM_PROVIDER_KEY && (key === 'provider' || key === 'baseUrl');
  if (affectsEndpoint) {
    const envBaseUrl = envValue(BASE_URL_ENV_VAR);
    const effectiveBaseUrl = envBaseUrl || updatedConfig.baseUrl?.trim();
    if (!effectiveBaseUrl) {
      throw new Error(CUSTOM_BASE_URL_REQUIRED_MESSAGE);
    }
    // On a provider switch the stored value may predate this PR, so validate the
    // effective URL explicitly; an edited baseUrl was already validated by
    // parseConfigSetValue() during the update.
    if (key === 'provider') {
      parseConfigSetValue('baseUrl', effectiveBaseUrl);
    }
  }

  return updatedConfig;
}

/** Masks a stored API key while leaving enough prefix to identify which key is configured. */
export function maskApiKey(apiKey: string | undefined): string {
  if (!apiKey) {
    return 'not stored in config';
  }

  const visibleLength = Math.min(4, Math.floor(apiKey.length / 2));
  return `${apiKey.slice(0, visibleLength)}••••`;
}

/** Returns the saved custom endpoint or the built-in provider endpoint. */
function resolveEndpoint(config: Config): string {
  return config.baseUrl ?? getProviderInfo(config.provider)?.baseUrl ?? 'not configured';
}

/** Converts provider keys into user-facing provider labels for the CLI output. */
function formatProvider(config: Config): string {
  if (config.provider === CUSTOM_PROVIDER_KEY) {
    return 'Custom (OpenAI-compatible)';
  }

  return getProviderInfo(config.provider)?.name ?? config.provider;
}

type ConfigSummary = ConfigJsonOutput & {
  providerLabel: string;
  systemPromptStatus: 'custom' | 'default';
  userPromptStatus: 'custom' | 'default';
};

/** Derives every displayed config value once so text and JSON output stay in sync. */
function getConfigSummary(config: Config): ConfigSummary {
  return {
    provider: config.provider,
    providerLabel: formatProvider(config),
    model: config.model || 'not configured',
    endpoint: resolveEndpoint(config),
    historySize: config.historySize,
    maxDiffSize: config.maxDiffSize,
    apiKey: maskApiKey(config.apiKey),
    systemPromptStatus: config.systemPromptTemplate ? 'custom' : 'default',
    userPromptStatus: config.userPromptTemplate ? 'custom' : 'default',
  };
}

/** Build the script-friendly payload used by `commit-echo config --json`. */
function getConfigJsonOutput(summary: ConfigSummary): ConfigJsonOutput {
  return {
    provider: summary.provider,
    model: summary.model,
    endpoint: summary.endpoint,
    historySize: summary.historySize,
    maxDiffSize: summary.maxDiffSize,
    apiKey: summary.apiKey,
  };
}

/** Prints the missing-config banner, optionally setting the process exit code. */
function reportMissingConfig(exitCode?: number): void {
  intro(pc.bold(pc.cyan('commit-echo config')));
  outro(pc.yellow(NO_CONFIG_MESSAGE));
  if (exitCode !== undefined) {
    process.exitCode = exitCode;
  }
}

/** Prints a failed config set banner and sets a non-zero exit code. */
function reportConfigSetFailure(message: string): void {
  intro(pc.bold(pc.cyan('commit-echo config')));
  outro(pc.red(message));
  process.exitCode = 1;
}

/** Displays the current commit-echo configuration without exposing secret values. */
export async function configCommand(options: ConfigCommandOptions = {}): Promise<void> {
  if (!configExists()) {
    if (options.json) {
      throw new Error(NO_CONFIG_JSON_ERROR);
    }
    reportMissingConfig();
    return;
  }

  const config = await loadConfig();
  const summary = getConfigSummary(config);

  if (options.json) {
    console.log(JSON.stringify(getConfigJsonOutput(summary), null, 2));
    return;
  }

  intro(pc.bold(pc.cyan('commit-echo config')));

  console.log(pc.bold('\nCurrent Configuration\n'));
  console.log(`  Provider: ${pc.cyan(summary.providerLabel)}`);
  console.log(`  Model: ${pc.cyan(summary.model)}`);
  console.log(`  Endpoint: ${pc.dim(summary.endpoint)}`);
  console.log(`  History size: ${pc.bold(String(summary.historySize))}`);
  console.log(`  Max diff size: ${pc.bold(String(summary.maxDiffSize))}`);
  console.log(
    `  Prompt templates: system ${pc.dim(summary.systemPromptStatus)}, user ${pc.dim(summary.userPromptStatus)}`,
  );
  console.log(`  API key: ${pc.dim(summary.apiKey)}`);
  console.log();

  outro('Configuration loaded.');
}

/** Updates one persisted configuration value. */
export async function configSetCommand(key: string, value: string): Promise<void> {
  if (!configExists()) {
    reportMissingConfig(1);
    return;
  }

  if (!isConfigSetKey(key)) {
    reportConfigSetFailure(`Unknown config key: ${key}. Valid keys: ${CONFIG_SET_KEYS.join(', ')}`);
    return;
  }

  const nextConfig = withConfigDefaults(await loadRawConfigForUpdate());

  let updatedConfig: Config;
  try {
    updatedConfig = updateConfigFromRawValue(nextConfig, key, value);
  } catch (error) {
    reportConfigSetFailure(getErrorMessage(error));
    return;
  }

  await saveConfig(updatedConfig);

  intro(pc.bold(pc.cyan('commit-echo config')));
  outro(`Updated ${pc.cyan(key)}.`);
}
