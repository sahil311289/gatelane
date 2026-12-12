// Keeping a local engine up without root: a per-user launchd agent on macOS and a
// systemd user unit on Linux. The shape is the one the bridge uses for itself
// (daemon.mjs): RunAtLoad, KeepAlive on a crash, a throttle, and its output in a
// log we can read back when a task fails.

import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';

import { checkLocalModel } from './probe.mjs';

const xml = (value) =>
  String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

export function serviceLabel(engineValue) {
  const slug = String(engineValue ?? '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-');
  return `dev.gatelane.local.${slug}`;
}

export function launchAgentPath(home, label) {
  return join(home, 'Library', 'LaunchAgents', `${label}.plist`);
}

export function systemdUnitPath(home, label) {
  return join(home, '.config', 'systemd', 'user', `${label}.service`);
}

// Same keys the bridge's own plist uses: start at login, come back after a crash,
// never respawn in a tight loop, and write both streams to one log.
export function launchAgentPlist({ label, binPath, args = [], logPath, home, pathEnv }) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${xml(label)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(binPath)}</string>
${args.map((arg) => `    <string>${xml(arg)}</string>`).join('\n')}
  </array>
  <key>WorkingDirectory</key><string>${xml(home)}</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key><false/>
    <key>Crashed</key><true/>
  </dict>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>${xml(logPath)}</string>
  <key>StandardErrorPath</key><string>${xml(logPath)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key><string>${xml(home)}</string>
    <key>PATH</key><string>${xml(pathEnv)}</string>
  </dict>
</dict>
</plist>
`;
}

export function systemdUserUnit({ binPath, args = [], logPath, home, label }) {
  const exec = [binPath, ...args].map((part) => `"${String(part).replace(/"/g, '\\"')}"`).join(' ');
  return `[Unit]
Description=Gatelane local engine (${label})
After=network-online.target

[Service]
ExecStart=${exec}
WorkingDirectory=${home}
Restart=on-failure
RestartSec=5
StandardOutput=append:${logPath}
StandardError=append:${logPath}

[Install]
WantedBy=default.target
`;
}

// Writes the definition, then hands it to the supervisor. Re-running with the
// same definition only restarts it if the supervisor lost track of it.
export async function installLocalEngineService({
  engine,
  binPath,
  platform = process.platform,
  home = homedir(),
  uid = typeof process.getuid === 'function' ? process.getuid() : 0,
  pathEnv = process.env.PATH || '/usr/bin:/bin',
  runCommand = spawnSync,
  readFileImpl = readFile,
  writeFileImpl = writeFile,
  mkdirImpl = mkdir,
  existsImpl = existsSync,
} = {}) {
  if (!engine?.service) return { ok: false, error: `${engine?.label || 'That engine'} has no service to install` };
  // A login item that points at nothing comes up, fails, and retries forever.
  if (!binPath || !existsImpl(binPath)) return { ok: false, error: `cannot start ${engine.label}: ${binPath || 'no binary'} is not there` };
  if (platform !== 'darwin' && platform !== 'linux') {
    return { ok: false, unsupported: true, error: 'Automatic start is macOS and Linux only; start it by hand on this platform.' };
  }
  const label = serviceLabel(engine.value);
  const logPath = join(home, '.gatelane', 'logs', `${engine.value}.log`);
  const spec = {
    label,
    binPath,
    args: engine.service.args || [],
    logPath,
    home,
    pathEnv,
  };

  if (platform === 'darwin') {
    const path = launchAgentPath(home, label);
    const content = launchAgentPlist(spec);
    const existing = await readFileImpl(path, 'utf8').catch(() => '');
    const loaded = serviceListed(runCommand, label);
    if (existing === content && loaded) {
      return { ok: true, label, path, logPath, already: true, stop: `launchctl bootout gui/${uid}/${label}` };
    }
    await mkdirImpl(dirname(path), { recursive: true });
    await mkdirImpl(dirname(logPath), { recursive: true });
    if (loaded) runCommand('launchctl', ['bootout', `gui/${uid}/${label}`], { encoding: 'utf8' });
    await writeFileImpl(path, content);
    const boot = runCommand('launchctl', ['bootstrap', `gui/${uid}`, path], { encoding: 'utf8' });
    if (boot?.status !== 0) {
      const detail = String(boot?.stderr || boot?.stdout || '').trim();
      return { ok: false, label, path, logPath, error: detail || 'launchctl bootstrap failed' };
    }
    return { ok: true, label, path, logPath, reloaded: true, stop: `launchctl bootout gui/${uid}/${label}` };
  }

  const path = systemdUnitPath(home, label);
  const content = systemdUserUnit(spec);
  const existing = await readFileImpl(path, 'utf8').catch(() => '');
  const changed = existing !== content;
  await mkdirImpl(dirname(path), { recursive: true });
  await mkdirImpl(dirname(logPath), { recursive: true });
  if (changed) await writeFileImpl(path, content);
  runCommand('systemctl', ['--user', 'daemon-reload'], { encoding: 'utf8' });
  const enabled = runCommand('systemctl', ['--user', 'enable', '--now', `${label}.service`], { encoding: 'utf8' });
  if (enabled?.status !== 0) {
    const detail = String(enabled?.stderr || enabled?.stdout || '').trim();
    return { ok: false, label, path, logPath, error: detail || 'systemctl --user enable failed' };
  }
  return { ok: true, label, path, logPath, reloaded: changed, stop: `systemctl --user disable --now ${label}.service` };
}

function serviceListed(runCommand, label) {
  const listed = runCommand('launchctl', ['list'], { encoding: 'utf8' });
  return listed?.status === 0 && String(listed.stdout ?? '').includes(label);
}

// Is the engine's service installed, and is it the thing answering right now?
export async function localServiceStatus({
  engine,
  platform = process.platform,
  home = homedir(),
  runCommand = spawnSync,
  readFileImpl = readFile,
} = {}) {
  if (!engine?.service) return { installed: false };
  const label = serviceLabel(engine.value);
  const path = platform === 'darwin' ? launchAgentPath(home, label) : systemdUnitPath(home, label);
  const present = Boolean(await readFileImpl(path, 'utf8').catch(() => ''));
  if (!present) return { installed: false, label, path };
  if (platform === 'darwin') {
    return { installed: true, running: serviceListed(runCommand, label), label, path, logPath: join(home, '.gatelane', 'logs', `${engine.value}.log`) };
  }
  const active = runCommand('systemctl', ['--user', 'is-active', `${label}.service`], { encoding: 'utf8' });
  return { installed: true, running: active?.status === 0, label, path, logPath: join(home, '.gatelane', 'logs', `${engine.value}.log`) };
}

// Starting is not the same as ready: poll the OpenAI model list until it answers.
export async function waitForEngine({
  baseUrl,
  fetchImpl = fetch,
  timeoutMs = 90_000,
  pollMs = 1_500,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  const started = Date.now();
  for (;;) {
    const check = await checkLocalModel(baseUrl, '', { fetchImpl });
    if (check.ok) return { ok: true, models: check.models, waitedMs: Date.now() - started };
    if (Date.now() - started >= timeoutMs) {
      return { ok: false, error: check.error, waitedMs: Date.now() - started };
    }
    await sleep(pollMs);
  }
}
