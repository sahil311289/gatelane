import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  CRON_TICK_LABEL,
  WATCHDOG_JOB_NAME,
  WATCHDOG_SCRIPT,
  bridgeNameFromEnvPath,
  cronTickPlist,
  ensureBridgeGatewayService,
  ensureBridgeHermesProfile,
  ensureCronTicker,
  ensureWatchdogCron,
  listBridgeProfileDirs,
  profileConfigModel,
  profileConfigStandalone,
  profileEnvText,
  tickBridgeProfiles,
} from '../src/hermes-profile.mjs';
import { bridgeHermesHome, bridgeProfileName } from '../src/hermes.mjs';

function tempHome() {
  return mkdtemp(join(tmpdir(), 'gatelane-profile-'));
}

test('a bridge profile name is derived from its Telegram bot token', () => {
  const name = bridgeProfileName({ TELEGRAM_BOT_TOKEN: '12345:abc' });
  assert.match(name, /^gatelane-[0-9a-f]{12}$/);
  assert.equal(name, bridgeProfileName({ TELEGRAM_BOT_TOKEN: '12345:abc' }));
  assert.notEqual(name, bridgeProfileName({ TELEGRAM_BOT_TOKEN: '12345:xyz' }));
  assert.equal(bridgeProfileName({}), '');
  assert.equal(bridgeHermesHome({}, '/tmp/home'), '');
  assert.equal(
    bridgeHermesHome({ TELEGRAM_BOT_TOKEN: '12345:abc' }, '/tmp/home'),
    join('/tmp/home', '.hermes', 'profiles', name),
  );
});

test('the bridge profile keeps the bot token and stays off the host gateway', () => {
  const env = profileEnvText('OPENROUTER_API_KEY=***\nTELEGRAM_BOT_TOKEN=old\nTELEGRAM_HOME_CHANNEL=1\n', {
    token: '12345:new',
    chatId: '8614315103',
  });
  assert.match(env, /^TELEGRAM_BOT_TOKEN=12345:new$/m);
  assert.match(env, /^TELEGRAM_HOME_CHANNEL=8614315103$/m);
  assert.doesNotMatch(env, /TELEGRAM_BOT_TOKEN=old/);
  assert.match(env, /OPENROUTER_API_KEY=\*\*\*/);

  const added = profileConfigStandalone('model:\n  default: x\n');
  assert.match(added, /^gateway:\n  standalone: true$/m);
  const changed = profileConfigStandalone('model: {}\ngateway:\n  standalone: false\n  other: 1\n');
  assert.match(changed, /^  standalone: true$/m);
  assert.match(changed, /^  other: 1$/m);
  assert.equal(profileConfigStandalone(added), added);

  const model = profileConfigModel('model:\n  default: qwen2.5-coder:7b\n', 'acme/top-model');
  assert.match(model, /^  default: acme\/top-model$/m);
  assert.doesNotMatch(model, /qwen2\.5/);
  const empty = profileConfigModel('gateway:\n  standalone: true\n', 'acme/top-model');
  assert.match(empty, /^model:\n  default: acme\/top-model$/m);
  assert.equal(profileConfigModel(empty, 'acme/top-model'), empty, 'setting the same model is idempotent');
});

test('ensuring a bridge profile creates it once, pins its bot, sets its model and installs its gateway service', async () => {
  const home = await tempHome();
  const values = {
    TELEGRAM_BOT_TOKEN: '55555:bridge-token',
    TELEGRAM_CHAT_ID: '8614315103',
    HERMES_COMMAND: 'hermes',
    OPENROUTER_CODING_MODEL: 'acme/top-model',
  };
  const name = bridgeProfileName(values);
  const dir = bridgeHermesHome(values, home);
  const calls = [];
  const runCommand = (cmd, args) => {
    calls.push([cmd, ...args].join(' '));
    if (args[0] === 'profile' && args[1] === 'create') {
      mkdirSync(join(dir, 'cron'), { recursive: true });
      writeFileSync(join(dir, 'config.yaml'), 'model:\n  default: qwen2.5-coder:7b\n');
      writeFileSync(join(dir, '.env'), 'OPENROUTER_API_KEY=***\n');
    }
    if (args[0] === '--profile' && args[2] === 'cron' && args[3] === 'create') {
      mkdirSync(join(dir, 'cron'), { recursive: true });
      writeFileSync(
        join(dir, 'cron', 'jobs.json'),
        JSON.stringify({ jobs: [{ id: 'watchdogjob', name: 'Gatelane guardrail watchdog', script: 'gatelane-watchdog.sh' }] }),
      );
    }
    return { status: 0, stdout: '', stderr: '' };
  };
  const first = ensureBridgeHermesProfile(values, { home, runCommand, bridgeEnvPath: '/x/.config/gatelane/bridges/2541b231/.env' });
  assert.equal(first.ok, true);
  assert.equal(first.created, true);
  assert.equal(first.name, name);
  assert.equal(first.gateway.ok, true);
  assert.equal(first.watchdog.ok, true);
  assert.equal(first.watchdog.created, true);
  assert.doesNotMatch(calls[0], /HERMES_HOME/);
  assert.match(readFileSync(join(dir, '.env'), 'utf8'), /^TELEGRAM_BOT_TOKEN=55555:bridge-token$/m);
  assert.match(readFileSync(join(dir, '.env'), 'utf8'), /^TELEGRAM_HOME_CHANNEL=8614315103$/m);
  assert.match(readFileSync(join(dir, 'config.yaml'), 'utf8'), /^gateway:\n  standalone: true$/m);
  assert.match(readFileSync(join(dir, 'config.yaml'), 'utf8'), /^  default: acme\/top-model$/m);
  assert.equal(calls[0], `hermes profile create ${name} --clone --no-alias`);
  assert.equal(calls[1], `hermes --profile ${name} gateway install --start-now --start-on-login`);
  assert.match(calls[2], new RegExp(`^hermes --profile ${name} cron create 15m --name Gatelane guardrail watchdog --no-agent --script gatelane-watchdog\\.sh --no-wrap-response --deliver telegram:8614315103$`));
  assert.match(readFileSync(join(dir, 'scripts', 'gatelane-watchdog.sh'), 'utf8'), /--bridge 2541b231$/m);

  const second = ensureBridgeHermesProfile(values, { home, runCommand, bridgeEnvPath: '/x/.config/gatelane/bridges/2541b231/.env' });
  assert.equal(second.ok, true);
  assert.equal(second.created, false);
  assert.equal(second.watchdog.already, true);
  assert.equal(calls.length, 4, 'a second run only checks the gateway service; the watchdog job already exists');
  assert.equal(calls[3], `hermes --profile ${name} gateway install --start-now --start-on-login`);
});

test('ensuring a bridge profile with COMPUTER_USE enables the computer_use toolset in that profile', async () => {
  const home = await tempHome();
  const values = {
    TELEGRAM_BOT_TOKEN: '55555:bridge-token',
    TELEGRAM_CHAT_ID: '8614315103',
    HERMES_COMMAND: 'hermes',
    OPENROUTER_CODING_MODEL: 'acme/top-model',
    COMPUTER_USE: 'true',
  };
  const name = bridgeProfileName(values);
  const dir = bridgeHermesHome(values, home);
  const calls = [];
  const runCommand = (cmd, args, opts) => {
    calls.push({ line: [cmd, ...args].join(' '), env: opts?.env });
    if (args[0] === 'profile' && args[1] === 'create') {
      mkdirSync(join(dir, 'cron'), { recursive: true });
      writeFileSync(join(dir, 'config.yaml'), 'model: {}\n');
      writeFileSync(join(dir, '.env'), '');
    }
    if (args[0] === '--profile' && args[2] === 'cron' && args[3] === 'create') {
      writeFileSync(
        join(dir, 'cron', 'jobs.json'),
        JSON.stringify({ jobs: [{ id: 'watchdogjob', name: 'Gatelane guardrail watchdog', script: 'gatelane-watchdog.sh' }] }),
      );
    }
    return { status: 0, stdout: 'Enabled: computer_use\n', stderr: '' };
  };
  const result = ensureBridgeHermesProfile(values, { home, runCommand });
  assert.equal(result.ok, true);
  assert.equal(result.computerUse.ok, true);
  const enable = calls.find((call) => call.line.includes('tools enable'));
  assert.equal(enable.line, `hermes --profile ${name} tools enable computer_use --platform cli`);
  assert.equal('HERMES_HOME' in enable.env, false);
});

test('a gateway service install failure is reported on the profile result', async () => {
  const home = await tempHome();
  const values = { TELEGRAM_BOT_TOKEN: '55555:bridge-token' };
  const name = bridgeProfileName(values);
  const dir = bridgeHermesHome(values, home);
  const runCommand = (cmd, args) => {
    if (args[0] === 'profile') {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'config.yaml'), 'model: {}\n');
      return { status: 0, stdout: '', stderr: '' };
    }
    return { status: 1, stdout: '', stderr: 'bootstrap failed\n' };
  };
  const result = ensureBridgeHermesProfile(values, { home, runCommand });
  assert.equal(result.ok, true);
  assert.equal(result.gateway.ok, false);
  assert.match(result.gateway.error, /bootstrap failed/);
  assert.equal(result.gateway.name, name);
  const direct = ensureBridgeGatewayService(values, {
    home,
    runCommand: () => ({ status: 0, stdout: '✓ Service installed and loaded!\n', stderr: '' }),
  });
  assert.equal(direct.ok, true);
});

test('a failed profile create is reported, not swallowed', async () => {
  const home = await tempHome();
  const result = ensureBridgeHermesProfile(
    { TELEGRAM_BOT_TOKEN: '55555:bridge-token' },
    { home, runCommand: () => ({ status: 1, stderr: 'hermes missing\n' }) },
  );
  assert.equal(result.ok, false);
  assert.match(result.error, /hermes missing/);
});

test('bridge cron ticks visit only gatelane bridge profiles with their own HERMES_HOME', async () => {
  const home = await tempHome();
  const profilesRoot = join(home, '.hermes', 'profiles');
  const bridgeDir = join(profilesRoot, 'gatelane-aaaaaaaaaaaa');
  const otherDir = join(profilesRoot, 'personal');
  mkdirSync(bridgeDir, { recursive: true });
  mkdirSync(otherDir, { recursive: true });
  writeFileSync(join(bridgeDir, 'config.yaml'), 'gateway:\n  standalone: true\n');
  writeFileSync(join(otherDir, 'config.yaml'), 'model: {}\n');
  const dirs = listBridgeProfileDirs(home);
  assert.deepEqual(dirs.map((entry) => entry.name), ['gatelane-aaaaaaaaaaaa']);

  const calls = [];
  const result = tickBridgeProfiles({
    home,
    command: 'hermes',
    runCommand: (cmd, args, opts) => {
      calls.push({ cmd, args, home: opts.env.HERMES_HOME });
      return { status: 0, stdout: 'ok', stderr: '' };
    },
  });
  assert.equal(result.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, 'hermes');
  assert.deepEqual(calls[0].args, ['cron', 'tick']);
  assert.equal(calls[0].home, bridgeDir);
});

test('detached bridge cron ticks start one child per profile and do not wait for a long job', async () => {
  const home = await tempHome();
  const profilesRoot = join(home, '.hermes', 'profiles');
  const a = join(profilesRoot, 'gatelane-aaaaaaaaaaaa');
  const b = join(profilesRoot, 'gatelane-bbbbbbbbbbbb');
  for (const dir of [a, b]) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'config.yaml'), 'gateway:\n  standalone: true\n');
  }
  const spawned = [];
  const result = tickBridgeProfiles({
    home,
    command: 'hermes',
    detached: true,
    spawnCommand: (cmd, args, opts) => {
      spawned.push({ cmd, args, home: opts.env.HERMES_HOME, detached: opts.detached });
      return { pid: 4242, unref() {} };
    },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(spawned.map((s) => s.home), [a, b]);
  assert.ok(spawned.every((s) => s.detached === true && s.args.join(' ') === 'cron tick'));
  assert.ok(result.profiles.every((p) => p.ok && p.pid === 4242));
});

test('the cron ticker plist starts at boot and fires every minute', () => {
  const plist = cronTickPlist({
    nodePath: '/usr/bin/node',
    script: '/repo/scripts/cron-tick.mjs',
    cwd: '/repo',
    logPath: '/repo/logs/cron-tick.log',
    pathEnv: '/usr/bin:/bin',
  });
  assert.match(plist, /<key>Label<\/key><string>dev\.gatelane\.cron-tick<\/string>/);
  assert.match(plist, /<key>RunAtLoad<\/key><true\/>/);
  assert.match(plist, /<key>StartInterval<\/key><integer>60<\/integer>/);
  assert.match(plist, /scripts\/cron-tick\.mjs/);
});

test('installing the cron ticker writes the launch agent and bootstraps it', async () => {
  const home = await tempHome();
  const root = await tempHome();
  const calls = [];
  const runCommand = (cmd, args) => {
    calls.push([cmd, ...args].join(' '));
    if (args[0] === 'list') return { status: 1, stdout: '', stderr: 'not loaded' };
    return { status: 0, stdout: '', stderr: '' };
  };
  const result = ensureCronTicker({
    root,
    home,
    platform: 'darwin',
    uid: 501,
    execPath: '/usr/bin/node',
    runCommand,
  });
  assert.equal(result.ok, true);
  assert.equal(result.label, CRON_TICK_LABEL);
  const plistPath = join(home, 'Library', 'LaunchAgents', `${CRON_TICK_LABEL}.plist`);
  assert.equal(existsSync(plistPath), true);
  assert.match(readFileSync(plistPath, 'utf8'), /dev\.gatelane\.cron-tick/);
  assert.ok(calls.some((line) => line.startsWith('launchctl bootstrap gui/501')));
});

test('every bridge profile gets its own watchdog cron that checks only that bridge', async () => {
  const home = await tempHome();
  const values = { TELEGRAM_BOT_TOKEN: '55555:bridge-token', TELEGRAM_CHAT_ID: '8614315103' };
  const name = bridgeProfileName(values);
  const dir = bridgeHermesHome(values, home);
  mkdirSync(join(dir, 'cron'), { recursive: true });
  writeFileSync(join(dir, 'config.yaml'), 'model: {}\n');
  const calls = [];
  const runCommand = (cmd, args, opts) => {
    calls.push({ line: [cmd, ...args].join(' '), env: opts?.env });
    if (args[2] === 'cron') {
      writeFileSync(
        join(dir, 'cron', 'jobs.json'),
        JSON.stringify({ watchdogjob: { id: 'watchdogjob', name: WATCHDOG_JOB_NAME, script: WATCHDOG_SCRIPT } }),
      );
    }
    return { status: 0, stdout: '', stderr: '' };
  };
  assert.equal(bridgeNameFromEnvPath('/h/.config/gatelane/bridges/62c0b047/.env'), '62c0b047');
  assert.equal(bridgeNameFromEnvPath('/repo/.env'), 'main');
  const first = ensureWatchdogCron(values, {
    home,
    runCommand,
    root: '/repo',
    nodePath: '/usr/bin/node',
    bridgeName: '62c0b047',
  });
  assert.equal(first.ok, true);
  assert.equal(first.created, true);
  const script = readFileSync(join(dir, 'scripts', WATCHDOG_SCRIPT), 'utf8');
  assert.match(script, /^#!\/bin\/bash\n/);
  assert.match(script, /exec \/usr\/bin\/node \/repo\/scripts\/watchdog\.mjs --bridge 62c0b047$/m);
  assert.deepEqual(calls[0].env.HERMES_HOME, undefined);
  assert.match(calls[0].line, /^hermes --profile gatelane-[0-9a-f]{12} cron create 15m /);
  assert.match(calls[0].line, /--no-agent --script gatelane-watchdog\.sh --no-wrap-response --deliver telegram:8614315103$/);
  const second = ensureWatchdogCron(values, { home, runCommand, root: '/repo', nodePath: '/usr/bin/node', bridgeName: '62c0b047' });
  assert.equal(second.already, true);
  assert.equal(calls.length, 1, 'an existing watchdog job is not created twice');
  const failed = ensureWatchdogCron({ TELEGRAM_BOT_TOKEN: '55555:other' }, {
    home,
    bridgeName: 'x',
    runCommand: () => ({ status: 1, stderr: 'cron create refused\n' }),
  }).ok;
  assert.equal(failed, false, 'a profile without an installed profile directory reports a failure instead of crashing');
  const dir2 = bridgeHermesHome({ TELEGRAM_BOT_TOKEN: '55555:other' }, home);
  mkdirSync(join(dir2, 'cron'), { recursive: true });
  const denied = ensureWatchdogCron({ TELEGRAM_BOT_TOKEN: '55555:other' }, {
    home,
    runCommand: () => ({ status: 1, stderr: 'cron create refused\n' }),
  });
  assert.equal(denied.ok, false);
  assert.match(denied.error, /cron create refused/);
});
