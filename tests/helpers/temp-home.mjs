import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** Creates and removes a temporary home directory around a test callback. */
export async function withTempHome(callback) {
  const homeDir = mkdtempSync(join(tmpdir(), 'commit-echo-home-'));

  try {
    return await callback(homeDir);
  } finally {
    rmSync(homeDir, { recursive: true, force: true });
  }
}
