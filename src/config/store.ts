import { readFile, writeFile, mkdir, chmod, rename, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import { join } from 'node:path';
import type { Config } from '../types.js';
import { hasErrorCode } from '../utils/errors.js';
import { trimTrailingSlashes } from '../utils/url.js';
import { assertProviderEndpoint, getProviderInfo } from '../providers/registry.js';

export const PRIVATE_DIR_MODE = 0o700;
export const PRIVATE_FILE_MODE = 0o600;

export const DEFAULT_HISTORY_SIZE = 50;
export const DEFAULT_MAX_DIFF_SIZE = 4000;

const STRING_CONFIG_FIELDS = [
  'provider',
  'model',
  'baseUrl',
  'apiKey',
  'systemPromptTemplate',
  'userPromptTemplate',
  'templatePath',
] as const;

type StringConfigField = (typeof STRING_CONFIG_FIELDS)[number];

const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

function parseBaseUrl(value: string): { url?: URL; error?: string } {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return { error: 'baseUrl must be a valid URL.' };
  }
  if (url.protocol === 'https:') return { url };
  if (url.protocol === 'http:' && LOOPBACK_HOSTNAMES.has(url.hostname)) return { url };
  return { error: 'baseUrl must use https:// (http:// is only allowed for localhost or 127.0.0.1).' };
}

/**
 * Returns an error message if `value` is not an acceptable base URL, otherwise `undefined`.
 * API keys are sent to the base URL, so plain `http://` is only allowed for loopback hosts (e.g. local Ollama).
 */
export function getBaseUrlError(value: string): string | undefined {
  return parseBaseUrl(value).error;
}

function parseBaseUrlOrThrow(value: string, prefix: string): string {
  const { url, error } = parseBaseUrl(value);
  if (!url) {
    throw new Error(`${prefix}${error}`);
  }
  const serialized = url.toString();
  const suffix = `${url.search}${url.hash}`;
  return `${trimTrailingSlashes(serialized.slice(0, serialized.length - suffix.length))}${suffix}`;
}

/** Validates a base URL and returns its normalized form without trailing slashes. Throws if invalid. */
export function normalizeBaseUrl(value: string): string {
  return parseBaseUrlOrThrow(value, '');
}

const ENV_VARS = {
  provider: 'COMMIT_ECHO_PROVIDER',
  model: 'COMMIT_ECHO_MODEL',
  baseUrl: 'COMMIT_ECHO_BASE_URL',
  apiKey: 'COMMIT_ECHO_API_KEY',
  historySize: 'COMMIT_ECHO_HISTORY_SIZE',
  maxDiffSize: 'COMMIT_ECHO_MAX_DIFF_SIZE',
  templatePath: 'COMMIT_ECHO_TEMPLATE_PATH',
} as const;

export const BASE_URL_ENV_VAR = ENV_VARS.baseUrl;

/**
 * Returns the value if it is a positive integer number, otherwise undefined.
 * Callers convert strings (env vars, CLI input) before calling.
 */
export function parsePositiveInteger(raw: unknown): number | undefined {
  return typeof raw === 'number' && Number.isInteger(raw) && raw > 0 ? raw : undefined;
}

/**
 * Read an environment variable as a trimmed string.
 * Empty or whitespace-only values (e.g. unset CI secrets exported as "") are treated as unset.
 */
export function envValue(name: string): string | undefined {
  return process.env[name]?.trim() || undefined;
}

/**
 * Read a positive integer from an environment variable.
 * Returns the parsed integer if valid, undefined if unset, or throws if invalid.
 */
function readPositiveIntegerEnvVar(envVar: string): number | undefined {
  const raw = envValue(envVar);
  if (raw === undefined) return undefined;

  const parsed = parsePositiveInteger(Number(raw));
  if (parsed === undefined) {
    throw new Error(`Invalid ${envVar} environment variable. Expected a positive integer, got: ${raw}`);
  }
  return parsed;
}

// Missing size settings stay undefined (callers apply defaults); malformed explicit values are rejected
// so runtime prompt and diff paths never receive unsafe limits.
function readPositiveIntegerConfigValue(
  value: unknown,
  name: 'historySize' | 'maxDiffSize',
  configPath: string,
): number | undefined {
  if (value === undefined) return undefined;
  const parsed = parsePositiveInteger(value);
  if (parsed === undefined) {
    throw new Error(`Invalid ${name} in config file: ${configPath}. Expected a positive integer.`);
  }
  return parsed;
}

function readStringConfigValue(value: unknown, name: StringConfigField, configPath: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw new Error(`Invalid ${name} in config file: ${configPath}. Expected a string.`);
  }
  return value;
}

export function getConfigDir(): string {
  const home = homedir();
  const os = platform();

  if (os === 'win32') {
    const appData = process.env['APPDATA'];
    if (appData) return join(appData, 'commit-echo');
  } else if (os === 'darwin') {
    return join(home, 'Library', 'Application Support', 'commit-echo');
  }

  const xdg = process.env['XDG_CONFIG_HOME'];
  if (xdg) return join(xdg, 'commit-echo');

  return join(home, '.config', 'commit-echo');
}

export function getConfigPath(): string {
  return join(getConfigDir(), 'config.json');
}

export function getHistoryPath(): string {
  return join(getConfigDir(), 'history.jsonl');
}

async function readConfigFile(): Promise<Partial<Config>> {
  const configPath = getConfigPath();
  const raw = await readFile(configPath, 'utf-8');

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new Error(
        `Invalid JSON in config file: ${configPath}. Fix the JSON syntax or run \`commit-echo init\` to recreate it.`,
        { cause: error },
      );
    }
    throw error;
  }

  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(
      `Invalid JSON in config file: ${configPath}. Expected a JSON object. Run \`commit-echo init\` to recreate it.`,
    );
  }
  return parsed as Partial<Config>;
}

function normalizeStringConfigFields(parsed: Partial<Config>, configPath: string): Partial<Config> {
  const normalized: Partial<Config> = { ...parsed };
  for (const field of STRING_CONFIG_FIELDS) {
    normalized[field] = readStringConfigValue(parsed[field], field, configPath);
  }
  return normalized;
}

export async function loadRawConfig(): Promise<Partial<Config>> {
  const configPath = getConfigPath();
  const parsed = await readConfigFile();
  return {
    ...normalizeStringConfigFields(parsed, configPath),
    historySize: readPositiveIntegerConfigValue(parsed.historySize, 'historySize', configPath),
    maxDiffSize: readPositiveIntegerConfigValue(parsed.maxDiffSize, 'maxDiffSize', configPath),
  };
}

/**
 * Loads the file for `config set`. Numeric fields are returned as stored, even if invalid,
 * so an unrelated key can be updated and a malformed `historySize`/`maxDiffSize` can be repaired.
 */
export async function loadRawConfigForUpdate(): Promise<Partial<Config>> {
  const parsed = await readConfigFile();
  return normalizeStringConfigFields(parsed, getConfigPath());
}

const configCache = new Map<string, Promise<Config>>();

/**
 * Clear cached config so the next loadConfig() reads from disk again.
 * When a path is given, only that path's entry is cleared; otherwise the
 * entire process-lifetime cache is cleared.
 */
export function invalidateConfigCache(configPath?: string): void {
  if (configPath) {
    configCache.delete(configPath);
  } else {
    configCache.clear();
  }
}

/**
 * Best-effort tightening of permissions on an existing config directory and
 * file. Upgrades from releases that wrote `config.json` as world-readable
 * (e.g. 0644) keep those lax permissions until the file is rewritten, so the
 * stored API key stays readable by other local users on the normal read path.
 * Calling this from the load path migrates existing installations. Failures are
 * ignored because chmod is unsupported or a no-op on some platforms (e.g.
 * Windows) and must never break config loading.
 */
async function secureConfigPermissions(): Promise<void> {
  const targets: [string, number][] = [
    [getConfigDir(), PRIVATE_DIR_MODE],
    [getConfigPath(), PRIVATE_FILE_MODE],
    [getHistoryPath(), PRIVATE_FILE_MODE],
  ];
  for (const [path, mode] of targets) {
    // best-effort; ignore unsupported platforms, ownership errors, or a missing file
    await chmod(path, mode).catch(() => {});
  }
}

/**
 * Creates the config directory with 0700 permissions and tightens it if it already exists.
 * By default chmod errors propagate; pass `ignoreChmodErrors` for best-effort callers.
 */
export async function ensureConfigDir({
  ignoreChmodErrors = false,
}: { ignoreChmodErrors?: boolean } = {}): Promise<void> {
  const configDir = getConfigDir();
  await mkdir(configDir, { recursive: true, mode: PRIVATE_DIR_MODE });
  const chmodConfigDir = chmod(configDir, PRIVATE_DIR_MODE);
  await (ignoreChmodErrors ? chmodConfigDir.catch(() => {}) : chmodConfigDir);
}

/** Applies the default values for missing config fields. Does not trim or read env vars. */
export function withConfigDefaults(raw: Partial<Config>): Config {
  return {
    provider: raw.provider ?? '',
    model: raw.model ?? '',
    baseUrl: raw.baseUrl,
    apiKey: raw.apiKey,
    historySize: raw.historySize ?? DEFAULT_HISTORY_SIZE,
    maxDiffSize: raw.maxDiffSize ?? DEFAULT_MAX_DIFF_SIZE,
    systemPromptTemplate: raw.systemPromptTemplate,
    userPromptTemplate: raw.userPromptTemplate,
    templatePath: raw.templatePath,
  };
}

function validateBaseUrl(baseUrl: string, source: string): void {
  parseBaseUrlOrThrow(baseUrl, `${source} is invalid. `);
}

/** Resolves the final config by layering `COMMIT_ECHO_*` env vars over parsed file values. */
function applyEnvOverrides(parsed: Config): Config {
  const historySize = readPositiveIntegerEnvVar(ENV_VARS.historySize) ?? parsed.historySize;
  const maxDiffSize = readPositiveIntegerEnvVar(ENV_VARS.maxDiffSize) ?? parsed.maxDiffSize;

  const envProvider = envValue(ENV_VARS.provider);
  const provider = (envProvider ?? parsed.provider ?? '').trim();
  const info = getProviderInfo(provider);
  const envBaseUrl = envValue(ENV_VARS.baseUrl);
  // File-stored credentials and endpoints belong to the file's provider and endpoint; don't leak them to an overridden one.
  const providerOverridden = envProvider !== undefined && envProvider !== (parsed.provider ?? '').trim();
  const storedEndpoint = trimTrailingSlashes(
    parsed.baseUrl?.trim() || getProviderInfo((parsed.provider ?? '').trim())?.baseUrl || '',
  );
  const endpointOverridden = envBaseUrl !== undefined && trimTrailingSlashes(envBaseUrl.trim()) !== storedEndpoint;
  const fileValue = <T>(value: T): T | undefined => (providerOverridden ? undefined : value);
  const fileCredential = <T>(value: T): T | undefined => (providerOverridden || endpointOverridden ? undefined : value);

  const baseUrl = (envBaseUrl ?? fileValue(parsed.baseUrl))?.trim();
  if (baseUrl) {
    validateBaseUrl(baseUrl, envBaseUrl !== undefined ? ENV_VARS.baseUrl : 'baseUrl in config file');
    assertProviderEndpoint(info, baseUrl);
  }

  return {
    provider,
    model: (envValue(ENV_VARS.model) ?? fileValue(parsed.model) ?? '').trim(),
    baseUrl,
    apiKey: ((info?.fixedEndpoint ? undefined : envValue(ENV_VARS.apiKey)) ?? fileCredential(parsed.apiKey))?.trim(),
    historySize,
    maxDiffSize,
    systemPromptTemplate: parsed.systemPromptTemplate,
    userPromptTemplate: parsed.userPromptTemplate,
    templatePath: (envValue(ENV_VARS.templatePath) ?? parsed.templatePath)?.trim() || undefined,
  };
}

export function loadConfig(): Promise<Config> {
  const configPath = getConfigPath();

  // Migrate permissions on the read path so pre-existing lax configs are
  // hardened even when the file is never rewritten (e.g. `suggest`). Best-effort
  // and fire-and-forget so config caching below stays synchronous.
  secureConfigPermissions().catch(() => {});

  const cached = configCache.get(configPath);
  if (cached) return cached;

  // Create the load promise synchronously and cache it before any await, so
  // concurrent callers share a single in-flight load instead of each reading
  // the file. The promise is set here once; a later invalidateConfigCache()
  // removes it and cannot be re-populated by a stale completed load, since we
  // never re-insert the resolved value after awaiting.
  const loadPromise = (async (): Promise<Config> => {
    const parsed = withConfigDefaults(await loadRawConfig());
    return applyEnvOverrides(parsed);
  })();

  configCache.set(configPath, loadPromise);

  // If the load fails, drop the rejected promise so a retry re-reads the file.
  loadPromise.catch(() => {
    if (configCache.get(configPath) === loadPromise) {
      configCache.delete(configPath);
    }
  });

  return loadPromise;
}

export async function saveConfig(config: Config): Promise<void> {
  await ensureConfigDir();

  const configPath = getConfigPath();
  const content = JSON.stringify(config, null, 2);

  // Write to a fresh temp file with restrictive permissions, then atomically
  // replace the target. Reusing a pre-existing world-readable inode (e.g. a
  // 0644 config.json from an older release) would briefly expose the new API
  // key before the later chmod, so the secret is never written in place.
  const tmpPath = `${configPath}.${process.pid}.tmp`;
  try {
    await writeFile(tmpPath, content, { encoding: 'utf-8', mode: PRIVATE_FILE_MODE });
    try {
      await rename(tmpPath, configPath);
    } catch (error) {
      if (hasErrorCode(error, 'EEXIST')) {
        // Windows cannot rename over an existing file. Fall back to a
        // non-atomic replace; permissions are still enforced by the chmod below.
        await rm(configPath, { force: true });
        await rename(tmpPath, configPath);
      } else {
        throw error;
      }
    }
  } finally {
    await rm(tmpPath, { force: true });
  }

  await chmod(configPath, PRIVATE_FILE_MODE);
  invalidateConfigCache(configPath);
}

export const NO_CONFIG_MESSAGE = 'No configuration found. Run `commit-echo init` first.';
export const NO_CONFIG_SETUP_MESSAGE =
  'No configuration found. Run `commit-echo init` to set up your provider and model.';
export const NO_CONFIG_JSON_ERROR = 'No configuration found. Run commit-echo init first.';

export function configExists(): boolean {
  return existsSync(getConfigPath());
}
