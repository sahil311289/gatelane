// Starts the bridge as a user service so a reboot brings it back, and so a crash
// starts it again. The process itself retries Telegram and the Cline hub when
// either drops.
// Logs and the pid live under logs/, which is already gitignored.

import { spawn, spawnSync } from 'node:child_process';
import { closeSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

export const SERVICE_LABEL = 'dev.gatelane.bridge';

export function bridgePaths(root = ROOT, { id = '' } = {}) {
  const suffix = id ? `-${id}` : '';
  return {
    script: join(root, 'bridge', 'src', 'bridge.mjs'),
    logPath: join(root, 'logs', `bridge${suffix}.log`),
    pidPath: join(root, 'logs', `bridge${suffix}.pid`),
    label: id ? `${SERVICE_LABEL}.${id}` : SERVICE_LABEL,
    unit: id ? `gatelane-${id}.service` : 'gatelane.service',
  };
}

export function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

// The pid a bridge wrote for itself when it started. An id-less bridge is the
// free one in the checkout.
export function readBridgePid(pidPath) {
  try {
    const pid = Number(String(readFileSync(pidPath, 'utf8')).trim());
    return Number.isInteger(pid) ? pid : 0;
  } catch {
    return 0;
  }
}

function xml(value) {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function launchdPlist({ label = SERVICE_LABEL, nodePath, script, cwd, logPath, pathEnv, envFile = '' }) {
  const envLine = envFile ? `\n    <key>GATELANE_ENV</key><string>${xml(envFile)}</string>` : '';
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${xml(label)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(nodePath)}</string>
    <string>${xml(script)}</string>
  </array>
  <key>WorkingDirectory</key><string>${xml(cwd)}</string>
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
    <key>PATH</key><string>${xml(pathEnv)}</string>
    <key>GATELANE_SERVICE</key><string>1</string>${envLine}
  </dict>
</dict>
</plist>
`;
}

export function systemdUnit({ nodePath, script, cwd, logPath, pathEnv, envFile = '' }) {
  const envLine = envFile ? `\nEnvironment=GATELANE_ENV=${envFile}` : '';
  return `[Unit]
Description=Gatelane Telegram bridge
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=${cwd}
ExecStart="${nodePath}" "${script}"
Restart=on-failure
RestartSec=10
Environment=PATH=${pathEnv}
Environment=GATELANE_SERVICE=1${envLine}
StandardOutput=append:${logPath}
StandardError=append:${logPath}

[Install]
WantedBy=default.target
`;
}

function pidFromLaunchctlList(stdout, label = SERVICE_LABEL) {
  const text = String(stdout ?? '');
  // macOS prints a dictionary: "PID" = 123;
  const modern = text.match(/"PID"\s*=\s*(\d+)\s*;/);
  if (modern) {
    const pid = Number(modern[1]);
    return Number.isInteger(pid) && pid > 0 ? pid : 0;
  }
  // Older launchctl list prints: PID Status Label
  const line = text.split('\n').find((row) => row.includes(label));
  if (!line) return 0;
  const pid = Number(line.trim().split(/\s+/)[0]);
  return Number.isInteger(pid) && pid > 0 ? pid : 0;
}

function run(runCommand, cmd, args) {
  return runCommand(cmd, args, { encoding: 'utf8' }) ?? { status: 1, stdout: '', stderr: '' };
}

function installLaunchd({ root, home, uid, execPath, runCommand, alive, signal, id = '', envFile = '' }) {
  const { script, logPath, pidPath, label } = bridgePaths(root, { id });
  const plistPath = join(home, 'Library', 'LaunchAgents', `${label}.plist`);
  mkdirSync(dirname(plistPath), { recursive: true });
  mkdirSync(dirname(logPath), { recursive: true });
  writeFileSync(
    plistPath,
    launchdPlist({
      label,
      nodePath: execPath,
      script,
      cwd: root,
      logPath,
      pathEnv: process.env.PATH || '/opt/homebrew/bin:/usr/bin:/bin',
      envFile,
    }),
  );

  const domain = `gui/${uid}`;
  const target = `${domain}/${label}`;
  const listed = run(runCommand, 'launchctl', ['list', label]);
  const current = pidFromLaunchctlList(listed.stdout, label);
  if (listed.status === 0 && current && alive(current)) {
    writeFileSync(pidPath, `${current}\n`);
    return { ok: true, already: true, pid: current, logPath, stop: `launchctl bootout ${target}`, persistent: true };
  }

  if (listed.status === 0) run(runCommand, 'launchctl', ['bootout', target]);
  run(runCommand, 'launchctl', ['enable', target]);
  const boot = run(runCommand, 'launchctl', ['bootstrap', domain, plistPath]);
  if (boot.status !== 0) {
    const detail = String(boot.stderr || boot.stdout || '').trim();
    return { ok: false, error: detail || 'launchctl bootstrap failed' };
  }
  const started = run(runCommand, 'launchctl', ['list', label]);
  const pid = pidFromLaunchctlList(started.stdout, label);
  retireOther(pidPath, pid, alive, signal);
  if (pid) writeFileSync(pidPath, `${pid}\n`);
  return { ok: true, already: false, pid, logPath, stop: `launchctl bootout ${target}`, persistent: true };
}

function installSystemd({ root, home, execPath, runCommand, alive, signal, id = '', envFile = '' }) {
  const { script, logPath, pidPath, unit } = bridgePaths(root, { id });
  const unitPath = join(home, '.config', 'systemd', 'user', unit);
  mkdirSync(dirname(unitPath), { recursive: true });
  mkdirSync(dirname(logPath), { recursive: true });
  writeFileSync(
    unitPath,
    systemdUnit({
      nodePath: execPath,
      script,
      cwd: root,
      logPath,
      pathEnv: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
      envFile,
    }),
  );
  const stop = `systemctl --user disable --now ${unit}`;
  const active = run(runCommand, 'systemctl', ['--user', 'is-active', unit]);
  if (String(active.stdout ?? '').trim() === 'active') {
    const shown = run(runCommand, 'systemctl', ['--user', 'show', '-p', 'MainPID', '--value', unit]);
    const pid = Number(String(shown.stdout ?? '').trim());
    if (Number.isInteger(pid) && pid > 0 && alive(pid)) {
      writeFileSync(pidPath, `${pid}\n`);
      return { ok: true, already: true, pid, logPath, stop, persistent: true };
    }
  }
  run(runCommand, 'systemctl', ['--user', 'daemon-reload']);
  const enabled = run(runCommand, 'systemctl', ['--user', 'enable', '--now', unit]);
  if (enabled.status !== 0) {
    const detail = String(enabled.stderr || enabled.stdout || '').trim();
    return { ok: false, error: detail || 'systemctl --user enable failed' };
  }
  const shown = run(runCommand, 'systemctl', ['--user', 'show', '-p', 'MainPID', '--value', unit]);
  const pid = Number(String(shown.stdout ?? '').trim());
  const live = Number.isInteger(pid) && pid > 0 ? pid : 0;
  retireOther(pidPath, live, alive, signal);
  if (live) writeFileSync(pidPath, `${live}\n`);
  return { ok: true, already: false, pid: live, logPath, stop, persistent: true };
}

function retireOther(pidPath, servicePid, alive, signal) {
  const old = readBridgePid(pidPath);
  if (!old || old === servicePid || !alive(old)) return;
  try {
    signal(old, 'SIGTERM');
  } catch {
    // already gone
  }
}

function spawnDetached({ root, spawnImpl, execPath, id = '', envFile = '' }) {
  const { script, logPath, pidPath } = bridgePaths(root, { id });
  mkdirSync(dirname(logPath), { recursive: true });
  const logFd = openSync(logPath, 'a');
  const env = envFile ? { ...process.env, GATELANE_ENV: envFile } : process.env;
  let child;
  try {
    child = spawnImpl(execPath, [script], {
      cwd: root,
      detached: true,
      stdio: ['ignore', logFd, logFd],
      env,
    });
  } catch (error) {
    closeSync(logFd);
    return { ok: false, error: error?.message ?? String(error) };
  }
  closeSync(logFd);
  if (!child?.pid) return { ok: false, error: 'the bridge did not start' };
  child.unref?.();
  writeFileSync(pidPath, `${child.pid}\n`);
  return {
    ok: true,
    already: false,
    pid: child.pid,
    logPath,
    stop: `kill ${child.pid}`,
    persistent: false,
  };
}

// Prefer a user service (launchd or systemd) so a reboot starts the bridge again.
// A machine with neither still gets a detached process.
export function startBridge({
  root = ROOT,
  home = homedir(),
  uid = typeof process.getuid === 'function' ? process.getuid() : 0,
  platform = process.platform,
  spawnImpl = spawn,
  runCommand = spawnSync,
  alive = isAlive,
  signal = (pid, sig) => process.kill(pid, sig),
  execPath = process.execPath,
  id = '',
  envFile = '',
} = {}) {
  if (id && !/^[a-z0-9]{4,32}$/.test(id)) return { ok: false, error: 'bridge id must be short and lowercase' };
  const { logPath, pidPath } = bridgePaths(root, { id });
  if (platform === 'darwin' || platform === 'linux') {
    const installed = platform === 'darwin'
      ? installLaunchd({ root, home, uid, execPath, runCommand, alive, signal, id, envFile })
      : installSystemd({ root, home, execPath, runCommand, alive, signal, id, envFile });
    if (installed.ok) return installed;
    const detached = spawnDetached({ root, spawnImpl, execPath, id, envFile });
    if (!detached.ok) return detached;
    return { ...detached, warning: installed.error };
  }

  const existing = readBridgePid(pidPath);
  if (existing && alive(existing)) {
    return { ok: true, already: true, pid: existing, logPath, stop: `kill ${existing}`, persistent: false };
  }
  return spawnDetached({ root, spawnImpl, execPath, id, envFile });
}

// Restart without unloading the job. A bootout/bootstart pair can leave a bridge
// down when the caller is a bridge's own agent: bootout stops the job hosting that
// agent, which interrupts the command before bootstrap runs. kickstart -k asks the
// supervisor to relaunch the job itself, so the job never disappears.
export function restartBridge({
  root = ROOT,
  home = homedir(),
  uid = typeof process.getuid === 'function' ? process.getuid() : 0,
  platform = process.platform,
  spawnImpl = spawn,
  runCommand = spawnSync,
  alive = isAlive,
  signal = (pid, sig) => process.kill(pid, sig),
  execPath = process.execPath,
  id = '',
  envFile = '',
} = {}) {
  if (id && !/^[a-z0-9]{4,32}$/.test(id)) return { ok: false, error: 'bridge id must be short and lowercase' };
  const { logPath, pidPath, label, unit } = bridgePaths(root, { id });
  if (platform === 'darwin') {
    const target = `gui/${uid}/${label}`;
    const listed = run(runCommand, 'launchctl', ['list', label]);
    if (listed.status === 0) {
      const kicked = run(runCommand, 'launchctl', ['kickstart', '-k', target]);
      if (kicked.status === 0) {
        const after = run(runCommand, 'launchctl', ['list', label]);
        const pid = pidFromLaunchctlList(after.stdout, label);
        if (pid) {
          mkdirSync(dirname(pidPath), { recursive: true });
          writeFileSync(pidPath, `${pid}\n`);
        }
        return { ok: true, restarted: true, pid, logPath, stop: `launchctl bootout ${target}`, persistent: true };
      }
    }
  }
  if (platform === 'linux') {
    const restarted = run(runCommand, 'systemctl', ['--user', 'restart', unit]);
    if (restarted.status === 0) {
      const shown = run(runCommand, 'systemctl', ['--user', 'show', '-p', 'MainPID', '--value', unit]);
      const pid = Number(String(shown.stdout ?? '').trim());
      const live = Number.isInteger(pid) && pid > 0 ? pid : 0;
      if (live) {
        mkdirSync(dirname(pidPath), { recursive: true });
        writeFileSync(pidPath, `${live}\n`);
      }
      return { ok: true, restarted: true, pid: live, logPath, stop: `systemctl --user disable --now ${unit}`, persistent: true };
    }
  }
  const started = startBridge({ root, home, uid, platform, spawnImpl, runCommand, alive, signal, execPath, id, envFile });
  return started.ok ? { ...started, restarted: true } : started;
}
