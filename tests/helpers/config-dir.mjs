import { platform } from 'node:os';
import { join } from 'node:path';

/** Resolves the platform-specific commit-echo config directory for an isolated home. */
export function configDirFor(homeDir) {
  return platform() === 'darwin'
    ? join(homeDir, 'Library', 'Application Support', 'commit-echo')
    : platform() === 'win32'
      ? join(homeDir, 'AppData', 'Roaming', 'commit-echo')
      : join(homeDir, '.config', 'commit-echo');
}
