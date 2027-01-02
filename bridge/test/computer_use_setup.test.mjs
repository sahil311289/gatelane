import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  checkComputerUse,
  checkComputerUsePermissions,
  computerUseEnabled,
  enableComputerUseToolset,
  ensureComputerUse,
  parseComputerUsePermissions,
  parseComputerUseStatus,
} from '../src/computer-use-setup.mjs';

function fakePrompter(answers = {}) {
  const asked = [];
  return {
    asked,
    line() {},
    blank() {},
    step() {},
    ok(message) { asked.push(`ok:${message}`); },
    warn(message) { asked.push(`warn:${message}`); },
    fail(message) { asked.push(`fail:${message}`); },
    info(message) { asked.push(`info:${message}`); },
    async yesNo(label, { defaultValue = true } = {}) {
      asked.push(`yesNo:${label}`);
      return label in answers ? answers[label] : defaultValue;
    },
  };
}

test('computer use status banner is parsed for path and version', () => {
  const installed = parseComputerUseStatus(
    'cua-driver: installed at /home/me/.hermes/tools/cua-driver-0.52.0/CuaDriver.app/Contents/MacOS/cua-driver (0.52.0)\n  ✓ Runtime contract ready (Hermes PM pin).\n',
  );
  assert.deepEqual(installed, {
    installed: true,
    path: '/home/me/.hermes/tools/cua-driver-0.52.0/CuaDriver.app/Contents/MacOS/cua-driver',
    version: '0.52.0',
  });
  assert.deepEqual(parseComputerUseStatus('cua-driver: not installed\n  Run: hermes computer-use install\n'), {
    installed: false,
    path: '',
    version: '',
  });
});

test('checkComputerUse reads installed and missing states from hermes', () => {
  const calls = [];
  const installed = checkComputerUse({
    hermesCommand: 'hermes',
    runCommand: (cmd, args) => {
      calls.push([cmd, ...args]);
      return { status: 0, stdout: 'cua-driver: installed at /opt/cua-driver (0.52.0)\n', stderr: '' };
    },
  });
  assert.equal(installed.ok, true);
  assert.equal(installed.installed, true);
  assert.equal(installed.version, '0.52.0');
  assert.deepEqual(calls[0], ['hermes', 'computer-use', 'status']);

  const missing = checkComputerUse({
    runCommand: () => ({ status: 1, stdout: 'cua-driver: not installed\n', stderr: '' }),
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.installed, false);
});

test('ensureComputerUse installs a missing driver and checks macOS permissions', async () => {
  const prompter = fakePrompter();
  const calls = [];
  let installed = false;
  const runCommand = (cmd, args) => {
    calls.push([cmd, ...args]);
    if (args[0] === 'computer-use' && args[1] === 'status') {
      return installed
        ? { status: 0, stdout: 'cua-driver: installed at /opt/cua-driver (0.52.0)\n', stderr: '' }
        : { status: 1, stdout: 'cua-driver: not installed\n', stderr: '' };
    }
    if (args[0] === 'computer-use' && args[1] === 'install') {
      installed = true;
      return { status: 0, stdout: 'installed\n', stderr: '' };
    }
    if (args[0] === 'computer-use' && args[1] === 'permissions') {
      return {
        status: 0,
        stdout: JSON.stringify({
          installed: true,
          ready: true,
          accessibility: true,
          screen_recording: true,
          platform_supported: true,
          version: 'cua-driver 0.52.0',
        }),
        stderr: '',
      };
    }
    return { status: 1, stdout: '', stderr: 'unexpected' };
  };

  const result = await ensureComputerUse({
    prompter,
    runCommand,
    hermesCommand: 'hermes',
    platform: 'darwin',
  });
  assert.equal(result.ok, true);
  assert.equal(result.version, '0.52.0');
  assert.deepEqual(
    calls.map((call) => call.slice(1, 3).join(' ')),
    ['computer-use status', 'computer-use install', 'computer-use status', 'computer-use permissions'],
  );
  assert.match(prompter.asked.join('\n'), /Installed CUADriver 0\.52\.0/);
  assert.match(prompter.asked.join('\n'), /CUADriver permissions granted/);
});

test('ensureComputerUse turns Computer Use off when the install fails', async () => {
  const prompter = fakePrompter();
  const result = await ensureComputerUse({
    prompter,
    platform: 'linux',
    runCommand: (cmd, args) => {
      if (args[1] === 'status') return { status: 1, stdout: 'cua-driver: not installed\n', stderr: '' };
      return { status: 1, stdout: '', stderr: 'download failed\n' };
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'install-failed');
  assert.match(prompter.asked.join('\n'), /Could not install CUADriver: download failed/);
  assert.match(prompter.asked.join('\n'), /hermes computer-use install/);
});

test('ensureComputerUse reports an unsupported platform without asking', async () => {
  const prompter = fakePrompter();
  const result = await ensureComputerUse({ prompter, platform: 'sunos', runCommand: () => ({ status: 1 }) });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'unsupported');
  assert.equal(prompter.asked.some((line) => line.startsWith('yesNo:')), false);
});

test('enableComputerUseToolset targets one profile and rejects unknown toolsets', () => {
  const calls = [];
  const ok = enableComputerUseToolset({
    profile: 'gatelane-abc',
    runCommand: (cmd, args) => {
      calls.push([cmd, ...args]);
      return { status: 0, stdout: 'Enabled: computer_use\n', stderr: '' };
    },
  });
  assert.equal(ok.ok, true);
  assert.deepEqual(calls[0], [
    'hermes',
    '--profile',
    'gatelane-abc',
    'tools',
    'enable',
    'computer_use',
    '--platform',
    'cli',
  ]);

  const rejected = enableComputerUseToolset({
    runCommand: () => ({ status: 0, stdout: "Unknown toolset 'computer_use'\n", stderr: '' }),
  });
  assert.equal(rejected.ok, false);
});

test('macOS permission payload is parsed and non-mac platforms skip the check', () => {
  const parsed = parseComputerUsePermissions(
    JSON.stringify({ installed: true, ready: false, accessibility: true, screen_recording: false }),
  );
  assert.equal(parsed.ok, false);
  assert.equal(parsed.accessibility, true);
  assert.equal(parsed.screenRecording, false);

  const linux = checkComputerUsePermissions({ platform: 'linux', runCommand: () => ({ status: 1 }) });
  assert.deepEqual(linux, { ok: true, checked: false });

  const mac = checkComputerUsePermissions({
    platform: 'darwin',
    runCommand: () => ({
      status: 1,
      stdout: JSON.stringify({ installed: true, ready: false, accessibility: false, screen_recording: false }),
      stderr: '',
    }),
  });
  assert.equal(mac.checked, true);
  assert.equal(mac.ok, false);
});

test('computerUseEnabled accepts the usual truthy strings', () => {
  assert.equal(computerUseEnabled({ COMPUTER_USE: 'true' }), true);
  assert.equal(computerUseEnabled({ COMPUTER_USE: 'ON' }), true);
  assert.equal(computerUseEnabled({ COMPUTER_USE: 'false' }), false);
  assert.equal(computerUseEnabled({}), false);
});
