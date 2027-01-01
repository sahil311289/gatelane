#!/usr/bin/env node
// One-time (and repeatable) setup for bridge cron routing:
//   ensure  - create/refresh the per-bridge Hermes profile for every bridge
//   install - install the persistent launchd/systemd cron ticker
//   migrate - move bridge-owned cron jobs from the host profile to their bridge
//   all     - ensure, install, migrate
//
// A bridge's cron jobs live in its own Hermes profile (named from its bot
// token), so they report back through that bridge's Telegram bot.

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { readEnvFile } from '../bridge/src/env.mjs';
import {
  ensureBridgeHermesProfile,
  ensureCronTicker,
} from '../bridge/src/hermes-profile.mjs';
import { bridgeHermesHome } from '../bridge/src/hermes.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function bridgeEnvPaths(root = ROOT, home = homedir()) {
  const paths = [];
  const free = join(root, '.env');
  if (existsSync(free)) paths.push({ id: '', envPath: free });
  const configRoot = join(home, '.config', 'gatelane', 'bridges');
  let ids = [];
  try {
    ids = readdirSync(configRoot).sort();
  } catch {
    ids = [];
  }
  for (const id of ids) {
    const envPath = join(configRoot, id, '.env');
    if (existsSync(envPath)) paths.push({ id, envPath });
  }
  return paths;
}

export async function loadBridges(root = ROOT, home = homedir()) {
  const bridges = [];
  for (const entry of bridgeEnvPaths(root, home)) {
    const { values } = await readEnvFile(entry.envPath);
    if (!values.TELEGRAM_BOT_TOKEN) continue;
    bridges.push({
      id: entry.id,
      envPath: entry.envPath,
      values,
      repos: reposOf(values),
    });
  }
  return bridges;
}

export function reposOf(values = {}) {
  const raw = [values.AGENT_REPO, values.AGENT_REPOS, values.QUEUE_REPO]
    .filter(Boolean)
    .flatMap((value) => String(value).split(/[|,]/))
    .map((value) => value.trim())
    .filter(Boolean)
    .map((value) => resolve(value));
  return [...new Set(raw)].sort((a, b) => b.length - a.length);
}

function underRepo(path, repo) {
  const full = resolve(String(path));
  return full === repo || full.startsWith(`${repo}/`);
}

function mentionsRepo(text, repo) {
  const escaped = repo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`${escaped}(?![A-Za-z0-9_-])`).test(String(text ?? ''));
}

// The bridge that owns a job: an explicit "notification must go to the X
// bridge" note first, then its workdir, else the most specific repo path named
// in the prompt.
export function ownerBridge(job, bridges) {
  const note = String(job.prompt ?? '').match(/notification must go to the\s+(.+?)\s+bridge/i);
  if (note) {
    const wanted = note[1].toLowerCase().replace(/[^a-z0-9]+/g, '');
    for (const bridge of bridges) {
      const names = [bridge.id || 'main', ...bridge.repos.map((repo) => repo.split('/').pop())]
        .map((name) => String(name).toLowerCase().replace(/[^a-z0-9]+/g, ''));
      if (names.includes(wanted)) return bridge;
    }
  }
  let best = null;
  let bestLength = -1;
  for (const bridge of bridges) {
    for (const repo of bridge.repos) {
      let matched = false;
      if (job.workdir && underRepo(job.workdir, repo)) matched = true;
      else if (mentionsRepo(job.prompt, repo)) matched = true;
      if (matched && repo.length > bestLength) {
        best = bridge;
        bestLength = repo.length;
      }
    }
  }
  return best;
}

function readJobs(path) {
  if (!existsSync(path)) return { jobs: [], updated_at: null };
  const parsed = JSON.parse(readFileSync(path, 'utf8'));
  if (Array.isArray(parsed)) return { jobs: parsed, updated_at: null };
  return { jobs: Array.isArray(parsed.jobs) ? parsed.jobs : [], updated_at: parsed.updated_at ?? null };
}

function writeJobs(path, data) {
  const temp = `${path}.tmp-${process.pid}`;
  writeFileSync(temp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, path);
}

export function migrateBridgeCrons({
  home = homedir(),
  bridges,
  defaultJobsPath = join(home, '.hermes', 'cron', 'jobs.json'),
  log = () => {},
} = {}) {
  if (!existsSync(defaultJobsPath)) return { moved: [], error: 'no default cron store' };
  const store = readJobs(defaultJobsPath);
  const keep = [];
  const moved = [];
  const backups = new Set();
  for (const job of store.jobs) {
    const bridge = ownerBridge(job, bridges);
    if (!bridge) {
      keep.push(job);
      continue;
    }
    const dir = bridgeHermesHome(bridge.values, home);
    const profileJobsPath = join(dir, 'cron', 'jobs.json');
    if (!backups.has(profileJobsPath)) {
      if (existsSync(profileJobsPath)) writeJobs(`${profileJobsPath}.bak-${Date.now()}`, readJobs(profileJobsPath));
      backups.add(profileJobsPath);
    }
    const profileStore = readJobs(profileJobsPath);
    if (!profileStore.jobs.some((entry) => entry.id === job.id)) profileStore.jobs.push(job);
    profileStore.updated_at = new Date().toISOString();
    writeJobs(profileJobsPath, profileStore);
    moved.push({ id: job.id, name: job.name || job.id, bridge: bridge.id || 'main' });
    log(`moved ${job.id} (${job.name || job.id}) to bridge ${bridge.id || 'main'}`);
  }
  if (moved.length) {
    const backup = `${defaultJobsPath}.bak-${Date.now()}`;
    writeFileSync(backup, readFileSync(defaultJobsPath), { mode: 0o600 });
    writeJobs(defaultJobsPath, { ...store, jobs: keep, updated_at: new Date().toISOString() });
  }
  return { moved };
}

export async function ensureAllProfiles({ root = ROOT, home = homedir(), runCommand = spawnSync, log = console.log } = {}) {
  const bridges = await loadBridges(root, home);
  const results = [];
  for (const bridge of bridges) {
    const result = ensureBridgeHermesProfile(bridge.values, {
      home,
      runCommand,
      command: bridge.values.HERMES_COMMAND || 'hermes',
      bridgeName: bridge.id || 'main',
      bridgeEnvPath: bridge.envPath,
      log,
    });
    results.push({ id: bridge.id || 'main', ...result });
    log(`${bridge.id || 'main'}: ${result.ok ? `profile ${result.name}${result.created ? ' (created)' : ''}` : result.error}`);
  }
  return results;
}

async function main(argv = process.argv.slice(2)) {
  const action = argv[0] || 'all';
  const log = (line) => console.log(line);
  if (action === 'ensure' || action === 'all') {
    const results = await ensureAllProfiles({ log });
    if (results.some((entry) => !entry.ok)) process.exitCode = 1;
  }
  if (action === 'install' || action === 'all') {
    const result = ensureCronTicker({ root: ROOT, home: homedir(), log });
    log(result.ok ? `cron ticker: ${result.label || result.plistPath || result.timerPath}` : `cron ticker: ${result.error}`);
    if (!result.ok) process.exitCode = 1;
  }
  if (action === 'migrate' || action === 'all') {
    const bridges = await loadBridges();
    const result = migrateBridgeCrons({ bridges, log });
    log(`migrated ${result.moved.length} cron job(s)`);
  }
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  main().catch((error) => {
    console.error(error?.stack || error);
    process.exitCode = 1;
  });
}
