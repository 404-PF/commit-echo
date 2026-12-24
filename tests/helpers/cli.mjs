import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/** Builds an env that keeps config and history reads inside the test home. Keys set to `undefined` are removed. */
export function cliEnvFor(homeDir, overrides = {}) {
  const env = {
    ...process.env,
    APPDATA: join(homeDir, 'AppData', 'Roaming'),
    FORCE_COLOR: '0',
    HOME: homeDir,
    NO_COLOR: '1',
    XDG_CONFIG_HOME: join(homeDir, '.config'),
    ...overrides,
  };
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete env[key];
  }
  return env;
}

/** Runs the built CLI (dist/index.js) with an isolated home; `--no-color` is prepended unless disabled. */
export async function runCli(homeDir, args = [], { noColorFlag = true, env, cwd } = {}) {
  const cliArgs = [join(process.cwd(), 'dist/index.js'), ...(noColorFlag ? ['--no-color'] : []), ...args];
  return execFileAsync(process.execPath, cliArgs, {
    cwd,
    env: cliEnvFor(homeDir, env),
  });
}
