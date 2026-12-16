import { outro } from '@clack/prompts';

import pc from 'picocolors';

import type { Config } from '../types.js';

import { configExists, loadConfig } from '../config/store.js';

import { assertApiKeyAvailable } from '../llm/client.js';

import { getErrorMessage } from '../utils/errors.js';

export async function loadConfigOrReport(): Promise<Config | undefined> {
  if (!configExists()) {
    outro(pc.red('No configuration found. Run `commit-echo init` to set up your provider and model.'));
    return undefined;
  }
  try {
    return await loadConfig();
  } catch (err) {
    outro(pc.red(getErrorMessage(err, 'Configuration error')));
    return undefined;
  }
}

export function requireApiKeyOrReport(config: Config): string | undefined {
  try {
    return assertApiKeyAvailable(config);
  } catch (err) {
    outro(pc.red(getErrorMessage(err, 'Missing API key')));
    return undefined;
  }
}
