import { intro, outro } from '@clack/prompts';
import { accessSync, constants, statSync } from 'node:fs';
import { resolve } from 'node:path';
import pc from 'picocolors';
import {
  configExists,
  DEFAULT_HISTORY_SIZE,
  DEFAULT_MAX_DIFF_SIZE,
  getBaseUrlError,
  loadConfig,
  loadRawConfig,
  saveConfig,
} from '../config/store.js';
import { CUSTOM_PROVIDER_KEY, getProviderInfo, getValidProviderKeys } from '../providers/index.js';
import type { Config } from '../types.js';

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

const NUMERIC_CONFIG_KEYS = new Set<ConfigSetKey>(['historySize', 'maxDiffSize']);

function isConfigSetKey(key: string): key is ConfigSetKey {
  return CONFIG_SET_KEYS.includes(key as ConfigSetKey);
}

function normalizeBaseUrl(value: string): string {
  return value.replace(/\/+$/, '');
}

function parseConfigSetValue<K extends ConfigSetKey>(key: K, rawValue: string): ConfigSetValueMap[K] {
  if (key === 'provider') {
    if (rawValue !== CUSTOM_PROVIDER_KEY && !getProviderInfo(rawValue)) {
      throw new Error(`Unknown provider: '${rawValue}'. Valid providers: ${getValidProviderKeys()}`);
    }
    return rawValue as ConfigSetValueMap[K];
  }

  if (key === 'baseUrl') {
    if (!rawValue) {
      return undefined as ConfigSetValueMap[K];
    }

    const baseUrlError = getBaseUrlError(rawValue);
    if (baseUrlError) {
      throw new Error(baseUrlError);
    }
    return normalizeBaseUrl(new URL(rawValue).toString()) as ConfigSetValueMap[K];
  }

  if (key === 'templatePath') {
    if (!rawValue) {
      return undefined as ConfigSetValueMap[K];
    }
    let templateStats;
    try {
      templateStats = statSync(rawValue);
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
        throw new Error(`templatePath does not exist: ${rawValue}`);
      }
      throw new Error(`templatePath is not readable: ${rawValue}`);
    }
    if (!templateStats.isFile()) {
      throw new Error(`templatePath is not a file: ${rawValue}`);
    }
    try {
      accessSync(rawValue, constants.R_OK);
    } catch {
      throw new Error(`templatePath is not readable: ${rawValue}`);
    }
    return resolve(rawValue) as ConfigSetValueMap[K];
  }

  if (!NUMERIC_CONFIG_KEYS.has(key)) {
    return rawValue as ConfigSetValueMap[K];
  }

  const value = Number(rawValue);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${key} must be a positive integer.`);
  }

  return value as ConfigSetValueMap[K];
}

function updateConfigField<K extends ConfigSetKey>(config: Config, key: K, value: ConfigSetValueMap[K]): Config {
  return {
    ...config,
    [key]: value,
  };
}

function applyProviderChange(config: Config, provider: Config['provider']): Config {
  const nextConfig = updateConfigField(config, 'provider', provider);
  if (config.provider === provider) {
    return nextConfig;
  }

  if (provider === CUSTOM_PROVIDER_KEY) {
    return {
      ...nextConfig,
      apiKey: undefined,
    };
  }

  return {
    ...nextConfig,
    baseUrl: undefined,
    apiKey: undefined,
  };
}

function updateConfigFromRawValue(config: Config, key: ConfigSetKey, rawValue: string): Config {
  const updatedConfig =
    key === 'provider'
      ? applyProviderChange(config, parseConfigSetValue('provider', rawValue))
      : updateConfigField(config, key, parseConfigSetValue(key, rawValue));

  // The custom provider requires an endpoint, so validate whenever the update can
  // change the effective endpoint: switching to it, or editing baseUrl while on it.
  // Other config sets on an already-custom provider must not be blocked by a
  // missing or invalid endpoint. The COMMIT_ECHO_BASE_URL override (applied by
  // loadConfig() but not by loadRawConfig()) is folded in, and the effective
  // endpoint is trimmed and validated with the same URL rules as baseUrl.
  const affectsEndpoint = updatedConfig.provider === CUSTOM_PROVIDER_KEY && (key === 'provider' || key === 'baseUrl');
  if (affectsEndpoint) {
    const rawEnvBaseUrl = process.env['COMMIT_ECHO_BASE_URL'];
    const envBaseUrl = rawEnvBaseUrl?.trim();
    // loadConfig() applies the override with ?? before trimming, so an explicitly
    // set blank value wins over the stored endpoint at runtime. Reject it here to
    // match what the running config would actually use.
    if (rawEnvBaseUrl !== undefined && !envBaseUrl) {
      throw new Error(
        'Custom provider requires a configured baseUrl (run `config set baseUrl <url>` or set COMMIT_ECHO_BASE_URL).',
      );
    }
    const effectiveBaseUrl = envBaseUrl || updatedConfig.baseUrl?.trim();
    if (!effectiveBaseUrl) {
      throw new Error(
        'Custom provider requires a configured baseUrl (run `config set baseUrl <url>` or set COMMIT_ECHO_BASE_URL).',
      );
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

/** Build the script-friendly payload used by `commit-echo config --json`. */
function getConfigJsonOutput(config: Config): ConfigJsonOutput {
  return {
    provider: config.provider,
    model: config.model || 'not configured',
    endpoint: resolveEndpoint(config),
    historySize: config.historySize,
    maxDiffSize: config.maxDiffSize,
    apiKey: maskApiKey(config.apiKey),
  };
}

/** Displays the current commit-echo configuration without exposing secret values. */
export async function configCommand(options: ConfigCommandOptions = {}): Promise<void> {
  if (!configExists()) {
    if (options.json) {
      throw new Error('No configuration found. Run commit-echo init first.');
    }
    intro(pc.bold(pc.cyan('commit-echo config')));
    outro(pc.yellow('No configuration found. Run `commit-echo init` first.'));
    return;
  }

  const config = await loadConfig();

  if (options.json) {
    console.log(JSON.stringify(getConfigJsonOutput(config), null, 2));
    return;
  }

  intro(pc.bold(pc.cyan('commit-echo config')));

  console.log(pc.bold('\nCurrent Configuration\n'));
  console.log(`  Provider: ${pc.cyan(formatProvider(config))}`);
  console.log(`  Model: ${pc.cyan(config.model || 'not configured')}`);
  console.log(`  Endpoint: ${pc.dim(resolveEndpoint(config))}`);
  console.log(`  History size: ${pc.bold(String(config.historySize))}`);
  console.log(`  Max diff size: ${pc.bold(String(config.maxDiffSize))}`);
  console.log(
    `  Prompt templates: system ${pc.dim(config.systemPromptTemplate ? 'custom' : 'default')}, user ${pc.dim(config.userPromptTemplate ? 'custom' : 'default')}`,
  );
  console.log(`  API key: ${pc.dim(maskApiKey(config.apiKey))}`);
  console.log();

  outro('Configuration loaded.');
}

/** Updates one persisted configuration value. */
export async function configSetCommand(key: string, value: string): Promise<void> {
  if (!configExists()) {
    intro(pc.bold(pc.cyan('commit-echo config')));
    outro(pc.yellow('No configuration found. Run `commit-echo init` first.'));
    process.exitCode = 1;
    return;
  }

  if (!isConfigSetKey(key)) {
    intro(pc.bold(pc.cyan('commit-echo config')));
    outro(pc.red(`Unknown config key: ${key}. Valid keys: ${CONFIG_SET_KEYS.join(', ')}`));
    process.exitCode = 1;
    return;
  }

  const config = await loadRawConfig();
  const nextConfig: Config = {
    provider: config.provider ?? '',
    model: config.model ?? '',
    baseUrl: config.baseUrl,
    apiKey: config.apiKey,
    historySize: config.historySize ?? DEFAULT_HISTORY_SIZE,
    maxDiffSize: config.maxDiffSize ?? DEFAULT_MAX_DIFF_SIZE,
    systemPromptTemplate: config.systemPromptTemplate,
    userPromptTemplate: config.userPromptTemplate,
    templatePath: config.templatePath,
  };

  let updatedConfig: Config;
  try {
    updatedConfig = updateConfigFromRawValue(nextConfig, key, value);
  } catch (error) {
    intro(pc.bold(pc.cyan('commit-echo config')));
    outro(pc.red(error instanceof Error ? error.message : String(error)));
    process.exitCode = 1;
    return;
  }

  await saveConfig(updatedConfig);

  intro(pc.bold(pc.cyan('commit-echo config')));
  outro(`Updated ${pc.cyan(key)}.`);
}
