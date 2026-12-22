#!/usr/bin/env node
// `make restart` - restart every bridge this machine runs without unloading any
// job. The work happens in a detached worker because a bridge's own agent can
// run this: restarting the bridge that hosts that agent stops its process, and
// an inline bootout loop would be interrupted before the bootstrap ran. The
// worker survives the caller, and each bridge is restarted by the supervisor
// (`kickstart -k` / `systemctl restart`) so a half-finished restart never leaves
// a service unloaded.

import { spawn } from 'node:child_process';
import { appendFile, mkdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import process from 'node:process';

import { restartBridge } from '../bridge/src/daemon.mjs';
import { listBridges } from '../bridge/src/instances.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = fileURLToPath(import.meta.url);

// The free bridge is the checkout's own `.env` and is most often the one hosting
// the agent that asked for a restart. Restart the other bridges first and it last,
// so that agent has the longest time to finish its turn before its process stops.
export function orderBridges(bridges = []) {
  return [...bridges.filter((bridge) => bridge.id), ...bridges.filter((bridge) => !bridge.id)];
}

export async function restartAll({ dir, list = listBridges, restart = restartBridge, deps = {}, log = () => {} } = {}) {
  const bridges = orderBridges(await list({ dir }));
  const results = [];
  for (const bridge of bridges) {
    const result = restart({
      ...deps,
      id: bridge.id,
      envFile: bridge.id ? bridge.envPath : '',
    });
    const row = { name: bridge.name, ...result };
    results.push(row);
    await log(
      `${row.ok ? 'restarted' : 'could not restart'} ${bridge.name}` +
        `${row.pid ? ` (pid ${row.pid})` : ''}${row.error ? `: ${row.error}` : ''}`,
    );
  }
  return results;
}

export function scheduleRestartAll({ root = ROOT, spawnImpl = spawn, execPath = process.execPath, delayMs = 0 } = {}) {
  let child;
  try {
    child = spawnImpl(execPath, [SCRIPT, '--worker'], {
      cwd: root,
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, GATELANE_RESTART_DELAY_MS: String(delayMs) },
    });
  } catch (error) {
    return { ok: false, pid: 0, error: error?.message ?? String(error) };
  }
  if (!child?.pid) return { ok: false, pid: 0, error: 'the restart worker did not start' };
  child.unref?.();
  return { ok: true, pid: child.pid };
}

async function writeRestartLog(root, line) {
  try {
    const logPath = join(root, 'logs', 'restart.log');
    await mkdir(dirname(logPath), { recursive: true });
    await appendFile(logPath, `${new Date().toISOString()} ${line}\n`);
  } catch {
    // the restart happens even if its log cannot be written
  }
}

export async function runRestart({ argv = process.argv.slice(2), root = ROOT, ...rest } = {}) {
  if (argv.includes('--worker')) {
    const delayMs = Number(process.env.GATELANE_RESTART_DELAY_MS || 0);
    if (Number.isFinite(delayMs) && delayMs > 0) await new Promise((done) => setTimeout(done, delayMs));
    const results = await restartAll({ ...rest, log: (line) => writeRestartLog(root, line) });
    return { worker: true, results, code: results.every((row) => row.ok) ? 0 : 1 };
  }
  const delayMs = Number(process.env.GATELANE_RESTART_DELAY_MS || 1500);
  const scheduled = scheduleRestartAll({ root, delayMs });
  if (!scheduled.ok) return { worker: false, ok: false, error: scheduled.error, code: 1 };
  return { worker: false, ok: true, pid: scheduled.pid, code: 0 };
}

export async function main() {
  const result = await runRestart();
  if (!result.worker) {
    if (result.ok) {
      console.log(`Restarting all bridges in the background (worker ${result.pid}). Log: ${join('logs', 'restart.log')}`);
    } else {
      console.error(result.error);
    }
  }
  process.exitCode = result.code;
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === SCRIPT;
if (invokedDirectly) {
  main().catch((error) => {
    console.error(error?.stack ?? error);
    process.exitCode = 1;
  });
}
