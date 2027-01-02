// Every bridge runs Hermes under its own profile, named from its bot token.
// That profile keeps the bridge's crons in its own job store and carries the
// bridge's Telegram bot token, so a cron created in a bridge reports back to
// that same bridge instead of the host gateway's bot. The profile is marked
// standalone so the host gateway neither polls the bridge's bot nor ticks its
// store; a small persistent launchd/systemd ticker runs `hermes cron tick` for
// each bridge profile instead.

import { spawn, spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { bridgeHermesHome, bridgeProfileName } from './hermes.mjs';
import { computerUseEnabled, enableComputerUseToolset } from './computer-use-setup.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const CRON_TICK_LABEL = 'dev.gatelane.cron-tick';
export const BRIDGE_PROFILE_PREFIX = 'gatelane-';

function xml(value) {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// Keep the bridge's own bot credentials in the profile's .env, and nothing else
// Telegram-shaped from a previous clone.
export function profileEnvText(text, { token = '', chatId = '' } = {}) {
  let next = String(text ?? '');
  const bot = String(token ?? '').trim();
  const chat = String(chatId ?? '').trim();
  if (bot) next = next.replace(/^TELEGRAM_BOT_TOKEN=.*$/gm, '');
  if (chat) next = next.replace(/^TELEGRAM_HOME_CHANNEL=.*$/gm, '');
  const extra = [];
  if (bot) extra.push(`TELEGRAM_BOT_TOKEN=${bot}`);
  if (chat) extra.push(`TELEGRAM_HOME_CHANNEL=${chat}`);
  if (!extra.length) return next;
  next = next.replace(/\s*$/, '');
  return `${next}\n\n${extra.join('\n')}\n`;
}

// `gateway.standalone: true` keeps the host multiplex gateway from serving this
// profile (it would poll a bot the bridge already polls). The profile gets its
// own persistent launchd/systemd gateway service instead, plus the ticker below
// as a backstop for its cron jobs.
export function profileConfigStandalone(text) {
  let next = String(text ?? '');
  if (/^gateway:\s*$/m.test(next)) {
    if (/^\s+standalone:\s*(true|false)\s*$/m.test(next)) {
      return next.replace(/^(\s+standalone:).*$/m, '$1 true');
    }
    return next.replace(/^gateway:\s*$/m, 'gateway:\n  standalone: true');
  }
  if (/^gateway:\s*\{\s*\}\s*$/m.test(next)) {
    return next.replace(/^gateway:\s*\{\s*\}\s*$/m, 'gateway:\n  standalone: true');
  }
  if (/^gateway:/m.test(next)) {
    if (/^\s+standalone:\s*(true|false)\s*$/m.test(next)) {
      return next.replace(/^(\s+standalone:).*$/m, '$1 true');
    }
    return next.replace(/^gateway:.*$/m, (line) => `${line}\n  standalone: true`);
  }
  return `${next.replace(/\s*$/, '')}\n\ngateway:\n  standalone: true\n`;
}

// A cloned Hermes profile carries whatever model.default the source profile
// had, which may be a local-only model OpenRouter rejects. Every bridge profile
// must name the model this bridge actually uses.
export function profileConfigModel(text, model) {
  const value = String(model ?? '').trim();
  let next = String(text ?? '');
  if (!value) return next;
  const scalar = /^[A-Za-z0-9._/~:-]+$/.test(value) ? value : JSON.stringify(value);
  if (/^model:\s*\{\s*\}\s*$/m.test(next)) {
    return next.replace(/^model:\s*\{\s*\}\s*$/m, `model:\n  default: ${scalar}`);
  }
  const lines = next.split('\n');
  const start = lines.findIndex((line) => /^model:\s*$/.test(line));
  if (start >= 0) {
    let end = start + 1;
    while (end < lines.length && (/^\s+/.test(lines[end]) || lines[end].trim() === '' || lines[end].startsWith('#'))) end += 1;
    let found = false;
    for (let i = start + 1; i < end; i += 1) {
      if (/^\s+default:\s*/.test(lines[i])) {
        lines[i] = `  default: ${scalar}`;
        found = true;
        break;
      }
    }
    if (!found) lines.splice(start + 1, 0, `  default: ${scalar}`);
    return lines.join('\n');
  }
  return `${next.replace(/\s*$/, '')}\n\nmodel:\n  default: ${scalar}\n`;
}

export function bridgeModelFor(values = {}) {
  return String(values.OPENROUTER_CODING_MODEL || values.OPENROUTER_MODEL || values.LOCAL_LLM_MODEL || '').trim();
}

export function bridgeProfileNameFor(values = {}) {
  return bridgeProfileName(values);
}

// The bridge name the watchdog filters on: 'main' for the free checkout bridge,
// or the extra bridge's id (from ~/.config/gatelane/bridges/<id>/.env).
export function bridgeNameFromEnvPath(envPath = '') {
  const match = /[\\/]bridges[\\/]([a-z0-9]+)[\\/]\.env$/.exec(String(envPath ?? '').trim());
  return match ? match[1] : 'main';
}

export const WATCHDOG_JOB_NAME = 'Gatelane guardrail watchdog';
export const WATCHDOG_SCRIPT = 'gatelane-watchdog.sh';
export const WATCHDOG_EVERY = '15m';

export function watchdogScriptText({ nodePath = process.execPath, root = ROOT, bridgeName = 'main' } = {}) {
  return [
    '#!/bin/bash',
    `# Gatelane guardrail watchdog for bridge ${bridgeName}: silent unless this bridge needs attention.`,
    `exec ${nodePath} ${join(root, 'scripts', 'watchdog.mjs')} --bridge ${bridgeName}`,
    '',
  ].join('\n');
}

function readCronJobs(profileDir) {
  const path = join(profileDir, 'cron', 'jobs.json');
  try {
    const data = JSON.parse(readFileSync(path, 'utf8'));
    if (Array.isArray(data)) return data;
    if (Array.isArray(data?.jobs)) return data.jobs;
    if (data?.jobs && typeof data.jobs === 'object') return Object.values(data.jobs);
    if (data && typeof data === 'object') return Object.values(data);
  } catch {
    // no job store yet
  }
  return [];
}

// Every bridge gets its own persistent watchdog cron in its own Hermes profile:
// a no-agent script job that checks only this bridge and delivers to this
// bridge's chat, so a stuck session, dead process or queued reply is noticed
// without anyone opening a terminal. The job lives in the profile's cron store
// and is fired by the persistent gateway service and cron ticker, so it survives
// restarts. Idempotent: an existing job is left alone.
export function ensureWatchdogCron(values = {}, {
  home = homedir(),
  runCommand = spawnSync,
  command = '',
  log = () => {},
  root = ROOT,
  nodePath = process.execPath,
  bridgeName = '',
  bridgeEnvPath = '',
} = {}) {
  const name = bridgeProfileName(values);
  if (!name) return { ok: false, error: 'TELEGRAM_BOT_TOKEN is not set' };
  const dir = bridgeHermesHome(values, home);
  if (!existsSync(dir)) return { ok: false, name, error: 'the bridge profile does not exist yet' };
  const id = String(bridgeName || '').trim() || bridgeNameFromEnvPath(bridgeEnvPath || process.env.GATELANE_ENV || '');
  const scriptPath = join(dir, 'scripts', WATCHDOG_SCRIPT);
  const text = watchdogScriptText({ nodePath, root, bridgeName: id });
  mkdirSync(dirname(scriptPath), { recursive: true });
  const before = existsSync(scriptPath) ? readFileSync(scriptPath, 'utf8') : '';
  if (before !== text) writeFileSync(scriptPath, text, { mode: 0o755 });
  const existing = readCronJobs(dir).find(
    (job) => job?.name === WATCHDOG_JOB_NAME && job?.script === WATCHDOG_SCRIPT,
  );
  if (existing) return { ok: true, name, already: true, jobId: existing.id || '', scriptPath };
  const hermes = String(command || values.HERMES_COMMAND || 'hermes').trim() || 'hermes';
  const env = { ...process.env };
  delete env.HERMES_HOME;
  const args = [
    '--profile', name,
    'cron', 'create', WATCHDOG_EVERY,
    '--name', WATCHDOG_JOB_NAME,
    '--no-agent',
    '--script', WATCHDOG_SCRIPT,
    '--no-wrap-response',
  ];
  const chatId = String(values.TELEGRAM_CHAT_ID || '').trim();
  if (chatId) args.push('--deliver', `telegram:${chatId}`);
  let result;
  try {
    result = runCommand(hermes, args, { encoding: 'utf8', env, timeout: 120_000 });
  } catch (error) {
    return { ok: false, name, error: error?.message ?? String(error), scriptPath };
  }
  if (result?.status !== 0) {
    const detail = String(result?.stderr || result?.stdout || '').trim().split('\n').filter(Boolean).pop() || '';
    const error = detail || `${hermes} --profile ${name} cron create failed`;
    log(`watchdog cron ${name}: ${error}`);
    return { ok: false, name, error, scriptPath };
  }
  return { ok: true, name, created: true, scriptPath };
}

export function ensureBridgeHermesProfile(values = {}, {
  home = homedir(),
  runCommand = spawnSync,
  command = '',
  log = () => {},
  root = ROOT,
  execPath = process.execPath,
  bridgeName = '',
  bridgeEnvPath = '',
} = {}) {
  const name = bridgeProfileName(values);
  if (!name) return { ok: false, error: 'TELEGRAM_BOT_TOKEN is not set' };
  const dir = bridgeHermesHome(values, home);
  const envPath = join(dir, '.env');
  const configPath = join(dir, 'config.yaml');
  let created = false;
  if (!existsSync(configPath)) {
    const hermes = String(command || values.HERMES_COMMAND || 'hermes').trim() || 'hermes';
    const env = { ...process.env };
    delete env.HERMES_HOME;
    let result;
    try {
      result = runCommand(hermes, ['profile', 'create', name, '--clone', '--no-alias'], {
        encoding: 'utf8',
        env,
        timeout: 120_000,
      });
    } catch (error) {
      return { ok: false, name, dir, error: error?.message ?? String(error) };
    }
    if (result?.status !== 0) {
      const detail = String(result?.stderr || result?.stdout || '').trim().split('\n').filter(Boolean).pop() || '';
      return { ok: false, name, dir, error: detail || `${hermes} profile create ${name} failed` };
    }
    created = true;
    log(`hermes profile ${name} created for this bridge`);
  }
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  let envChanged = false;
  const beforeEnv = existsSync(envPath) ? readFileSync(envPath, 'utf8') : '';
  const afterEnv = profileEnvText(beforeEnv, {
    token: values.TELEGRAM_BOT_TOKEN,
    chatId: values.TELEGRAM_CHAT_ID,
  });
  if (afterEnv !== beforeEnv || !existsSync(envPath)) {
    writeFileSync(envPath, afterEnv, { mode: 0o600 });
    envChanged = true;
  }
  let configChanged = false;
  const beforeConfig = existsSync(configPath) ? readFileSync(configPath, 'utf8') : '';
  const model = bridgeModelFor(values);
  const afterConfig = profileConfigModel(profileConfigStandalone(beforeConfig), model);
  if (afterConfig !== beforeConfig) {
    writeFileSync(configPath, afterConfig);
    configChanged = true;
  }
  const gateway = ensureBridgeGatewayService(values, { home, runCommand, command, log });
  if (!gateway.ok) log(`gateway service ${name}: ${gateway.error}`);
  const watchdog = ensureWatchdogCron(values, {
    home,
    runCommand,
    command,
    log,
    root,
    nodePath: execPath,
    bridgeName,
    bridgeEnvPath,
  });
  if (!watchdog.ok) log(`watchdog cron ${name}: ${watchdog.error}`);
  let computerUse = null;
  if (computerUseEnabled(values)) {
    const env = { ...process.env };
    delete env.HERMES_HOME;
    computerUse = enableComputerUseToolset({
      runCommand,
      hermesCommand: String(command || values.HERMES_COMMAND || 'hermes').trim() || 'hermes',
      env,
      profile: name,
    });
    if (!computerUse.ok) log(`computer use toolset ${name}: ${computerUse.detail || 'enable failed'}`);
  }
  return { ok: true, name, dir, created, envChanged, configChanged, model, gateway, watchdog, computerUse };
}

// Install this bridge profile's Hermes gateway as a persistent launchd/systemd
// user service. Without it, a Hermes session spawns an ephemeral
// `gateway run --idle-exit --sessions-only` process in this profile that exits
// after 600s and misses scheduled ticks. `gateway install` is idempotent and
// leaves an already-installed service alone.
export function ensureBridgeGatewayService(values = {}, {
  home = homedir(),
  runCommand = spawnSync,
  command = '',
  log = () => {},
  timeoutMs = 120_000,
} = {}) {
  const name = bridgeProfileName(values);
  if (!name) return { ok: false, error: 'TELEGRAM_BOT_TOKEN is not set' };
  const hermes = String(command || values.HERMES_COMMAND || 'hermes').trim() || 'hermes';
  const env = { ...process.env };
  delete env.HERMES_HOME;
  let result;
  try {
    result = runCommand(hermes, ['--profile', name, 'gateway', 'install', '--start-now', '--start-on-login'], {
      encoding: 'utf8',
      env,
      timeout: timeoutMs,
    });
  } catch (error) {
    return { ok: false, name, error: error?.message ?? String(error) };
  }
  if (result?.status !== 0) {
    const detail = String(result?.stderr || result?.stdout || '').trim().split('\n').filter(Boolean).pop() || '';
    return { ok: false, name, error: detail || `${hermes} --profile ${name} gateway install failed` };
  }
  return { ok: true, name, installed: true };
}

export function listBridgeProfileDirs(home = homedir()) {
  const root = join(String(home || homedir()), '.hermes', 'profiles');
  let entries = [];
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.isDirectory() && entry.name.startsWith(BRIDGE_PROFILE_PREFIX))
    .map((entry) => {
      const dir = join(root, entry.name);
      let isDir = false;
      try {
        isDir = statSync(dir).isDirectory();
      } catch {
        isDir = false;
      }
      return isDir && existsSync(join(dir, 'config.yaml')) ? { name: entry.name, dir } : null;
    })
    .filter(Boolean)
    .sort((a, b) => a.name.localeCompare(b.name));
}

// One tick for every bridge profile. The Hermes tick lock keeps two tickers
// from firing the same job at once. With `detached` each profile tick runs as
// its own child and is not awaited: a long agent job in one bridge must not
// hold the ticker and starve every other bridge's scheduled runs.
export function tickBridgeProfiles({
  home = homedir(),
  command = '',
  runCommand = spawnSync,
  spawnCommand = spawn,
  detached = false,
  log = () => {},
  timeoutMs = 15 * 60 * 1000,
} = {}) {
  const hermes = String(command || process.env.HERMES_COMMAND || 'hermes').trim() || 'hermes';
  const profiles = listBridgeProfileDirs(home);
  const results = [];
  for (const profile of profiles) {
    if (detached) {
      let child;
      try {
        const logsDir = join(profile.dir, 'logs');
        mkdirSync(logsDir, { recursive: true });
        const logFd = openSync(join(logsDir, 'cron-tick.log'), 'a');
        try {
          child = spawnCommand(hermes, ['cron', 'tick'], {
            env: { ...process.env, HERMES_HOME: profile.dir },
            detached: true,
            stdio: ['ignore', logFd, logFd],
          });
        } finally {
          closeSync(logFd);
        }
        child.unref();
        const ok = typeof child.pid === 'number';
        const detail = ok ? '' : 'could not start hermes cron tick';
        if (!ok) log(`cron tick ${profile.name}: ${detail}`);
        results.push({ name: profile.name, dir: profile.dir, ok, detail, pid: child.pid });
      } catch (error) {
        const detail = error?.message ?? String(error);
        log(`cron tick ${profile.name}: ${detail}`);
        results.push({ name: profile.name, dir: profile.dir, ok: false, detail });
      }
      continue;
    }
    let result;
    try {
      result = runCommand(hermes, ['cron', 'tick'], {
        encoding: 'utf8',
        env: { ...process.env, HERMES_HOME: profile.dir },
        timeout: timeoutMs,
      });
    } catch (error) {
      result = { status: 1, stderr: error?.message ?? String(error) };
    }
    const ok = result?.status === 0;
    const detail = ok ? '' : String(result?.stderr || result?.stdout || 'hermes cron tick failed').trim().split('\n').slice(-1)[0];
    if (!ok) log(`cron tick ${profile.name}: ${detail}`);
    results.push({ name: profile.name, dir: profile.dir, ok, detail });
  }
  return { ok: results.every((entry) => entry.ok), profiles: results };
}

export function cronTickPlist({
  label = CRON_TICK_LABEL,
  nodePath,
  script,
  cwd,
  logPath,
  pathEnv,
  intervalSeconds = 60,
}) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${xml(label)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(nodePath)}</string>
    <string>${xml(script)}</string>
    <string>--once</string>
  </array>
  <key>WorkingDirectory</key><string>${xml(cwd)}</string>
  <key>RunAtLoad</key><true/>
  <key>StartInterval</key><integer>${Number(intervalSeconds) || 60}</integer>
  <key>StandardOutPath</key><string>${xml(logPath)}</string>
  <key>StandardErrorPath</key><string>${xml(logPath)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>${xml(pathEnv)}</string>
    <key>GATELANE_SERVICE</key><string>1</string>
  </dict>
</dict>
</plist>
`;
}

export function cronTickSystemd({ nodePath, script, cwd, pathEnv }) {
  const service = `[Unit]
Description=Gatelane bridge cron ticker

[Service]
Type=oneshot
WorkingDirectory=${cwd}
ExecStart="${nodePath}" "${script}" --once
Environment=PATH=${pathEnv}
`;
  const timer = `[Unit]
Description=Gatelane bridge cron ticker

[Timer]
OnBootSec=1min
OnUnitActiveSec=1min
Unit=gatelane-cron-tick.service

[Install]
WantedBy=timers.target
`;
  return { service, timer };
}

// Installs the persistent ticker that fires bridge-profile crons. Returns the
// paths and whether the scheduler is loaded; a failure here is reported, never
// swallowed into "crons work".
export function ensureCronTicker({
  root = ROOT,
  home = homedir(),
  platform = process.platform,
  execPath = process.execPath,
  uid = typeof process.getuid === 'function' ? process.getuid() : 0,
  runCommand = spawnSync,
  log = () => {},
  pathEnv = process.env.PATH || '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin',
} = {}) {
  const script = join(root, 'scripts', 'cron-tick.mjs');
  const logPath = join(root, 'logs', 'cron-tick.log');
  mkdirSync(dirname(logPath), { recursive: true });
  if (platform === 'darwin') {
    const plistPath = join(home, 'Library', 'LaunchAgents', `${CRON_TICK_LABEL}.plist`);
    mkdirSync(dirname(plistPath), { recursive: true });
    const text = cronTickPlist({ nodePath: execPath, script, cwd: root, logPath, pathEnv });
    const before = existsSync(plistPath) ? readFileSync(plistPath, 'utf8') : '';
    if (before !== text) writeFileSync(plistPath, text);
    const run = (cmd, args) => runCommand(cmd, args, { encoding: 'utf8' }) ?? { status: 1, stdout: '', stderr: '' };
    const domain = `gui/${uid}`;
    const target = `${domain}/${CRON_TICK_LABEL}`;
    const listed = run('launchctl', ['list', CRON_TICK_LABEL]);
    const already = listed.status === 0 && before === text;
    if (!already) {
      if (listed.status === 0) run('launchctl', ['bootout', target]);
      run('launchctl', ['enable', target]);
      const boot = run('launchctl', ['bootstrap', domain, plistPath]);
      if (boot.status !== 0) {
        const detail = String(boot.stderr || boot.stdout || '').trim().split('\n').filter(Boolean).pop() || '';
        const error = detail || 'launchctl bootstrap failed';
        log(`cron ticker: ${error}`);
        return { ok: false, error, plistPath, logPath };
      }
    }
    log(`cron ticker ready (${CRON_TICK_LABEL})`);
    return { ok: true, already, plistPath, logPath, label: CRON_TICK_LABEL };
  }
  if (platform === 'linux') {
    const unitDir = join(home, '.config', 'systemd', 'user');
    mkdirSync(unitDir, { recursive: true });
    const { service, timer } = cronTickSystemd({ nodePath: execPath, script, cwd: root, pathEnv });
    const servicePath = join(unitDir, 'gatelane-cron-tick.service');
    const timerPath = join(unitDir, 'gatelane-cron-tick.timer');
    writeFileSync(servicePath, service);
    writeFileSync(timerPath, timer);
    const run = (cmd, args) => runCommand(cmd, args, { encoding: 'utf8' }) ?? { status: 1 };
    run('systemctl', ['--user', 'daemon-reload']);
    const enabled = run('systemctl', ['--user', 'enable', '--now', 'gatelane-cron-tick.timer']);
    if (enabled.status !== 0) {
      const detail = String(enabled.stderr || enabled.stdout || '').trim() || 'systemctl --user enable failed';
      log(`cron ticker: ${detail}`);
      return { ok: false, error: detail, servicePath, timerPath, logPath };
    }
    log('cron ticker ready (gatelane-cron-tick.timer)');
    return { ok: true, servicePath, timerPath, logPath, label: 'gatelane-cron-tick.timer' };
  }
  return { ok: false, error: `no persistent scheduler supported on ${platform}`, logPath };
}
