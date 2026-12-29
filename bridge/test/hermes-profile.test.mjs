import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  CRON_TICK_LABEL,
  cronTickPlist,
  ensureBridgeHermesProfile,
  ensureCronTicker,
  listBridgeProfileDirs,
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
});

test('ensuring a bridge profile creates it once, pins its bot, and is repeatable', async () => {
  const home = await tempHome();
  const values = {
    TELEGRAM_BOT_TOKEN: '55555:bridge-token',
    TELEGRAM_CHAT_ID: '8614315103',
    HERMES_COMMAND: 'hermes',
  };
  const name = bridgeProfileName(values);
  const dir = bridgeHermesHome(values, home);
  const calls = [];
  const runCommand = (cmd, args) => {
    calls.push([cmd, ...args].join(' '));
    if (args[0] === 'profile' && args[1] === 'create') {
      mkdirSync(join(dir, 'cron'), { recursive: true });
      writeFileSync(join(dir, 'config.yaml'), 'model:\n  default: x\n');
      writeFileSync(join(dir, '.env'), 'OPENROUTER_API_KEY=***\n');
    }
    return { status: 0, stdout: '', stderr: '' };
  };
  const first = ensureBridgeHermesProfile(values, { home, runCommand });
  assert.equal(first.ok, true);
  assert.equal(first.created, true);
  assert.equal(first.name, name);
  assert.doesNotMatch(calls[0], /HERMES_HOME/);
  assert.match(readFileSync(join(dir, '.env'), 'utf8'), /^TELEGRAM_BOT_TOKEN=55555:bridge-token$/m);
  assert.match(readFileSync(join(dir, '.env'), 'utf8'), /^TELEGRAM_HOME_CHANNEL=8614315103$/m);
  assert.match(readFileSync(join(dir, 'config.yaml'), 'utf8'), /^gateway:\n  standalone: true$/m);

  const second = ensureBridgeHermesProfile(values, { home, runCommand });
  assert.equal(second.ok, true);
  assert.equal(second.created, false);
  assert.equal(calls.length, 1);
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
