import { readFile, writeFile, mkdir, chmod, rename, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import { join } from 'node:path';
import type { Config } from '../types.js';
import { hasErrorCode } from '../utils/errors.js';
import { trimTrailingSlashes } from '../utils/url.js';
import { getProviderInfo } from '../providers/registry.js';

export const DEFAULT_HISTORY_SIZE = 50;
export const DEFAULT_MAX_DIFF_SIZE = 4000;

type StringConfigField =
  | 'provider'
  | 'model'
  | 'baseUrl'
  | 'apiKey'
  | 'systemPromptTemplate'
  | 'userPromptTemplate'
  | 'templatePath';

const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Returns an error message if `value` is not an acceptable base URL, otherwise `undefined`.
 * API keys are sent to the base URL, so plain `http://` is only allowed for loopback hosts (e.g. local Ollama).
 */
export function getBaseUrlError(value: string): string | undefined {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return 'baseUrl must be a valid URL.';
  }
  if (url.protocol === 'https:') return undefined;
  if (url.protocol === 'http:' && LOOPBACK_HOSTNAMES.has(url.hostname)) return undefined;
  return 'baseUrl must use https:// (http:// is only allowed for localhost or 127.0.0.1).';
}

/** Environment variable names for configuration overrides. Keep in sync with `loadConfig()`. */
export const CONFIG_ENV_VARS = [
  'COMMIT_ECHO_PROVIDER',
  'COMMIT_ECHO_MODEL',
  'COMMIT_ECHO_BASE_URL',
  'COMMIT_ECHO_API_KEY',
  'COMMIT_ECHO_HISTORY_SIZE',
  'COMMIT_ECHO_MAX_DIFF_SIZE',
  'COMMIT_ECHO_TEMPLATE_PATH',
] as const;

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
  return {
    ...parsed,
    provider: readStringConfigValue(parsed.provider, 'provider', configPath),
    model: readStringConfigValue(parsed.model, 'model', configPath),
    baseUrl: readStringConfigValue(parsed.baseUrl, 'baseUrl', configPath),
    apiKey: readStringConfigValue(parsed.apiKey, 'apiKey', configPath),
    systemPromptTemplate: readStringConfigValue(parsed.systemPromptTemplate, 'systemPromptTemplate', configPath),
    userPromptTemplate: readStringConfigValue(parsed.userPromptTemplate, 'userPromptTemplate', configPath),
    templatePath: readStringConfigValue(parsed.templatePath, 'templatePath', configPath),
  };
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
export async function secureConfigPermissions(): Promise<void> {
  const targets: [string, number][] = [
    [getConfigDir(), 0o700],
    [getConfigPath(), 0o600],
    [getHistoryPath(), 0o600],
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
  await mkdir(configDir, { recursive: true, mode: 0o700 });
  const chmodConfigDir = chmod(configDir, 0o700);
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
  const baseUrlError = getBaseUrlError(baseUrl);
  if (baseUrlError) {
    throw new Error(`${source} is invalid. ${baseUrlError}`);
  }
}

/** Resolves the final config by layering `COMMIT_ECHO_*` env vars over parsed file values. */
function applyEnvOverrides(parsed: Config): Config {
  const historySize = readPositiveIntegerEnvVar('COMMIT_ECHO_HISTORY_SIZE') ?? parsed.historySize;
  const maxDiffSize = readPositiveIntegerEnvVar('COMMIT_ECHO_MAX_DIFF_SIZE') ?? parsed.maxDiffSize;

  const envProvider = envValue('COMMIT_ECHO_PROVIDER');
  const envBaseUrl = envValue('COMMIT_ECHO_BASE_URL');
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
    validateBaseUrl(baseUrl, envBaseUrl !== undefined ? 'COMMIT_ECHO_BASE_URL' : 'baseUrl in config file');
  }

  return {
    provider: (envProvider ?? parsed.provider ?? '').trim(),
    model: (envValue('COMMIT_ECHO_MODEL') ?? fileValue(parsed.model) ?? '').trim(),
    baseUrl,
    apiKey: (envValue('COMMIT_ECHO_API_KEY') ?? fileCredential(parsed.apiKey))?.trim(),
    historySize,
    maxDiffSize,
    systemPromptTemplate: parsed.systemPromptTemplate,
    userPromptTemplate: parsed.userPromptTemplate,
    templatePath: (envValue('COMMIT_ECHO_TEMPLATE_PATH') ?? parsed.templatePath)?.trim() || undefined,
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
  await writeFile(tmpPath, content, { encoding: 'utf-8', mode: 0o600 });

  try {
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

  await chmod(configPath, 0o600);
  invalidateConfigCache(configPath);
}

export function configExists(): boolean {
  return existsSync(getConfigPath());
}

export async function loadOrPromptConfig(): Promise<Config> {
  if (!configExists()) {
    throw new Error('No configuration found. Run `commit-echo init` to set up your provider and model.');
  }
  return loadConfig();
}
