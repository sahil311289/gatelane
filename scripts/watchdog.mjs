#!/usr/bin/env node
// Checks a bridge (or every bridge on this machine) for the failures that used
// to go quiet: a Hermes chat session wedged behind a lost turn, a dead bridge
// process, queued replies that stopped sending, or a Telegram flood wait.
//
// Runs as a Hermes gateway cron script (no-agent): empty output stays silent, so
// it speaks only when a bridge needs attention. Each bridge's job checks that
// bridge (`--bridge <name>`) and delivers to that bridge's own chat.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { bridgePaths, isAlive, readBridgePid } from '../bridge/src/daemon.mjs';
import { readEnvFile } from '../bridge/src/env.mjs';
import { gatelaneHome, listBridges } from '../bridge/src/instances.mjs';
import { statePath } from '../bridge/src/state.mjs';
import { inspectBridge } from '../bridge/src/watchdog.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const LOOKBACK_MS = 2 * 60 * 60 * 1000;
const LOG_TAIL_BYTES = 256 * 1024;

function flagValue(argv, flag) {
  const index = argv.indexOf(flag);
  if (index < 0) return null;
  const value = argv[index + 1];
  return value === undefined ? '' : value;
}

function readIfExists(path, { tail = 0 } = {}) {
  try {
    const text = readFileSync(path, 'utf8');
    return tail > 0 && text.length > tail ? text.slice(-tail) : text;
  } catch {
    return '';
  }
}

// The pid of the bridge's persistent service (launchd on macOS, systemd on
// Linux). A pid file can be stale after the supervisor restarts the bridge, so
// the service is asked first and the pid file is only the fallback.
function servicePid(label, unit) {
  try {
    if (process.platform === 'darwin') {
      const out = spawnSync('launchctl', ['list', label], { encoding: 'utf8' });
      if (out.status !== 0) return 0;
      const text = String(out.stdout ?? '');
      const modern = /"PID"\s*=\s*(\d+)/.exec(text);
      if (modern) return Number(modern[1]) || 0;
      const legacy = /^\s*(\d+)\s+\S+\s+\S+\s*$/m.exec(text);
      return legacy ? Number(legacy[1]) || 0 : 0;
    }
    if (process.platform === 'linux') {
      const out = spawnSync('systemctl', ['--user', 'show', '-p', 'MainPID', '--value', unit], { encoding: 'utf8' });
      if (out.status !== 0) return 0;
      return Number(String(out.stdout).trim()) || 0;
    }
  } catch {
    // no service manager: fall back to the pid file
  }
  return 0;
}

export async function runWatchdog({
  argv = process.argv.slice(2),
  home = homedir(),
  now = Date.now(),
  root = ROOT,
  list = listBridges,
  log = (line) => console.log(line),
} = {}) {
  const pick = flagValue(argv, '--bridge');
  const bridges = await list({ dir: gatelaneHome(home) });
  const lines = [];
  for (const bridge of bridges) {
    if (pick !== null && pick !== bridge.name) continue;
    let values = {};
    try {
      values = (await readEnvFile(bridge.envPath)).values ?? {};
    } catch {
      values = {};
    }
    const { logPath, pidPath, label, unit } = bridgePaths(root, { id: bridge.id });
    const watchDir = join(gatelaneHome(home), 'watchdog');
    const markPath = join(watchDir, `${bridge.name || 'main'}.json`);
    let mark = {};
    try {
      mark = JSON.parse(readFileSync(markPath, 'utf8')) ?? {};
    } catch {
      mark = {};
    }
    const since = Math.max(Number(mark.at) || 0, now - LOOKBACK_MS);
    const live = servicePid(label, unit) || Number(readBridgePid(pidPath)) || 0;
    const report = inspectBridge({
      stateText: readIfExists(statePath(values)),
      logText: readIfExists(logPath, { tail: LOG_TAIL_BYTES }),
      hasPid: Boolean(live) || existsSync(pidPath),
      pid: live,
      running: isAlive(live),
      now,
      since,
      lastStuck: String(mark.stuck || ''),
      lastFlood: String(mark.flood || ''),
      firstRun: !Number(mark.at),
    });
    for (const issue of report.issues) lines.push(`${bridge.name}: ${issue.text}`);
    try {
      mkdirSync(watchDir, { recursive: true });
      writeFileSync(markPath, JSON.stringify({ at: now, stuck: report.stuck, flood: report.floodKey }, null, 2));
    } catch {
      // reporting still works without the watermark
    }
  }
  for (const line of lines) log(line);
  return { ok: true, lines };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runWatchdog().catch((error) => {
    console.error(error?.stack ?? error);
    process.exitCode = 1;
  });
}
