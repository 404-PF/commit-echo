import { outro } from '@clack/prompts';

import pc from 'picocolors';

import type { Config } from '../types.js';

import { loadOrPromptConfig } from '../config/store.js';

import { assertApiKeyAvailable } from '../llm/client.js';

import { getErrorMessage } from '../utils/errors.js';

export async function loadConfigOrReport(): Promise<Config | undefined> {
  try {
    return await loadOrPromptConfig();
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
