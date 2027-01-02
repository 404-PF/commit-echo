#!/usr/bin/env node

import { outro } from '@clack/prompts';
import { Command } from 'commander';
import pc from 'picocolors';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { initCommand } from './commands/init.js';
import { suggestCommand } from './commands/suggest.js';
import { historyCommand } from './commands/history.js';
import { configCommand, configSetCommand } from './commands/config.js';
import { getErrorMessage } from './utils/errors.js';
import { batchCommand } from './commands/batch.js';
import { completionCommand } from './commands/completion.js';
import { getAvailableTemplateVars } from './llm/prompt.js';
import { runHookByName } from './git/hook.js';
import {
  AUTO_DESCRIPTION,
  COMMIT_DESCRIPTION,
  CONFIG_JSON_DESCRIPTION,
  DRY_RUN_DESCRIPTION,
  HISTORY_JSON_DESCRIPTION,
  INSTALL_HOOK_DESCRIPTION,
  MAX_DIFF_SIZE_DESCRIPTION,
  MODEL_DESCRIPTION,
  NO_COLOR_DESCRIPTION,
  NO_COMMIT_DESCRIPTION,
  RECURSIVE_DESCRIPTION,
  SHOW_DIFF_DESCRIPTION,
  STREAM_DESCRIPTION,
  SUGGEST_YES_DESCRIPTION,
  UNINSTALL_HOOK_DESCRIPTION,
  VERBOSE_DESCRIPTION,
  YES_DESCRIPTION,
} from './cli/descriptions.js';

function isAutoAccept(opts: { yes?: boolean; auto?: boolean }): boolean {
  return Boolean(opts.yes || opts.auto);
}

type CliCommandResult = void | boolean;
type CliCommandAction = () => CliCommandResult | Promise<CliCommandResult>;

async function runCliCommand(action: CliCommandAction, options: { json?: boolean } = {}): Promise<void> {
  try {
    const result = await action();
    if (result === false) {
      process.exitCode = 1;
    }
  } catch (err) {
    const message = getErrorMessage(err);
    if (options.json) {
      console.log(JSON.stringify({ error: message }, null, 2));
    } else {
      outro(pc.red(message));
    }
    process.exitCode = 1;
  }
}

const __dirname = dirname(fileURLToPath(import.meta.url));
let pkg: { version?: string; description?: string } | undefined;
try {
  pkg = JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf-8'));
} catch {
  pkg = undefined;
}

const program = new Command();
program
  .option('-y, --yes', YES_DESCRIPTION)
  .option('--auto', AUTO_DESCRIPTION)
  .option('--no-color', NO_COLOR_DESCRIPTION);

program.name('commit-echo');
if (pkg?.version) {
  program.version(pkg.version);
}
const description = pkg == null ? '' : (pkg.description ?? 'LLM-powered Git commit message assistant');
program.description(description).addHelpText(
  'after',
  `
${pc.dim('Examples:')}
  ${pc.cyan('commit-echo')}           Suggest and commit staged changes
  ${pc.cyan('commit-echo --yes')}       Auto-select and commit first suggestion
  ${pc.cyan('commit-echo init')}      Run interactive setup wizard
  ${pc.cyan('commit-echo config')}    View current configuration
  ${pc.cyan('commit-echo config set model gpt-4.1')} Set a config value
  ${pc.cyan('commit-echo config --json')} Output configuration as JSON
  ${pc.cyan('commit-echo suggest')}    Generate suggestions without committing
  ${pc.cyan('commit-echo suggest --yes')} Auto-select first suggestion (no commit)
  ${pc.cyan('commit-echo history')}   View learned style profile and history
  ${pc.cyan('commit-echo history --json')} Output learned history data as JSON
  ${pc.cyan('commit-echo batch')}     Process all git repos in current directory
  ${pc.cyan('commit-echo batch --recursive')} Search subdirectories for repos
  ${pc.cyan('commit-echo batch --yes')} Auto-commit repos with staged changes
  ${pc.cyan('commit-echo completion')} Generate shell completion scripts

${pc.dim('Custom prompt template variables:')}
  ${getAvailableTemplateVars()
    .split('\n')
    .map((l) => `  ${pc.dim(l)}`)
    .join('\n')}
  ${pc.dim('Set systemPromptTemplate / userPromptTemplate in config.json')}
`,
);

program
  .command('init')
  .description('Run interactive setup wizard to configure provider and model')
  .option('--install-hook', INSTALL_HOOK_DESCRIPTION)
  .option('--uninstall-hook', UNINSTALL_HOOK_DESCRIPTION)
  .action(async (options) => {
    await runCliCommand(() =>
      initCommand({
        installHook: Boolean(options.installHook),
        uninstallHook: Boolean(options.uninstallHook),
      }),
    );
  });

const configCliCommand = program
  .command('config')
  .description('View current configuration')
  .option('--json', CONFIG_JSON_DESCRIPTION)
  .action(async (options) => {
    await runCliCommand(() => configCommand({ json: Boolean(options.json) }), { json: Boolean(options.json) });
  });

configCliCommand
  .command('set')
  .description('Update one configuration value. Warning: values such as apiKey may be visible in shell history.')
  .argument('<key>', 'Configuration key to update')
  .argument('<value>', 'New value')
  .addHelpText(
    'after',
    `\n${pc.yellow('Security note:')} Passing ${pc.cyan('apiKey')} on the command line may expose it via shell history or process inspection. Prefer ${pc.cyan('commit-echo init')} or environment variables for secrets.`,
  )
  .action(async (key: string, value: string) => {
    await runCliCommand(() => configSetCommand(key, value));
  });

program
  .command('suggest')
  .description('Generate commit suggestions (use --commit to create a commit)')
  .option('--commit', COMMIT_DESCRIPTION, false)
  .option('-y, --yes', SUGGEST_YES_DESCRIPTION)
  .option('-v, --verbose', VERBOSE_DESCRIPTION)
  .option('-d, --show-diff', SHOW_DIFF_DESCRIPTION)
  .option('-m, --model <model>', MODEL_DESCRIPTION)
  .option('--max-diff-size <n>', MAX_DIFF_SIZE_DESCRIPTION)
  .option('--stream', STREAM_DESCRIPTION)
  .option('-n, --dry-run', DRY_RUN_DESCRIPTION)
  .option('--no-commit', NO_COMMIT_DESCRIPTION)
  .option('--auto', AUTO_DESCRIPTION)
  .action(async (options, command) => {
    await runCliCommand(async () => {
      const globalAutoAccept = isAutoAccept(program.opts());
      const noCommit = command.getOptionValueSource('commit') === 'cli' && options.commit === false;
      return suggestCommand({
        commit: options.commit,
        autoCommit: isAutoAccept(options) || globalAutoAccept,
        verbose: Boolean(options.verbose),
        showDiff: Boolean(options.showDiff),
        model: options.model,
        maxDiffSize: options.maxDiffSize,
        stream: Boolean(options.stream),
        dryRun: Boolean(options.dryRun),
        noCommit,
      });
    });
  });

program
  .command('history')
  .description('View learned style profile and recent commit history')
  .option('--json', HISTORY_JSON_DESCRIPTION)
  .action(async (options) => {
    await runCliCommand(() => historyCommand({ json: Boolean(options.json) }), { json: Boolean(options.json) });
  });

program
  .command('batch')
  .description('Process multiple git repositories in batch mode')
  .argument('[directory]', 'Directory to scan for git repositories')
  .option('-r, --recursive', RECURSIVE_DESCRIPTION)
  .option('-v, --verbose', VERBOSE_DESCRIPTION)
  .option('-y, --yes', YES_DESCRIPTION)
  .option('--auto', AUTO_DESCRIPTION)
  .action(async (directory, options) => {
    await runCliCommand(async () => {
      const globalAutoAccept = isAutoAccept(program.opts());
      return batchCommand({
        directory: directory || undefined,
        recursive: Boolean(options.recursive),
        verbose: Boolean(options.verbose),
        yes: isAutoAccept(options) || globalAutoAccept,
      });
    });
  });

program
  .command('completion')
  .description('Generate shell completion scripts for bash, zsh, fish, and powershell')
  .argument('[shell]', 'Target shell: bash, zsh, fish, or powershell')
  .action(async (shell?: string) => {
    await runCliCommand(() => completionCommand(shell, { version: Boolean(pkg?.version) }));
  });

const hookCommand = new Command('hook')
  .description('Internal Git hook entry point')
  .argument('<hook-name>', 'Git hook name')
  .argument('[message-file]', 'Commit message file path provided by Git')
  .argument('[source]', 'Commit message source provided by Git')
  .argument('[sha]', 'Commit SHA provided by Git')
  .action(async (hookName: string, messageFile?: string, source?: string, sha?: string) => {
    await runCliCommand(() => runHookByName(hookName, { messageFile, source, sha }));
  });

program.addCommand(hookCommand, { hidden: true });

program.action(async () => {
  await runCliCommand(async () => {
    return suggestCommand({ commit: true, autoCommit: isAutoAccept(program.opts()) });
  });
});

program.parse(process.argv);
