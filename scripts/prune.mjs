#!/usr/bin/env node
// `make prune` - remove old Cline session folders (and old log files) without
// touching a session the bridge is still using. Active/running sessions and any
// session named in a queue repo's .gatelane/state.json are always kept.

import { lstat, readdir, readFile, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { parseEnv } from '../bridge/src/env.mjs';

const ROOT = resolve(fileURLToPath(new URL('.', import.meta.url)), '..');

async function readJson(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return null;
  }
}

function addStateIds(ids, state) {
  if (!state || typeof state !== 'object') return;
  if (state.clineSessionId) ids.add(String(state.clineSessionId));
  if (state.sessions && typeof state.sessions === 'object') {
    for (const value of Object.values(state.sessions)) {
      if (value) ids.add(String(value));
    }
  }
}

async function envQueueRoots({ home, includeRootEnv }) {
  const roots = new Set();
  const dir = join(home, '.config', 'gatelane', 'bridges');
  let entries = [];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    entries = [];
  }
  const files = entries.filter((entry) => entry.isDirectory()).map((entry) => join(dir, entry.name, '.env'));
  if (includeRootEnv) files.push(join(ROOT, '.env'));
  for (const file of files) {
    let values;
    try {
      values = parseEnv(await readFile(file, 'utf8')).values;
    } catch {
      continue;
    }
    const root = String(values.QUEUE_REPO || '').trim() || String(values.AGENT_REPO || '').trim();
    if (root) roots.add(root);
  }
  return roots;
}

// Every session id referenced by a bridge state file. States live in each
// queue repo; we find them via bridge .env files and also by scanning ~/work.
export async function protectedSessionIds({ home = homedir(), workDir = join(home, 'work'), includeRootEnv } = {}) {
  const ids = new Set();
  const stateRoots = new Set();
  let entries = [];
  try {
    entries = await readdir(workDir, { withFileTypes: true });
  } catch {
    entries = [];
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    stateRoots.add(join(workDir, entry.name));
  }
  const useRootEnv = includeRootEnv ?? home === homedir();
  for (const root of await envQueueRoots({ home, includeRootEnv: useRootEnv })) stateRoots.add(root);
  for (const root of stateRoots) {
    addStateIds(ids, await readJson(join(root, '.gatelane', 'state.json')));
  }
  return ids;
}

async function treeInfo(dir) {
  let bytes = 0;
  let latest = 0;
  const walk = async (path) => {
    let entries = [];
    try {
      entries = await readdir(path, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(path, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        try {
          const info = await stat(full);
          bytes += info.size;
          latest = Math.max(latest, info.mtimeMs);
        } catch {
          // raced with a writer; ignore
        }
      }
    }
  };
  await walk(dir);
  try {
    const info = await stat(dir);
    latest = Math.max(latest, info.mtimeMs);
  } catch {
    // gone
  }
  return { bytes, latest };
}

export async function pruneClineSessions({
  home = homedir(),
  workDir = join(home, 'work'),
  sessionsDir = join(home, '.cline', 'data', 'sessions'),
  logsDir = join(home, '.cline', 'data', 'logs'),
  olderThanDays = 7,
  now = Date.now(),
  dryRun = false,
  logs = true,
} = {}) {
  const days = Number(olderThanDays);
  if (!Number.isFinite(days) || days < 1) return { ok: false, error: 'olderThanDays must be at least 1' };
  const cutoff = now - days * 86_400_000;
  const keptIds = await protectedSessionIds({ home, workDir });
  const summary = {
    ok: true,
    olderThanDays: days,
    dryRun,
    sessions: { scanned: 0, removed: 0, kept: 0, protected: 0, running: 0, recent: 0, bytes: 0 },
    logs: { removed: 0, bytes: 0 },
    removedIds: [],
  };
  let entries = [];
  try {
    entries = await readdir(sessionsDir, { withFileTypes: true });
  } catch {
    entries = [];
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    summary.sessions.scanned += 1;
    const id = entry.name;
    const dir = join(sessionsDir, id);
    if (keptIds.has(id)) {
      summary.sessions.protected += 1;
      summary.sessions.kept += 1;
      continue;
    }
    const manifest = await readJson(join(dir, `${id}.json`));
    const status = String(manifest?.status ?? '').trim().toLowerCase();
    if (status === 'running') {
      summary.sessions.running += 1;
      summary.sessions.kept += 1;
      continue;
    }
    const info = await treeInfo(dir);
    if (!info.latest || info.latest > cutoff) {
      summary.sessions.recent += 1;
      summary.sessions.kept += 1;
      continue;
    }
    summary.sessions.removed += 1;
    summary.sessions.bytes += info.bytes;
    summary.removedIds.push(id);
    if (!dryRun) await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
  if (logs) {
    let logEntries = [];
    try {
      logEntries = await readdir(logsDir, { withFileTypes: true });
    } catch {
      logEntries = [];
    }
    for (const entry of logEntries) {
      if (!entry.isFile()) continue;
      const full = join(logsDir, entry.name);
      let info;
      try {
        info = await lstat(full);
      } catch {
        continue;
      }
      if (info.mtimeMs > cutoff) continue;
      summary.logs.removed += 1;
      summary.logs.bytes += info.size;
      if (!dryRun) await rm(full, { force: true }).catch(() => {});
    }
  }
  return summary;
}

function parseArgs(argv = process.argv.slice(2)) {
  const options = { olderThanDays: 7, dryRun: false, logs: true, home: homedir(), json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--days' || arg === '--older-than') {
      options.olderThanDays = Number(argv[i + 1]);
      i += 1;
    } else if (arg === '--dry-run') {
      options.dryRun = true;
    } else if (arg === '--no-logs') {
      options.logs = false;
    } else if (arg === '--home') {
      options.home = argv[i + 1];
      i += 1;
    } else if (arg === '--json') {
      options.json = true;
    }
  }
  return options;
}

function formatBytes(n) {
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)} GB`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)} MB`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)} KB`;
  return `${n} B`;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const options = parseArgs();
  const result = await pruneClineSessions({
    home: options.home,
    workDir: join(options.home, 'work'),
    sessionsDir: join(options.home, '.cline', 'data', 'sessions'),
    logsDir: join(options.home, '.cline', 'data', 'logs'),
    olderThanDays: options.olderThanDays,
    dryRun: options.dryRun,
    logs: options.logs !== false,
  });
  if (!result.ok) {
    console.error(result.error);
    process.exitCode = 1;
  } else if (options.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    const s = result.sessions;
    const verb = result.dryRun ? 'would remove' : 'removed';
    console.log(
      `Cline session artifacts (older than ${result.olderThanDays} days): ${verb} ${s.removed} of ${s.scanned} ` +
        `(${formatBytes(s.bytes)}); kept ${s.kept} (${s.protected} referenced by a bridge state, ` +
        `${s.running} running, ${s.recent} recent).`,
    );
    console.log(`Old log files: ${verb} ${result.logs.removed} (${formatBytes(result.logs.bytes)}).`);
    if (result.dryRun) console.log('Dry run: nothing was deleted. Run without --dry-run to apply.');
  }
}
