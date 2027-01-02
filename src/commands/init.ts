import { intro, outro, select, text, confirm, password, spinner, isCancel, note } from '@clack/prompts';
import { resolve } from 'node:path';
import pc from 'picocolors';
import {
  BUILTIN_PROVIDERS,
  CUSTOM_API_KEY_ENV,
  CUSTOM_PROVIDER_KEY,
  getProviderInfo,
  fetchModels,
} from '../providers/index.js';
import { assertProviderEndpoint, hasConflictingEndpoint } from '../providers/registry.js';
import { trimTrailingSlashes } from '../utils/url.js';
import {
  BASE_URL_ENV_VAR,
  saveConfig,
  configExists,
  loadConfig,
  loadRawConfig,
  DEFAULT_HISTORY_SIZE,
  DEFAULT_MAX_DIFF_SIZE,
  getBaseUrlError,
  envValue,
  parsePositiveInteger,
} from '../config/store.js';
import type { Config } from '../types.js';
import { getAvailableTemplateVars, inspectTemplatePath } from '../llm/prompt.js';
import { installCommitHooks, uninstallCommitHooks } from '../git/hook.js';
import type { UninstalledCommitHooks } from '../git/hook.js';
import { getErrorMessage } from '../utils/errors.js';

export function buildApiKeyPrompt(existingKey: string, apiKeyEnv: string) {
  return {
    message:
      `Enter your API key (will be stored in config), or leave blank to use ${pc.cyan(`$${apiKeyEnv}`)} env var:` +
      (existingKey ? ` ${pc.dim('•••••••• (already configured)')}` : ''),
    mask: '•',
  };
}

export function getStoredApiKeyForProvider(
  selectedProvider: string,
  selectedBaseUrl: string | undefined,
  storedConfig: Pick<Partial<Config>, 'provider' | 'apiKey' | 'baseUrl'> | null,
): string | undefined {
  if (storedConfig?.provider !== selectedProvider || typeof storedConfig.apiKey !== 'string') {
    return undefined;
  }

  const info = getProviderInfo(selectedProvider);
  if (info && hasConflictingEndpoint(info, storedConfig.baseUrl)) return undefined;

  if (selectedProvider === CUSTOM_PROVIDER_KEY) {
    if (typeof storedConfig.baseUrl !== 'string' || typeof selectedBaseUrl !== 'string') {
      return undefined;
    }

    const storedUrl = trimTrailingSlashes(storedConfig.baseUrl);
    const selectedUrl = trimTrailingSlashes(selectedBaseUrl);
    if (storedUrl !== selectedUrl) {
      return undefined;
    }
  }

  const storedKey = storedConfig.apiKey.trim();
  return storedKey || undefined;
}

function pickExistingApiKey(
  provider: string,
  storedKey: string | undefined,
  apiKeyEnv: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const info = getProviderInfo(provider);
  if (info?.fixedEndpoint) return storedKey || env[info.apiKeyEnv]?.trim() || '';
  return env['COMMIT_ECHO_API_KEY']?.trim() || storedKey || env[apiKeyEnv]?.trim() || '';
}

export function getExistingApiKeyForProvider(
  provider: string,
  baseUrl: string | undefined,
  storedConfig: Pick<Partial<Config>, 'provider' | 'apiKey' | 'baseUrl'> | null,
  apiKeyEnv: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const storedKey = getStoredApiKeyForProvider(provider, baseUrl, storedConfig);
  return pickExistingApiKey(provider, storedKey, apiKeyEnv, env);
}

function hasUninstallChanges(result: UninstalledCommitHooks): boolean {
  return (
    result.restored.length > 0 || result.removed.length > 0 || result.skipped.length > 0 || result.unreadable.length > 0
  );
}

function printHookPaths(label: string, paths: string[]): void {
  if (paths.length === 0) return;
  console.log(pc.green(`${label}:`));
  for (const hookPath of paths) {
    console.log(`  ${hookPath}`);
  }
}

function printUninstallResult(result: UninstalledCommitHooks): void {
  if (!hasUninstallChanges(result)) {
    console.log(pc.yellow('No commit-echo-managed hooks found.'));
    return;
  }

  printHookPaths('Restored existing hooks', result.restored);
  printHookPaths('Removed commit-echo hooks', result.removed);
  if (result.removed.length > 0) {
    console.log(pc.dim(`Removed ${result.removed.length} hook(s) created by commit-echo.`));
  }
  if (result.skipped.length > 0) {
    console.log(pc.yellow(`Skipped ${result.skipped.length} hook(s) that are not managed by commit-echo.`));
  }
  if (result.unreadable.length > 0) {
    console.log(pc.yellow(`Could not inspect ${result.unreadable.length} hook(s); left them unchanged.`));
  }
}

async function uninstallHooksCommand(): Promise<void> {
  try {
    const result = await uninstallCommitHooks();
    printUninstallResult(result);
    if (result.unreadable.length > 0) {
      process.exitCode = 1;
    }
  } catch (err) {
    console.error(pc.red(`Could not uninstall commit-echo hooks: ${getErrorMessage(err)}`));
    process.exitCode = 1;
  }
}

async function askOrCancel<T>(promptResult: Promise<T | symbol>): Promise<T | null> {
  const result = await promptResult;
  return isCancel(result) ? null : result;
}

interface ProviderSetup {
  providerKey: string;
  baseUrl?: string;
  apiKeyEnv: string;
  needsApiKey: boolean;
}

async function promptProvider(existingConfig: Config | null): Promise<ProviderSetup | null> {
  const providerOptions = BUILTIN_PROVIDERS.map((p) => ({
    value: p.key,
    label: p.name,
    hint: p.website,
  }));
  providerOptions.push({
    value: CUSTOM_PROVIDER_KEY,
    label: 'Custom (OpenAI-compatible)',
    hint: 'Any OpenAI-compatible API endpoint',
  });

  const providerKey = await askOrCancel(
    select({
      message: 'Select an LLM provider:',
      options: providerOptions,
      initialValue: existingConfig?.provider,
    }),
  );
  if (providerKey === null) return null;

  if (providerKey === CUSTOM_PROVIDER_KEY) {
    const urlResult = await askOrCancel(
      text({
        message: 'Enter the base URL for your OpenAI-compatible API:',
        placeholder: 'https://api.example.com/v1',
        initialValue: existingConfig?.baseUrl,
        validate: (value) => {
          if (!value) return 'Base URL is required';
          return getBaseUrlError(value);
        },
      }),
    );
    if (urlResult === null) return null;
    return { providerKey, baseUrl: trimTrailingSlashes(urlResult), apiKeyEnv: CUSTOM_API_KEY_ENV, needsApiKey: true };
  }

  const info = getProviderInfo(providerKey);
  if (!info) {
    outro('Invalid provider selected.');
    return null;
  }
  assertProviderEndpoint(info, envValue(BASE_URL_ENV_VAR));
  return { providerKey, baseUrl: info.baseUrl, apiKeyEnv: info.apiKeyEnv, needsApiKey: info.needsApiKey };
}

export interface ApiKeySelection {
  effectiveKey: string;
  persistKey: string | undefined;
}

/**
 * Decide which API key is used for this run (`effectiveKey`) and which key, if
 * any, may be written back to config.json (`persistKey`).
 *
 * Provenance comes from the raw config file read, never from comparing values:
 * `storedKey` is set only when config.json explicitly holds a key for the
 * selected provider. Environment variables therefore cannot smuggle a key onto
 * disk, and a stored key that happens to equal an env var is still preserved.
 */
export function resolveApiKeySelection(
  userInput: string,
  storedKey: string | undefined,
  envKey: string,
): ApiKeySelection {
  return {
    effectiveKey: userInput || envKey || storedKey || '',
    persistKey: userInput || storedKey,
  };
}

async function promptApiKey(
  provider: ProviderSetup,
  storedConfig: Pick<Partial<Config>, 'provider' | 'apiKey' | 'baseUrl'> | null,
): Promise<ApiKeySelection | null> {
  if (!provider.needsApiKey) return { effectiveKey: '', persistKey: undefined };

  const storedKey = getStoredApiKeyForProvider(provider.providerKey, provider.baseUrl, storedConfig);
  const existingKey = pickExistingApiKey(provider.providerKey, storedKey, provider.apiKeyEnv);

  const keyResult = await askOrCancel(password(buildApiKeyPrompt(existingKey, provider.apiKeyEnv)));
  if (keyResult === null) return null;

  if (getProviderInfo(provider.providerKey)?.fixedEndpoint) {
    return resolveApiKeySelection(keyResult.trim(), storedKey, existingKey);
  }
  const envKey = envValue('COMMIT_ECHO_API_KEY') ?? envValue(provider.apiKeyEnv) ?? '';
  return resolveApiKeySelection(keyResult, storedKey, envKey);
}

interface PromptModelDependencies {
  spinner: typeof spinner;
  text: typeof text;
  select: typeof select;
}

async function promptModelManually(existingConfig: Config | null, promptText: typeof text): Promise<string | null> {
  const manualResult = await askOrCancel(
    promptText({
      message: 'Enter model name manually:',
      placeholder: existingConfig?.model ?? 'gpt-4o',
      validate: (value) => {
        if (!value.trim()) return 'Model name is required';
      },
    }),
  );
  if (manualResult === null) return null;
  return manualResult.trim();
}

export async function promptModel(
  provider: ProviderSetup,
  apiKey: string | undefined,
  existingConfig: Config | null,
  dependencies: PromptModelDependencies = { spinner, text, select },
): Promise<string | null> {
  const modelSpinner = dependencies.spinner();
  modelSpinner.start('Fetching available models...');

  let models: string[] = [];
  let fallbackReason: string | null = null;
  try {
    models = await fetchModels(
      provider.providerKey,
      provider.providerKey === CUSTOM_PROVIDER_KEY ? provider.baseUrl : undefined,
      apiKey ?? '',
    );
    if (models.length === 0) fallbackReason = 'No models found automatically.';
  } catch {
    fallbackReason = 'Could not fetch models automatically.';
  }

  if (fallbackReason) {
    modelSpinner.stop(pc.yellow(fallbackReason));
    const manualModel = await promptModelManually(existingConfig, dependencies.text);
    if (manualModel === null) return null;
    models = [manualModel];
  } else {
    modelSpinner.stop('Models fetched successfully.');
  }

  return askOrCancel(
    dependencies.select({
      message: 'Select a model:',
      options: models.map((model) => ({ value: model, label: model })),
      initialValue: existingConfig?.model,
    }),
  );
}

interface HistoryLimits {
  historySize: number;
  maxDiffSize: number;
}

function validatePositiveInteger(value: string): string | undefined {
  return parsePositiveInteger(Number(value)) === undefined ? 'Enter a positive integer' : undefined;
}

async function promptHistoryLimits(existingConfig: Config | null): Promise<HistoryLimits | null> {
  const historyResult = await askOrCancel(
    text({
      message: 'Number of recent commits to learn from:',
      placeholder: String(DEFAULT_HISTORY_SIZE),
      initialValue: String(existingConfig?.historySize ?? DEFAULT_HISTORY_SIZE),
      validate: validatePositiveInteger,
    }),
  );
  if (historyResult === null) return null;

  const maxDiffResult = await askOrCancel(
    text({
      message: 'Maximum diff size (characters) to send to the LLM:',
      placeholder: String(DEFAULT_MAX_DIFF_SIZE),
      initialValue: String(existingConfig?.maxDiffSize ?? DEFAULT_MAX_DIFF_SIZE),
      validate: validatePositiveInteger,
    }),
  );
  if (maxDiffResult === null) return null;
  return { historySize: Number(historyResult), maxDiffSize: Number(maxDiffResult) };
}

interface PromptTemplates {
  templatePath?: string;
  systemPromptTemplate?: string;
  userPromptTemplate?: string;
}

async function promptCustomTemplates(existingConfig: Config | null): Promise<PromptTemplates | null> {
  note(`\nAvailable variables:\n${getAvailableTemplateVars()}\n` + `Leave empty to use the built-in prompt.\n`);
  const sysResult = await askOrCancel(
    text({
      message: 'Custom system prompt template (optional):',
      placeholder: 'You are a commit assistant...',
      initialValue: existingConfig?.systemPromptTemplate,
    }),
  );
  if (sysResult === null) return null;

  const userResult = await askOrCancel(
    text({
      message: 'Custom user prompt template (optional):',
      placeholder: 'Generate commit messages for:\n{{diff}}',
      initialValue: existingConfig?.userPromptTemplate,
    }),
  );
  if (userResult === null) return null;
  return { systemPromptTemplate: sysResult || undefined, userPromptTemplate: userResult || undefined };
}

async function promptTemplates(existingConfig: Config | null): Promise<PromptTemplates | null> {
  const useTemplateFile = await confirm({
    message: 'Load templates from a file instead? (Advanced)',
    initialValue: Boolean(existingConfig?.templatePath),
  });
  if (isCancel(useTemplateFile)) return null;

  if (useTemplateFile) {
    note(
      `\nAvailable variables:\n${getAvailableTemplateVars()}\n` +
        `Use --- on its own line to separate system prompt (above) from user prompt (below).\n` +
        `Without a separator, the entire file is used as the system prompt.\n`,
    );
    const pathResult = await askOrCancel(
      text({
        message: 'Path to prompt template file:',
        placeholder: '/path/to/commit-template.md',
        initialValue: existingConfig?.templatePath,
        validate: (value) => {
          if (!value) return 'Path is required';
          switch (inspectTemplatePath(value, false)) {
            case 'missing':
              return 'File not found. Enter an existing file path.';
            case 'unreadable':
              return 'Could not read the file; check the path and permissions.';
            case 'not-file':
              return 'Path is not a regular file';
            case 'ok':
              return undefined;
          }
        },
      }),
    );
    return pathResult === null ? null : { templatePath: resolve(pathResult) };
  }

  const useCustomPrompts = await confirm({
    message: 'Set custom prompt templates? (Advanced)',
    initialValue: false,
  });
  if (isCancel(useCustomPrompts)) return null;
  return useCustomPrompts ? promptCustomTemplates(existingConfig) : {};
}

async function persistSetup(
  config: Config,
  options: { installHook?: boolean; uninstallHook?: boolean },
): Promise<void> {
  await saveConfig(config);
  if (!options.installHook) return;

  try {
    const { prepareCommitMsgPath, postCommitPath } = await installCommitHooks();
    console.log(pc.green('Installed commit-echo hooks:'));
    console.log(`  prepare-commit-msg: ${prepareCommitMsgPath}`);
    console.log(`  post-commit: ${postCommitPath}`);
  } catch (err) {
    throw new Error(`Could not install commit-echo hooks: ${getErrorMessage(err)}`, {
      cause: err,
    });
  }
}

async function testConfiguration(config: Config, effectiveKey: string): Promise<boolean> {
  const testSpinner = spinner();
  testSpinner.start('Testing connection...');
  try {
    const { testConnection } = await import('../llm/client.js');
    const modelName = await testConnection({ ...config, apiKey: effectiveKey });
    testSpinner.stop(pc.green(`Connected successfully using ${pc.bold(modelName)}.`));
    return true;
  } catch (err) {
    testSpinner.stop(pc.red(`Connection failed: ${getErrorMessage(err, 'Unknown error')}`));
    const proceed = await confirm({
      message: 'Connection test failed. Save configuration anyway?',
      initialValue: false,
    });
    return !isCancel(proceed) && proceed;
  }
}

function buildTemplateInfo(config: Config): string {
  if (config.templatePath) return `\n  Template file: ${pc.dim(config.templatePath)}`;
  if (!config.systemPromptTemplate && !config.userPromptTemplate) return '';

  const parts: string[] = [];
  if (config.systemPromptTemplate) parts.push(pc.dim('system ✓'));
  if (config.userPromptTemplate) parts.push(pc.dim('user ✓'));
  return `\n  Custom prompts: ${parts.join(', ')}`;
}

interface CollectedSetup {
  config: Config;
  provider: ProviderSetup;
  effectiveKey: string;
}

async function collectConfig(
  existingConfig: Config | null,
  storedConfig: Pick<Partial<Config>, 'provider' | 'apiKey' | 'baseUrl'> | null,
): Promise<CollectedSetup | null> {
  const provider = await promptProvider(existingConfig);
  if (!provider) return null;

  const apiKeyResult = await promptApiKey(provider, storedConfig);
  if (apiKeyResult === null) return null;

  const switching =
    existingConfig?.provider !== provider.providerKey && getProviderInfo(provider.providerKey)?.fixedEndpoint;
  const selectedModel = await promptModel(provider, apiKeyResult.effectiveKey, switching ? null : existingConfig);
  if (!selectedModel) return null;

  const limits = await promptHistoryLimits(existingConfig);
  if (!limits) return null;

  const templates = await promptTemplates(existingConfig);
  if (!templates) return null;

  return {
    provider,
    effectiveKey: apiKeyResult.effectiveKey,
    config: {
      provider: provider.providerKey,
      model: selectedModel,
      baseUrl: provider.providerKey === CUSTOM_PROVIDER_KEY ? provider.baseUrl : undefined,
      apiKey: apiKeyResult.persistKey,
      historySize: limits.historySize,
      maxDiffSize: limits.maxDiffSize,
      systemPromptTemplate: templates.systemPromptTemplate,
      userPromptTemplate: templates.userPromptTemplate,
      templatePath: templates.templatePath,
    },
  };
}

async function runInteractiveSetup(options: { installHook?: boolean; uninstallHook?: boolean }): Promise<void> {
  intro(pc.bold(pc.cyan('commit-echo init')));

  const isReconfig = configExists();
  const existingConfig = isReconfig ? await loadConfig().catch(() => null) : null;
  const storedConfig = isReconfig ? await loadRawConfig().catch(() => null) : null;

  if (isReconfig) {
    const reconfirm = await confirm({
      message: `Configuration already exists. Do you want to reconfigure?`,
      initialValue: false,
    });
    if (isCancel(reconfirm) || !reconfirm) {
      outro('Setup cancelled.');
      return;
    }
  }

  const setup = await collectConfig(existingConfig, storedConfig);
  if (!setup) {
    outro('Setup cancelled.');
    return;
  }

  const { config, provider, effectiveKey } = setup;

  if (provider.needsApiKey && !effectiveKey) {
    await persistSetup(config, options);
    const apiKeyEnv = pc.cyan(`$${provider.apiKeyEnv}`);
    const warn = pc.yellow(`\n⚠  No API key provided. Make sure to set ${apiKeyEnv} before running suggestions.`);
    outro(warn);
    return;
  }

  if (!(await testConfiguration(config, effectiveKey))) {
    outro('Setup cancelled.');
    return;
  }

  await persistSetup(config, options);

  const displayKey = config.apiKey ? 'stored in config' : `$${provider.apiKeyEnv}`;
  outro(
    `${pc.green('✓')} Configuration saved.\n` +
      `  Provider: ${pc.cyan(provider.providerKey)}\n` +
      `  Model: ${pc.cyan(config.model)}\n` +
      `  Endpoint: ${pc.dim(provider.baseUrl ?? '')}\n` +
      `  API key: ${pc.dim(displayKey)}` +
      buildTemplateInfo(config) +
      `\n\nRun ${pc.bold('commit-echo')} after staging changes to get commit suggestions.`,
  );
}

export async function initCommand(options: { installHook?: boolean; uninstallHook?: boolean } = {}): Promise<void> {
  if (options.installHook && options.uninstallHook) {
    throw new Error('Use either --install-hook or --uninstall-hook, not both.');
  }
  if (options.uninstallHook) {
    await uninstallHooksCommand();
    return;
  }
  await runInteractiveSetup(options);
}
