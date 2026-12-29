import { intro, outro } from '@clack/prompts';
import pc from 'picocolors';
import { loadConfig, configExists } from '../config/store.js';
import { buildProfileFromEntries, formatProfile, loadEntries, countEntries } from '../history/store.js';
import type { CommitEntry, StyleProfile } from '../types.js';

const RECENT_COMMIT_COUNT = 5;

type HistoryCommandOptions = {
  json?: boolean;
};

type HistoryJsonOutput = {
  profile: StyleProfile | null;
  recentCommits: CommitEntry[];
  totalCommits: number;
};

type HistorySnapshot =
  | { status: 'no-config' }
  | { status: 'empty' }
  | { status: 'ok'; profile: StyleProfile; recentCommits: CommitEntry[]; totalCommits: number };

/** Load config, profile, and recent commits (oldest first) once for both output modes. */
async function loadHistorySnapshot(): Promise<HistorySnapshot> {
  if (!configExists()) {
    return { status: 'no-config' };
  }

  const config = await loadConfig();
  const total = await countEntries();

  if (total === 0) {
    // Scan so corrupted-row warnings still surface when no valid entries exist.
    await loadEntries(1);
    return { status: 'empty' };
  }

  const entries = await loadEntries(Math.max(config.historySize, RECENT_COMMIT_COUNT));
  const profile = buildProfileFromEntries(entries.slice(0, config.historySize));
  const recentCommits = entries.slice(0, RECENT_COMMIT_COUNT).reverse();

  return { status: 'ok', profile, recentCommits, totalCommits: total };
}

/** Build the script-friendly payload used by `commit-echo history --json`. */
async function getHistoryJsonOutput(): Promise<HistoryJsonOutput> {
  const snapshot = await loadHistorySnapshot();

  if (snapshot.status !== 'ok') {
    return { profile: null, recentCommits: [], totalCommits: 0 };
  }

  return {
    profile: snapshot.profile,
    recentCommits: snapshot.recentCommits,
    totalCommits: snapshot.totalCommits,
  };
}

/** Render commit history either as human CLI output or machine-readable JSON. */
export async function historyCommand(options: HistoryCommandOptions = {}): Promise<void> {
  if (options.json) {
    console.log(JSON.stringify(await getHistoryJsonOutput(), null, 2));
    return;
  }

  intro(pc.bold(pc.cyan('commit-echo history')));

  const snapshot = await loadHistorySnapshot();

  if (snapshot.status === 'no-config') {
    outro(pc.yellow('No configuration found. Run `commit-echo init` first.'));
    return;
  }

  if (snapshot.status === 'empty') {
    outro(pc.yellow('No commit history yet. Commit messages will be saved after you accept suggestions.'));
    return;
  }

  console.log(pc.bold('\n📊  Style Profile\n'));
  console.log(pc.dim(formatProfile(snapshot.profile)));
  console.log();

  if (snapshot.recentCommits.length > 0) {
    console.log(pc.bold('📝  Recent Commits\n'));
    for (const entry of snapshot.recentCommits) {
      const date = new Date(entry.timestamp).toLocaleDateString();
      const firstLine = entry.message.split('\n')[0] ?? '';
      console.log(`  ${pc.dim(date)} ${firstLine}`);
    }
    console.log();
  }

  outro(`Total commits tracked: ${pc.bold(String(snapshot.totalCommits))}`);
}
