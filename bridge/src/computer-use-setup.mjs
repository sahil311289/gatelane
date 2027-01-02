// CUADriver (Computer Use) check/install for the wizard and bridge profiles.
// Gatelane's Hermes agent drives the desktop through Hermes' `computer_use`
// toolset, which runs the pinned cua-driver binary. Hermes owns the install
// (`hermes computer-use install`) and the toolset switch (`hermes tools enable
// computer_use`); this module only asks it, reports what it found, and turns
// the value into one plain .env flag (COMPUTER_USE).

import { spawnSync } from 'node:child_process';
import process from 'node:process';

export const COMPUTER_USE_TOOLSET = 'computer_use';
export const COMPUTER_USE_PLATFORMS = ['darwin', 'win32', 'linux'];

export function computerUseEnabled(values = {}) {
  return ['true', '1', 'yes', 'on'].includes(String(values.COMPUTER_USE ?? '').trim().toLowerCase());
}

export function computerUseSupported(platform = process.platform) {
  return COMPUTER_USE_PLATFORMS.includes(platform);
}

function runText(runCommand, command, args, { env = process.env, timeout = 120_000 } = {}) {
  try {
    return runCommand(command, args, { encoding: 'utf8', env, timeout }) || {};
  } catch (error) {
    return { status: 1, stderr: error?.message ?? String(error) };
  }
}

function resultDetail(result) {
  const text = String(result?.stderr || result?.stdout || result?.error?.message || '').trim();
  return text.split('\n').map((line) => line.trim()).filter(Boolean).pop()?.slice(0, 240) || '';
}

// `hermes computer-use status` prints one banner line:
//   cua-driver: installed at /path/to/cua-driver (0.52.0)
//   cua-driver: not installed
export function parseComputerUseStatus(stdout = '') {
  const line = String(stdout ?? '')
    .split('\n')
    .map((part) => part.trim())
    .find((part) => part.startsWith('cua-driver:'));
  if (!line || /not installed/i.test(line)) return { installed: false, path: '', version: '' };
  const rest = line.replace(/^cua-driver:\s*installed at\s*/i, '');
  const versionMatch = /\s\(([^()]+)\)\s*$/.exec(rest);
  let path = versionMatch ? rest.slice(0, versionMatch.index) : rest;
  path = path.replace(/\s*\[custom binary[^\]]*\]\s*$/i, '').trim();
  return { installed: true, path, version: versionMatch ? versionMatch[1].trim() : '' };
}

export function checkComputerUse({
  runCommand = spawnSync,
  hermesCommand = 'hermes',
  env = process.env,
  timeout = 60_000,
} = {}) {
  const command = String(hermesCommand || 'hermes').trim() || 'hermes';
  const result = runText(runCommand, command, ['computer-use', 'status'], { env, timeout });
  const parsed = parseComputerUseStatus(`${result.stdout ?? ''}\n${result.stderr ?? ''}`);
  // A generic command stub that returns 0 counts as installed; the banner is
  // used for the path/version and for noticing "installed but needs repair".
  const installed = parsed.installed || result.status === 0;
  return {
    ok: result.status === 0,
    installed,
    path: parsed.path,
    version: parsed.version,
    detail: resultDetail(result),
  };
}

export function installComputerUse({
  runCommand = spawnSync,
  hermesCommand = 'hermes',
  env = process.env,
  timeout = 15 * 60_000,
  upgrade = false,
} = {}) {
  const command = String(hermesCommand || 'hermes').trim() || 'hermes';
  const args = ['computer-use', 'install'];
  if (upgrade) args.push('--upgrade');
  const result = runText(runCommand, command, args, { env, timeout });
  return { ok: result.status === 0, detail: resultDetail(result) };
}

// Enable the computer_use toolset for one Hermes profile (or the host default
// profile when `profile` is empty). `hermes tools enable` writes the profile's
// config, so it survives restarts and every later bridge session sees it.
export function enableComputerUseToolset({
  runCommand = spawnSync,
  hermesCommand = 'hermes',
  env = process.env,
  profile = '',
  platform = 'cli',
  timeout = 120_000,
} = {}) {
  const command = String(hermesCommand || 'hermes').trim() || 'hermes';
  const args = [];
  if (profile) args.push('--profile', profile);
  args.push('tools', 'enable', COMPUTER_USE_TOOLSET, '--platform', platform);
  const result = runText(runCommand, command, args, { env, timeout });
  const text = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  const rejected = /Unknown toolset|not available on platform/i.test(text);
  return {
    ok: result.status === 0 && !rejected,
    profile,
    platform,
    detail: resultDetail(result),
  };
}

export function parseComputerUsePermissions(text) {
  try {
    const data = JSON.parse(String(text ?? ''));
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    return {
      ok: Boolean(data.ready),
      installed: Boolean(data.installed),
      accessibility: data.accessibility,
      screenRecording: data.screen_recording,
      platformSupported: data.platform_supported !== false,
      version: data.version || '',
    };
  } catch {
    return null;
  }
}

// macOS grants Accessibility + Screen Recording to cua-driver itself, not to
// the terminal. Other platforms have no TCC toggles, so they report "checked:
// false" and are considered ready once the binary is installed.
export function checkComputerUsePermissions({
  runCommand = spawnSync,
  hermesCommand = 'hermes',
  env = process.env,
  platform = process.platform,
  timeout = 30_000,
} = {}) {
  if (platform !== 'darwin') return { ok: true, checked: false };
  const command = String(hermesCommand || 'hermes').trim() || 'hermes';
  const result = runText(runCommand, command, ['computer-use', 'permissions', 'status', '--json'], {
    env,
    timeout,
  });
  const parsed = parseComputerUsePermissions(result.stdout);
  if (!parsed) {
    return { ok: result.status === 0, checked: false, detail: resultDetail(result) };
  }
  return { ...parsed, checked: true, detail: resultDetail(result) };
}

// Ask, install when missing, verify, and report the permission state. Never
// throws: a missing CUADriver only turns Computer Use off, like voice tools.
export async function ensureComputerUse({
  prompter,
  runCommand = spawnSync,
  hermesCommand = 'hermes',
  env = process.env,
  platform = process.platform,
  installImpl,
  checkImpl,
  permissionsImpl,
} = {}) {
  if (!prompter) throw new Error('ensureComputerUse needs a prompter');
  if (!computerUseSupported(platform)) {
    prompter.warn(`CUADriver Computer Use is not supported on ${platform}.`);
    return { ok: false, reason: 'unsupported' };
  }
  const check = checkImpl ?? checkComputerUse;
  const permissions = permissionsImpl ?? checkComputerUsePermissions;
  const args = { runCommand, hermesCommand, env, platform };
  let status = await check(args);
  if (!status.ok) {
    const wanted = await prompter.yesNo(
      status.installed
        ? 'CUADriver needs repair. Reinstall it with Hermes now?'
        : 'CUADriver (Computer Use) is not installed. Install it now?',
      {
        defaultValue: true,
        help: 'Downloads the pinned cua-driver build through Hermes into ~/.hermes/tools. Local and free; lets the agent see the screen and use the mouse and keyboard.',
      },
    );
    if (!wanted) {
      prompter.warn('CUADriver skipped. Install it later with: hermes computer-use install');
      return { ok: false, reason: 'declined', installed: status.installed };
    }
    prompter.info('Installing CUADriver (hermes computer-use install)...');
    const installed = installImpl
      ? await installImpl(args)
      : installComputerUse({ runCommand, hermesCommand, env });
    if (!installed.ok) {
      const detail = installed.detail ? `: ${installed.detail}` : '';
      prompter.warn(`Could not install CUADriver${detail}.`);
      prompter.info('Try manually: hermes computer-use install');
      return { ok: false, reason: 'install-failed', error: installed.detail || '' };
    }
    status = await check(args);
    if (!status.ok) {
      prompter.warn(`CUADriver is still not ready${status.detail ? `: ${status.detail}` : ''}.`);
      prompter.info('Try manually: hermes computer-use install');
      return { ok: false, reason: 'install-failed', error: status.detail || '' };
    }
    prompter.ok(`Installed CUADriver${status.version ? ` ${status.version}` : ''}.`);
  } else {
    prompter.ok(`CUADriver ready${status.version ? ` (${status.version})` : ''}.`);
  }
  const permission = await permissions(args);
  if (permission?.checked && !permission.ok) {
    prompter.warn('CUADriver needs Accessibility and Screen Recording permission before it can control the computer.');
    prompter.info('Grant it: hermes computer-use permissions grant (or System Settings > Privacy & Security).');
  } else if (permission?.checked) {
    prompter.ok('CUADriver permissions granted (Accessibility + Screen Recording).');
  }
  return {
    ok: true,
    installed: true,
    path: status.path || '',
    version: status.version || '',
    permissions: permission,
  };
}
