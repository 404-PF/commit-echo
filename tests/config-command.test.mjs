import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, platform } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { maskApiKey } from '../dist/commands/config.js';
import { resolveApiKey } from '../dist/llm/client.js';
import { assertFriendlyCommandError, assertJsonCommandError, writeInvalidConfig } from './cli-error-helpers.mjs';
const execFileAsync = promisify(execFile);

/** Resolves the platform-specific commit-echo config directory for an isolated home. */
function configDirFor(homeDir) {
  return platform() === 'darwin'
    ? join(homeDir, 'Library', 'Application Support', 'commit-echo')
    : platform() === 'win32'
      ? join(homeDir, 'AppData', 'Roaming', 'commit-echo')
      : join(homeDir, '.config', 'commit-echo');
}

/** Builds an environment that keeps config reads inside the test home directory. */
function envFor(homeDir) {
  // Drop COMMIT_ECHO_BASE_URL from the inherited environment so the
  // missing-baseUrl rejection test can't be satisfied by a developer's shell
  // override; the env-only test adds it explicitly.
  const parentEnv = { ...process.env };
  delete parentEnv.COMMIT_ECHO_BASE_URL;

  return {
    ...parentEnv,
    APPDATA: join(homeDir, 'AppData', 'Roaming'),
    FORCE_COLOR: '0',
    HOME: homeDir,
    NO_COLOR: '1',
    XDG_CONFIG_HOME: join(homeDir, '.config'),
  };
}

/** Runs the built config command against an isolated test home. */
async function runConfig(homeDir) {
  return execFileAsync(process.execPath, ['dist/index.js', '--no-color', 'config'], {
    env: envFor(homeDir),
  });
}

/** Runs the built config command with extra arguments against an isolated test home. */
async function runConfigWithArgs(homeDir, args = []) {
  return execFileAsync(process.execPath, ['dist/index.js', '--no-color', 'config', ...args], {
    env: envFor(homeDir),
  });
}

/** Writes a representative config file with optional field overrides. */
function writeConfig(homeDir, overrides = {}) {
  const configDir = configDirFor(homeDir);
  mkdirSync(configDir, { recursive: true });
  writeFileSync(
    join(configDir, 'config.json'),
    JSON.stringify(
      {
        apiKey: 'sk-test-secret-value',
        historySize: 12,
        maxDiffSize: 4000,
        model: 'test-model',
        provider: 'openai',
        ...overrides,
      },
      null,
      2,
    ),
    'utf-8',
  );
}

function readConfig(homeDir) {
  return JSON.parse(readFileSync(join(configDirFor(homeDir), 'config.json'), 'utf-8'));
}

/** Creates and removes a temporary home directory around a config command test. */
async function withTempHome(callback) {
  const homeDir = mkdtempSync(join(tmpdir(), 'commit-echo-home-'));

  try {
    return await callback(homeDir);
  } finally {
    rmSync(homeDir, { recursive: true, force: true });
  }
}

test('config command asks users to initialize when no configuration exists', async () => {
  await withTempHome(async (homeDir) => {
    const { stdout, stderr } = await runConfig(homeDir);
    const output = stdout + stderr;

    assert.match(output, /No configuration found/);
    assert.match(output, /commit-echo init/);
  });
});

test('config command displays the current configuration with a masked API key', async () => {
  await withTempHome(async (homeDir) => {
    writeConfig(homeDir);

    const { stdout, stderr } = await runConfig(homeDir);
    const output = stdout + stderr;

    assert.match(output, /Current Configuration/);
    assert.match(output, /Provider:\s+OpenAI/);
    assert.match(output, /Model:\s+test-model/);
    assert.match(output, /Endpoint:\s+https:\/\/api\.openai\.com\/v1/);
    assert.match(output, /History size:\s+12/);
    assert.match(output, /Max diff size:\s+4000/);
    assert.match(output, /Prompt templates:\s+system default, user default/);
    assert.match(output, /API key:\s+sk-t••••/);
    assert.doesNotMatch(output, /sk-test-secret-value/);
  });
});

test('config command displays a custom endpoint from the config file', async () => {
  await withTempHome(async (homeDir) => {
    writeConfig(homeDir, {
      baseUrl: 'https://api.example.test/v1',
      provider: '__custom__',
    });

    const { stdout, stderr } = await runConfig(homeDir);
    const output = stdout + stderr;

    assert.match(output, /Provider:\s+Custom \(OpenAI-compatible\)/);
    assert.match(output, /Endpoint:\s+https:\/\/api\.example\.test\/v1/);
  });
});

test('config command reports custom prompt template status', async () => {
  await withTempHome(async (homeDir) => {
    writeConfig(homeDir, {
      systemPromptTemplate: 'Use system instructions.',
      userPromptTemplate: 'Use user instructions for {{diff}}.',
    });

    const { stdout, stderr } = await runConfig(homeDir);
    const output = stdout + stderr;

    assert.match(output, /Prompt templates:\s+system custom, user custom/);
  });
});

test('config command reports mixed prompt template status', async () => {
  await withTempHome(async (homeDir) => {
    writeConfig(homeDir, {
      userPromptTemplate: 'Use user instructions for {{diff}}.',
    });

    const { stdout, stderr } = await runConfig(homeDir);
    const output = stdout + stderr;

    assert.match(output, /Prompt templates:\s+system default, user custom/);
  });
});

test('config command reports when no API key is stored in config', async () => {
  await withTempHome(async (homeDir) => {
    writeConfig(homeDir, { apiKey: undefined });

    const { stdout, stderr } = await runConfig(homeDir);
    const output = stdout + stderr;

    assert.match(output, /API key:\s+not stored in config/);
  });
});

test('maskApiKey returns fallback message for undefined', () => {
  assert.equal(maskApiKey(undefined), 'not stored in config');
});

test('maskApiKey returns fallback message for empty string', () => {
  assert.equal(maskApiKey(''), 'not stored in config');
});

test('maskApiKey masks a 1-character key', () => {
  assert.equal(maskApiKey('a'), '••••');
});

test('maskApiKey masks a 2-character key', () => {
  assert.equal(maskApiKey('ab'), 'a••••');
});

test('maskApiKey masks a 3-character key', () => {
  assert.equal(maskApiKey('abc'), 'a••••');
});

test('maskApiKey masks a 4-character key', () => {
  assert.equal(maskApiKey('abcd'), 'ab••••');
});

test('maskApiKey masks a long key', () => {
  assert.equal(maskApiKey('abcdefghijk'), 'abcd••••');
});

test('config --json returns error JSON and exits non-zero when no configuration exists', async () => {
  await withTempHome(async (homeDir) => {
    await assert.rejects(
      () => runConfigWithArgs(homeDir, ['--json']),
      (error) => {
        assert.equal(error.code, 1);
        assert.equal(error.stderr, '');
        assert.match(error.stdout, /\n}\s*$/);
        const data = JSON.parse(error.stdout);
        assert.deepEqual(data, { error: 'No configuration found. Run commit-echo init first.' });
        return true;
      },
    );
  });
});

test('config --json returns configuration as JSON with masked API key', async () => {
  await withTempHome(async (homeDir) => {
    writeConfig(homeDir);

    const { stdout, stderr } = await runConfigWithArgs(homeDir, ['--json']);
    const data = JSON.parse(stdout);

    assert.equal(stderr, '');
    assert.equal(data.provider, 'openai');
    assert.equal(data.model, 'test-model');
    assert.equal(data.endpoint, 'https://api.openai.com/v1');
    assert.equal(data.historySize, 12);
    assert.equal(data.maxDiffSize, 4000);
    assert.equal(data.apiKey, 'sk-t••••');
    assert.doesNotMatch(stdout, /sk-test-secret-value/);
  });
});

test('config --json returns custom endpoint and provider in JSON', async () => {
  await withTempHome(async (homeDir) => {
    writeConfig(homeDir, {
      baseUrl: 'https://api.example.test/v1',
      provider: '__custom__',
    });

    const { stdout, stderr } = await runConfigWithArgs(homeDir, ['--json']);
    const data = JSON.parse(stdout);

    assert.equal(stderr, '');
    assert.equal(data.provider, '__custom__');
    assert.equal(data.endpoint, 'https://api.example.test/v1');
  });
});

test('config --json reports missing API key in JSON', async () => {
  await withTempHome(async (homeDir) => {
    writeConfig(homeDir, { apiKey: undefined });

    const { stdout, stderr } = await runConfigWithArgs(homeDir, ['--json']);
    const data = JSON.parse(stdout);

    assert.equal(stderr, '');
    assert.equal(data.apiKey, 'not stored in config');
  });
});

test('config reports corrupted config without a raw stack trace', async () => {
  await withTempHome(async (homeDir) => {
    writeInvalidConfig(join(configDirFor(homeDir), 'config.json'));

    await assert.rejects(
      () => runConfig(homeDir),
      (error) => assertFriendlyCommandError(error, /Invalid JSON in config file/),
    );
  });
});

test('config --json reports corrupted config as JSON and exits non-zero', async () => {
  await withTempHome(async (homeDir) => {
    writeInvalidConfig(join(configDirFor(homeDir), 'config.json'));

    await assert.rejects(
      () => runConfigWithArgs(homeDir, ['--json']),
      (error) => assertJsonCommandError(error, /Invalid JSON in config file/),
    );
  });
});

test('config set updates a string value in the persisted config', async () => {
  await withTempHome(async (homeDir) => {
    writeConfig(homeDir);

    const { stdout, stderr } = await runConfigWithArgs(homeDir, ['set', 'model', 'gpt-4.1-mini']);
    const config = readConfig(homeDir);

    assert.match(stdout + stderr, /Updated model/);
    assert.equal(config.model, 'gpt-4.1-mini');
    assert.equal(config.provider, 'openai');
  });
});

test('config set coerces numeric values before saving', async () => {
  await withTempHome(async (homeDir) => {
    writeConfig(homeDir);

    const { stdout, stderr } = await runConfigWithArgs(homeDir, ['set', 'maxDiffSize', '8000']);
    const config = readConfig(homeDir);

    assert.match(stdout + stderr, /Updated maxDiffSize/);
    assert.equal(config.maxDiffSize, 8000);
  });
});

test('config set rejects unknown keys', async () => {
  await withTempHome(async (homeDir) => {
    writeConfig(homeDir);

    await assert.rejects(
      () => runConfigWithArgs(homeDir, ['set', 'unknownKey', 'value']),
      (error) => {
        assert.equal(error.code, 1);
        assert.match(error.stdout + error.stderr, /Unknown config key: unknownKey/);
        assert.equal(readConfig(homeDir).model, 'test-model');
        return true;
      },
    );
  });
});

test('config set rejects invalid numeric values', async () => {
  await withTempHome(async (homeDir) => {
    writeConfig(homeDir);

    await assert.rejects(
      () => runConfigWithArgs(homeDir, ['set', 'historySize', 'ten']),
      (error) => {
        assert.equal(error.code, 1);
        assert.match(error.stdout + error.stderr, /historySize must be a positive integer/);
        assert.equal(readConfig(homeDir).historySize, 12);
        return true;
      },
    );
  });
});

test('config set repairs an invalid historySize in the config file', async () => {
  await withTempHome(async (homeDir) => {
    writeConfig(homeDir, { historySize: 0 });

    await runConfigWithArgs(homeDir, ['set', 'historySize', '50']);

    assert.equal(readConfig(homeDir).historySize, 50);
  });
});

test('config set updates unrelated keys while historySize is invalid', async () => {
  await withTempHome(async (homeDir) => {
    writeConfig(homeDir, { historySize: 0 });

    await runConfigWithArgs(homeDir, ['set', 'model', 'gpt-4.1']);

    assert.equal(readConfig(homeDir).model, 'gpt-4.1');
  });
});

test('config set rejects unknown provider keys and lists valid options', async () => {
  await withTempHome(async (homeDir) => {
    writeConfig(homeDir);

    await assert.rejects(
      () => runConfigWithArgs(homeDir, ['set', 'provider', 'opneai']),
      (error) => {
        assert.equal(error.code, 1);
        const output = error.stdout + error.stderr;
        assert.match(output, /Unknown provider: 'opneai'/);
        assert.match(output, /Valid providers:/);
        assert.match(output, /openai/);
        assert.match(output, /anthropic/);
        assert.equal(readConfig(homeDir).provider, 'openai');
        return true;
      },
    );
  });
});

test('config set clears stale baseUrl and API key when switching away from custom provider', async () => {
  await withTempHome(async (homeDir) => {
    writeConfig(homeDir, {
      apiKey: 'sk-still-valid-for-next-provider',
      provider: '__custom__',
      baseUrl: 'https://old-custom.example.test/v1',
    });

    await runConfigWithArgs(homeDir, ['set', 'provider', 'openai']);
    const config = readConfig(homeDir);

    assert.equal(config.provider, 'openai');
    assert.equal(config.baseUrl, undefined);
    assert.equal(config.apiKey, undefined);
  });
});

test('config set clears the API key when switching providers and uses the new provider env key', async () => {
  await withTempHome(async (homeDir) => {
    writeConfig(homeDir, {
      provider: 'openai',
      apiKey: 'sk-openai',
    });

    await runConfigWithArgs(homeDir, ['set', 'provider', 'anthropic']);
    const config = readConfig(homeDir);

    assert.equal(config.provider, 'anthropic');
    assert.equal(config.apiKey, undefined);
    assert.equal(config.model, '');

    const original = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = 'sk-anthropic';
    try {
      assert.equal(resolveApiKey(config), 'sk-anthropic');
    } finally {
      if (original === undefined) {
        delete process.env.ANTHROPIC_API_KEY;
      } else {
        process.env.ANTHROPIC_API_KEY = original;
      }
    }
  });
});

test('config set clears stale baseUrl when switching between built-in providers', async () => {
  await withTempHome(async (homeDir) => {
    writeConfig(homeDir, {
      provider: 'openai',
      baseUrl: 'https://custom.example.test/v1',
    });

    await runConfigWithArgs(homeDir, ['set', 'provider', 'anthropic']);
    const config = readConfig(homeDir);

    assert.equal(config.provider, 'anthropic');
    assert.equal(config.baseUrl, undefined);
  });
});

test('config set requires a baseUrl before switching to the custom provider', async () => {
  await withTempHome(async (homeDir) => {
    writeConfig(homeDir, { baseUrl: undefined, provider: 'openai' });

    await assert.rejects(
      () => runConfigWithArgs(homeDir, ['set', 'provider', '__custom__']),
      (error) => {
        assert.equal(error.code, 1);
        assert.match(error.stdout + error.stderr, /Custom provider requires a configured baseUrl/);
        assert.equal(readConfig(homeDir).provider, 'openai');
        return true;
      },
    );
  });
});

test('config set preserves baseUrl when switching to custom provider', async () => {
  await withTempHome(async (homeDir) => {
    writeConfig(homeDir, {
      provider: 'openai',
      baseUrl: 'https://custom.example.test/v1',
    });

    await runConfigWithArgs(homeDir, ['set', 'provider', '__custom__']);
    const config = readConfig(homeDir);

    assert.equal(config.provider, '__custom__');
    assert.equal(config.baseUrl, 'https://custom.example.test/v1');
    assert.equal(config.model, '');
  });
});

test('config set keeps the model when the stored provider only differs by whitespace', async () => {
  await withTempHome(async (homeDir) => {
    writeConfig(homeDir, { provider: ' openai ', model: 'gpt-4o' });

    await runConfigWithArgs(homeDir, ['set', 'provider', 'openai']);
    const config = readConfig(homeDir);

    assert.equal(config.provider, 'openai');
    assert.equal(config.model, 'gpt-4o');
  });
});

test('config set accepts an environment-provided baseUrl for the custom provider', async () => {
  await withTempHome(async (homeDir) => {
    writeConfig(homeDir, { baseUrl: undefined, provider: 'openai' });

    await execFileAsync(
      process.execPath,
      ['dist/index.js', '--no-color', 'config', 'set', 'provider', '__custom__'],
      {
        env: {
          ...envFor(homeDir),
          COMMIT_ECHO_BASE_URL: 'https://env-custom.example.test/v1',
        },
      },
    );

    const config = readConfig(homeDir);

    assert.equal(config.provider, '__custom__');
    assert.equal(config.baseUrl, undefined);
  });
});

test('config set rejects a malformed environment baseUrl for the custom provider', async () => {
  await withTempHome(async (homeDir) => {
    writeConfig(homeDir, { baseUrl: undefined, provider: 'openai' });

    await assert.rejects(
      () =>
        execFileAsync(
          process.execPath,
          ['dist/index.js', '--no-color', 'config', 'set', 'provider', '__custom__'],
          {
            env: {
              ...envFor(homeDir),
              COMMIT_ECHO_BASE_URL: 'not-a-url',
            },
          },
        ),
      (error) => {
        assert.equal(error.code, 1);
        assert.match(error.stdout + error.stderr, /baseUrl must be a valid URL/);
        assert.equal(readConfig(homeDir).provider, 'openai');
        return true;
      },
    );
  });
});

test('config set ignores an invalid environment baseUrl for non-custom operations', async () => {
  await withTempHome(async (homeDir) => {
    writeConfig(homeDir, { baseUrl: undefined, provider: 'openai', model: 'gpt-4o' });

    await execFileAsync(
      process.execPath,
      ['dist/index.js', '--no-color', 'config', 'set', 'model', 'gpt-4o-mini'],
      {
        env: {
          ...envFor(homeDir),
          COMMIT_ECHO_BASE_URL: 'not-a-url',
        },
      },
    );

    const config = readConfig(homeDir);
    assert.equal(config.model, 'gpt-4o-mini');
    assert.equal(config.provider, 'openai');
  });
});

test('config set rejects a malformed stored baseUrl when switching to the custom provider', async () => {
  await withTempHome(async (homeDir) => {
    writeConfig(homeDir, { baseUrl: 'not-a-url', provider: 'openai' });

    await assert.rejects(
      () => runConfigWithArgs(homeDir, ['set', 'provider', '__custom__']),
      (error) => {
        assert.equal(error.code, 1);
        assert.match(error.stdout + error.stderr, /baseUrl must be a valid URL/);
        assert.equal(readConfig(homeDir).provider, 'openai');
        return true;
      },
    );
  });
});

test('config set rejects a whitespace-only stored baseUrl when switching to the custom provider', async () => {
  await withTempHome(async (homeDir) => {
    writeConfig(homeDir, { baseUrl: '   ', provider: 'openai' });

    await assert.rejects(
      () => runConfigWithArgs(homeDir, ['set', 'provider', '__custom__']),
      (error) => {
        assert.equal(error.code, 1);
        assert.match(error.stdout + error.stderr, /Custom provider requires a configured baseUrl/);
        assert.equal(readConfig(homeDir).provider, 'openai');
        return true;
      },
    );
  });
});

test('config set treats a blank environment baseUrl as unset and uses the stored baseUrl', async () => {
  await withTempHome(async (homeDir) => {
    writeConfig(homeDir, { baseUrl: 'https://stored.example.test/v1', provider: 'openai' });

    await execFileAsync(process.execPath, ['dist/index.js', '--no-color', 'config', 'set', 'provider', '__custom__'], {
      env: {
        ...envFor(homeDir),
        COMMIT_ECHO_BASE_URL: '   ',
      },
    });

    assert.equal(readConfig(homeDir).provider, '__custom__');
  });
});

test('config set rejects a blank environment baseUrl when no baseUrl is stored', async () => {
  await withTempHome(async (homeDir) => {
    writeConfig(homeDir, { baseUrl: undefined, provider: 'openai' });

    await assert.rejects(
      () =>
        execFileAsync(process.execPath, ['dist/index.js', '--no-color', 'config', 'set', 'provider', '__custom__'], {
          env: {
            ...envFor(homeDir),
            COMMIT_ECHO_BASE_URL: '   ',
          },
        }),
      (error) => {
        assert.equal(error.code, 1);
        assert.match(error.stdout + error.stderr, /Custom provider requires a configured baseUrl/);
        assert.equal(readConfig(homeDir).provider, 'openai');
        return true;
      },
    );
  });
});

test('config set allows unrelated updates on an env-backed custom provider', async () => {
  await withTempHome(async (homeDir) => {
    writeConfig(homeDir, { baseUrl: undefined, provider: '__custom__', model: 'gpt-4o' });

    await execFileAsync(
      process.execPath,
      ['dist/index.js', '--no-color', 'config', 'set', 'model', 'gpt-4o-mini'],
      { env: envFor(homeDir) },
    );

    const config = readConfig(homeDir);
    assert.equal(config.model, 'gpt-4o-mini');
    assert.equal(config.provider, '__custom__');
  });
});

test('config set baseUrl is not blocked by a malformed environment baseUrl', async () => {
  await withTempHome(async (homeDir) => {
    writeConfig(homeDir, { baseUrl: undefined, provider: '__custom__' });

    await execFileAsync(
      process.execPath,
      ['dist/index.js', '--no-color', 'config', 'set', 'baseUrl', 'https://fixed.example.test/v1'],
      {
        env: {
          ...envFor(homeDir),
          COMMIT_ECHO_BASE_URL: 'not-a-url',
        },
      },
    );

    const config = readConfig(homeDir);
    assert.equal(config.baseUrl, 'https://fixed.example.test/v1');
  });
});

test('config set rejects clearing baseUrl on an existing custom provider', async () => {
  await withTempHome(async (homeDir) => {
    writeConfig(homeDir, { baseUrl: 'https://custom.example.test/v1', provider: '__custom__' });

    await assert.rejects(
      () => runConfigWithArgs(homeDir, ['set', 'baseUrl', '']),
      (error) => {
        assert.equal(error.code, 1);
        assert.match(error.stdout + error.stderr, /Custom provider requires a configured baseUrl/);
        assert.equal(readConfig(homeDir).baseUrl, 'https://custom.example.test/v1');
        return true;
      },
    );
  });
});

test('config set rejects invalid base URLs', async () => {
  await withTempHome(async (homeDir) => {
    writeConfig(homeDir);

    await assert.rejects(
      () => runConfigWithArgs(homeDir, ['set', 'baseUrl', 'not-a-url']),
      (error) => {
        assert.equal(error.code, 1);
        assert.match(error.stdout + error.stderr, /baseUrl must be a valid URL/);
        assert.equal(readConfig(homeDir).baseUrl, undefined);
        return true;
      },
    );
  });
});

test('config set rejects plain http base URLs for non-local hosts', async () => {
  await withTempHome(async (homeDir) => {
    writeConfig(homeDir);

    await assert.rejects(
      () => runConfigWithArgs(homeDir, ['set', 'baseUrl', 'http://api.example.test/v1']),
      (error) => {
        assert.equal(error.code, 1);
        assert.match(error.stdout + error.stderr, /baseUrl must use https:\/\//);
        assert.equal(readConfig(homeDir).baseUrl, undefined);
        return true;
      },
    );
  });
});

test('config set allows plain http base URLs for loopback hosts', async () => {
  await withTempHome(async (homeDir) => {
    writeConfig(homeDir);

    for (const baseUrl of ['http://localhost:11434/v1', 'http://127.0.0.1:11434/v1', 'http://[::1]:11434/v1']) {
      await runConfigWithArgs(homeDir, ['set', 'baseUrl', baseUrl]);

      assert.equal(readConfig(homeDir).baseUrl, baseUrl);
    }
  });
});

test('config set normalizes valid base URLs before saving', async () => {
  await withTempHome(async (homeDir) => {
    writeConfig(homeDir);

    await runConfigWithArgs(homeDir, ['set', 'baseUrl', 'https://api.example.test/v1///']);
    const config = readConfig(homeDir);

    assert.equal(config.baseUrl, 'https://api.example.test/v1');
  });
});

test('config set preserves templatePath when updating another key', async () => {
  await withTempHome(async (homeDir) => {
    writeConfig(homeDir, { templatePath: '/tmp/commit-echo-template.md' });

    await runConfigWithArgs(homeDir, ['set', 'model', 'gpt-4.1-mini']);
    const config = readConfig(homeDir);

    assert.equal(config.model, 'gpt-4.1-mini');
    assert.equal(config.templatePath, '/tmp/commit-echo-template.md');
  });
});

test('config set updates templatePath when the file exists', async () => {
  await withTempHome(async (homeDir) => {
    writeConfig(homeDir);
    const templatePath = join(homeDir, 'prompt-template.md');
    writeFileSync(templatePath, 'System: {{branch}}\nUser: {{diff}}\n', 'utf-8');

    const { stdout, stderr } = await runConfigWithArgs(homeDir, ['set', 'templatePath', templatePath]);
    const config = readConfig(homeDir);

    assert.match(stdout + stderr, /Updated templatePath/);
    assert.equal(config.templatePath, templatePath);
  });
});

test('config set stores relative templatePath values as absolute paths', async () => {
  await withTempHome(async (homeDir) => {
    writeConfig(homeDir);
    const cliPath = join(process.cwd(), 'dist/index.js');
    const templatePath = join(homeDir, 'relative-template.md');
    writeFileSync(templatePath, 'System: {{branch}}\nUser: {{diff}}\n', 'utf-8');

    await execFileAsync(process.execPath, [cliPath, '--no-color', 'config', 'set', 'templatePath', 'relative-template.md'], {
      cwd: homeDir,
      env: envFor(homeDir),
    });

    const config = readConfig(homeDir);
    assert.equal(config.templatePath, realpathSync(templatePath));
  });
});

test('config set rejects directory templatePath values', async () => {
  await withTempHome(async (homeDir) => {
    writeConfig(homeDir, { templatePath: '/tmp/commit-echo-template.md' });

    await assert.rejects(
      () => runConfigWithArgs(homeDir, ['set', 'templatePath', homeDir]),
      (error) => {
        assert.equal(error.code, 1);
        assert.match(error.stdout + error.stderr, /templatePath is not a file/);
        assert.equal(readConfig(homeDir).templatePath, '/tmp/commit-echo-template.md');
        return true;
      },
    );
  });
});

test('config set rejects missing templatePath files', async () => {
  await withTempHome(async (homeDir) => {
    writeConfig(homeDir, { templatePath: '/tmp/commit-echo-template.md' });
    const missingPath = join(homeDir, 'missing-template.md');

    await assert.rejects(
      () => runConfigWithArgs(homeDir, ['set', 'templatePath', missingPath]),
      (error) => {
        assert.equal(error.code, 1);
        assert.match(error.stdout + error.stderr, /templatePath does not exist/);
        assert.equal(readConfig(homeDir).templatePath, '/tmp/commit-echo-template.md');
        return true;
      },
    );
  });
});

test('config set rejects unreadable templatePath files without changing existing config', async (t) => {
  if (platform() === 'win32') {
    t.skip('POSIX permission-mode unreadable file check is not portable on Windows');
    return;
  }

  await withTempHome(async (homeDir) => {
    writeConfig(homeDir, { templatePath: '/tmp/commit-echo-template.md' });
    const unreadablePath = join(homeDir, 'unreadable-template.md');
    writeFileSync(unreadablePath, 'System: {{branch}}\nUser: {{diff}}\n', 'utf-8');
    chmodSync(unreadablePath, 0o000);

    try {
      await assert.rejects(
        () => runConfigWithArgs(homeDir, ['set', 'templatePath', unreadablePath]),
        (error) => {
          assert.equal(error.code, 1);
          assert.match(error.stdout + error.stderr, /templatePath is not readable/);
          assert.equal(readConfig(homeDir).templatePath, '/tmp/commit-echo-template.md');
          return true;
        },
      );
    } finally {
      chmodSync(unreadablePath, 0o600);
    }
  });
});

test('config set reports unreadable templatePath when parent directory is inaccessible', async (t) => {
  if (platform() === 'win32') {
    t.skip('POSIX permission-mode unreadable directory check is not portable on Windows');
    return;
  }

  await withTempHome(async (homeDir) => {
    writeConfig(homeDir, { templatePath: '/tmp/commit-echo-template.md' });
    const privateDir = join(homeDir, 'private-templates');
    mkdirSync(privateDir);
    const unreadablePath = join(privateDir, 'prompt-template.md');
    writeFileSync(unreadablePath, 'System: {{branch}}\nUser: {{diff}}\n', 'utf-8');
    chmodSync(privateDir, 0o000);

    try {
      await assert.rejects(
        () => runConfigWithArgs(homeDir, ['set', 'templatePath', unreadablePath]),
        (error) => {
          assert.equal(error.code, 1);
          assert.match(error.stdout + error.stderr, /templatePath is not readable/);
          assert.equal(readConfig(homeDir).templatePath, '/tmp/commit-echo-template.md');
          return true;
        },
      );
    } finally {
      chmodSync(privateDir, 0o700);
    }
  });
});

test('config set preserves surrounding whitespace for template values', async () => {
  await withTempHome(async (homeDir) => {
    writeConfig(homeDir);

    await runConfigWithArgs(homeDir, ['set', 'systemPromptTemplate', '  keep surrounding whitespace  ']);
    const config = readConfig(homeDir);

    assert.equal(config.systemPromptTemplate, '  keep surrounding whitespace  ');
  });
});

test('config set does not persist environment-only overrides for other keys', async () => {
  await withTempHome(async (homeDir) => {
    writeConfig(homeDir);

    await execFileAsync(process.execPath, ['dist/index.js', '--no-color', 'config', 'set', 'model', 'gpt-4.1-mini'], {
      env: {
        ...envFor(homeDir),
        COMMIT_ECHO_API_KEY: 'sk-env-only-secret',
      },
    });

    const config = readConfig(homeDir);

    assert.equal(config.model, 'gpt-4.1-mini');
    assert.equal(config.apiKey, 'sk-test-secret-value');
  });
});
