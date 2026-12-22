// Automatic weekly/after-failure full harness tuning: once in a while, after a
// failed gate or a rework, start `scripts/tune.mjs` in the background. One run
// per queue per AUTO_TUNE_HOURS (default 168 = weekly); 0 turns it off.

import { spawn } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

export const DEFAULT_TUNE_HOURS = 168;

export function autoTuneHours(values = {}) {
  const raw = String(values.AUTO_TUNE_HOURS ?? process.env.AUTO_TUNE_HOURS ?? '').trim();
  if (raw === '') return DEFAULT_TUNE_HOURS;
  if (['off', 'false', 'no', '0'].includes(raw.toLowerCase())) return 0;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_TUNE_HOURS;
}

export function autoTuneEnabled(values = {}) {
  const raw = String(values.AUTO_TUNE ?? process.env.AUTO_TUNE ?? '').trim().toLowerCase();
  if (['off', 'false', '0', 'no'].includes(raw)) return false;
  return autoTuneHours(values) > 0;
}

export function autoTuneStatePath(queueRoot) {
  return join(queueRoot, '.gatelane', 'tune', 'auto.json');
}

export async function shouldAutoTune({
  values = {},
  queueRoot = '',
  gatePassed = false,
  rework = false,
  now = Date.now(),
  statePath = '',
} = {}) {
  if (!autoTuneEnabled(values)) return { ok: false, reason: 'automatic tuning is off' };
  if (gatePassed && !rework) return { ok: false, reason: 'only failed or reworked tasks trigger full tuning' };
  if (!queueRoot) return { ok: false, reason: 'no queue repo' };
  const path = statePath || autoTuneStatePath(queueRoot);
  let last = 0;
  try {
    last = Number(JSON.parse(await readFile(path, 'utf8')).lastStartedAt) || 0;
  } catch {
    // never run is the normal first state
  }
  const interval = autoTuneHours(values) * 60 * 60 * 1000;
  if (last && now - last < interval) {
    const hours = Math.max(1, Math.round((now - last) / 3_600_000));
    return { ok: false, reason: `last automatic tune was ${hours}h ago` };
  }
  return { ok: true, path };
}

export async function maybeStartAutoTune({
  values = {},
  ctx = {},
  queueRoot = '',
  task = '',
  gatePassed = true,
  rework = false,
  now = Date.now(),
} = {}) {
  const queue = String(queueRoot || values.QUEUE_REPO || '').trim() || values.AGENT_REPO || '';
  if (!queue || !ctx.envPath) return { started: false, reason: 'no env path for the sidecar' };
  const check = await shouldAutoTune({ values, queueRoot: queue, gatePassed, rework, now });
  if (!check.ok) return { started: false, reason: check.reason };
  const tuneDir = join(queue, '.gatelane', 'tune');
  const logPath = join(tuneDir, 'auto.log');
  await mkdir(tuneDir, { recursive: true });
  await writeFile(
    check.path,
    `${JSON.stringify({ lastStartedAt: now, task: String(task).split('\n')[0].slice(0, 100) }, null, 2)}\n`,
    'utf8',
  );
  const args = [
    join(ROOT, 'scripts', 'tune.mjs'),
    '--env',
    ctx.envPath,
    '--repo',
    String(values.AGENT_REPO || ''),
    '--queue-repo',
    queue,
    '--queue-file',
    String(values.QUEUE_FILE || 'QUEUE.md'),
    '--gate',
    String(values.GATE_COMMAND || 'true'),
    '--base',
    String(values.GIT_BASE_BRANCH || 'main'),
    '--task',
    String(task || ''),
  ];
  if (ctx.spawnTune) {
    const spawned = await ctx.spawnTune({ args, cwd: ROOT, logPath });
    return { started: spawned?.ok !== false, reason: spawned?.error || '', logPath };
  }
  let fd = null;
  try {
    fd = openSync(logPath, 'a');
  } catch {
    fd = null;
  }
  try {
    const child = spawn(process.execPath, args, {
      cwd: ROOT,
      detached: true,
      stdio: ['ignore', fd ?? 'ignore', fd ?? 'ignore'],
      env: { ...process.env, GATELANE_ENV: ctx.envPath },
    });
    child.unref();
    return { started: true, logPath };
  } catch (error) {
    return { started: false, reason: error?.message ?? String(error), logPath };
  } finally {
    if (fd != null) {
      try {
        closeSync(fd);
      } catch {
        // already closed
      }
    }
  }
}
