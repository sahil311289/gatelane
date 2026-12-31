import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { engineFor } from '../src/local.mjs';
import {
  installLocalEngineService,
  launchAgentPath,
  launchAgentPlist,
  localServiceStatus,
  serviceLabel,
  systemdUserUnit,
  waitForEngine,
} from '../src/local-service.mjs';

const magnitude = engineFor('magnitude');
const home = '/Users/sam';
const base = {
  label: serviceLabel('magnitude'),
  binPath: '/Users/sam/.magnitude/bin/magnitude',
  args: ['serve'],
  logPath: '/Users/sam/.gatelane/logs/magnitude.log',
  home,
  pathEnv: '/usr/bin:/bin',
};

// The part that makes it come back: start at login, and after a crash.
test('the launch agent starts at login and is kept alive after a crash', () => {
  const text = launchAgentPlist(base);
  assert.equal(serviceLabel('magnitude'), 'dev.gatelane.local.magnitude');
  assert.match(text, /<key>Label<\/key><string>dev\.gatelane\.local\.magnitude<\/string>/);
  assert.match(text, /<string>\/Users\/sam\/\.magnitude\/bin\/magnitude<\/string>/);
  assert.match(text, /<string>serve<\/string>/);
  assert.match(text, /<key>RunAtLoad<\/key><true\/>/);
  assert.match(text, /<key>KeepAlive<\/key>\s*<dict>\s*<key>SuccessfulExit<\/key><false\/>\s*<key>Crashed<\/key><true\/>/);
  assert.match(text, /<key>ThrottleInterval<\/key><integer>10<\/integer>/);
  assert.match(text, /<key>StandardErrorPath<\/key><string>\/Users\/sam\/\.gatelane\/logs\/magnitude\.log<\/string>/);
  // launchd does not read a shell profile, so HOME and PATH are explicit.
  assert.match(text, /<key>HOME<\/key><string>\/Users\/sam<\/string>/);
});

// The binary path must be the shim, never a versioned path inside ~/.magnitude/cli.
test('the service runs the shim so an update does not break it', () => {
  assert.match(launchAgentPlist(base), /\.magnitude\/bin\/magnitude/);
  assert.doesNotMatch(launchAgentPlist(base), /\.magnitude\/cli/);
});

test('a value that could break the plist is escaped', () => {
  const text = launchAgentPlist({ ...base, home: '/Users/a&b', logPath: '/tmp/a<b>.log' });
  assert.match(text, /\/Users\/a&amp;b/);
  assert.match(text, /a&lt;b&gt;\.log/);
});

test('the systemd unit restarts on failure and starts at login', () => {
  const unit = systemdUserUnit(base);
  assert.match(unit, /ExecStart="\/Users\/sam\/\.magnitude\/bin\/magnitude" "serve"/);
  assert.match(unit, /Restart=on-failure/);
  assert.match(unit, /WantedBy=default\.target/);
});

function commandLog() {
  const calls = [];
  const runCommand = (cmd, args) => {
    calls.push([cmd, ...args].join(' '));
    if (cmd === 'launchctl' && args[0] === 'list') return { status: 0, stdout: '', stderr: '' };
    return { status: 0, stdout: '', stderr: '' };
  };
  return { calls, runCommand };
}

test('installing writes the agent and loads it (macOS)', async () => {
  const homeDir = await mkdtemp(join(tmpdir(), 'gatelane-service-'));
  const { calls, runCommand } = commandLog();
  const result = await installLocalEngineService({ existsImpl: () => true,  engine: magnitude, binPath: '/opt/magnitude', platform: 'darwin', home: homeDir, uid: 501, runCommand });
  assert.equal(result.ok, true);
  assert.equal(result.label, 'dev.gatelane.local.magnitude');
  assert.equal(result.path, launchAgentPath(homeDir, 'dev.gatelane.local.magnitude'));
  assert.match(await readFile(result.path, 'utf8'), /RunAtLoad/);
  assert.deepEqual(calls.slice(-1), ['launchctl bootstrap gui/501 ' + result.path]);
  assert.equal(result.stop, 'launchctl bootout gui/501/dev.gatelane.local.magnitude');
});

test('a second identical install does not bounce the service', async () => {
  const homeDir = await mkdtemp(join(tmpdir(), 'gatelane-service-'));
  const first = commandLog();
  await installLocalEngineService({ existsImpl: () => true,  engine: magnitude, binPath: '/opt/magnitude', platform: 'darwin', home: homeDir, uid: 501, runCommand: first.runCommand });
  // Now the supervisor lists it, and the definition has not changed.
  const second = commandLog();
  const runCommand = (cmd, args) => {
    if (cmd === 'launchctl' && args[0] === 'list') {
      return { status: 0, stdout: '1234\t0\tdev.gatelane.local.magnitude\n', stderr: '' };
    }
    return second.runCommand(cmd, args);
  };
  const result = await installLocalEngineService({ existsImpl: () => true,  engine: magnitude, binPath: '/opt/magnitude', platform: 'darwin', home: homeDir, uid: 501, runCommand });
  assert.equal(result.already, true);
  assert.deepEqual(second.calls, []);
});

test('a changed definition is reloaded', async () => {
  const homeDir = await mkdtemp(join(tmpdir(), 'gatelane-service-'));
  await installLocalEngineService({ existsImpl: () => true,  engine: magnitude, binPath: '/old/magnitude', platform: 'darwin', home: homeDir, uid: 501, runCommand: commandLog().runCommand });
  const second = commandLog();
  const result = await installLocalEngineService({ existsImpl: () => true,  engine: magnitude, binPath: '/new/magnitude', platform: 'darwin', home: homeDir, uid: 501, runCommand: second.runCommand });
  assert.equal(result.reloaded, true);
  assert.ok(!second.calls.some((call) => call.startsWith('launchctl bootout')), 'nothing was loaded under the new file yet');
  assert.match(await readFile(result.path, 'utf8'), /\/new\/magnitude/);
});

test('a supervisor that refuses is reported, not swallowed', async () => {
  const homeDir = await mkdtemp(join(tmpdir(), 'gatelane-service-'));
  const runCommand = (cmd, args) => {
    if (cmd === 'launchctl' && args[0] === 'bootstrap') return { status: 5, stdout: '', stderr: 'Bootstrap failed: 5: Input/output error' };
    return { status: 0, stdout: '', stderr: '' };
  };
  const result = await installLocalEngineService({ existsImpl: () => true,  engine: magnitude, binPath: '/opt/magnitude', platform: 'darwin', home: homeDir, uid: 501, runCommand });
  assert.equal(result.ok, false);
  assert.match(result.error, /Bootstrap failed/);
});

test('a login item pointing at no binary is refused', async () => {
  const homeDir = await mkdtemp(join(tmpdir(), 'gatelane-service-'));
  const result = await installLocalEngineService({
    engine: magnitude,
    binPath: '/usr/bin/tool-that-is-not-there',
    platform: 'darwin',
    home: homeDir,
    uid: 501,
    runCommand: commandLog().runCommand,
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /is not there/);
  await assert.rejects(readFile(launchAgentPath(homeDir, 'dev.gatelane.local.magnitude'), 'utf8'));
});

test('a platform with no user supervisor asks for a manual start', async () => {
  const result = await installLocalEngineService({ existsImpl: () => true,  engine: magnitude, binPath: '/opt/magnitude', platform: 'win32', home, runCommand: commandLog().runCommand });
  assert.equal(result.ok, false);
  assert.equal(result.unsupported, true);
});

test('an engine with no service definition is refused', async () => {
  const result = await installLocalEngineService({ existsImpl: () => true, engine: { value: 'other', label: 'Other' }, binPath: '/opt/other', runCommand: commandLog().runCommand });
  assert.equal(result.ok, false);
});

test('the status check says whether the service is installed and running', async () => {
  const homeDir = await mkdtemp(join(tmpdir(), 'gatelane-service-'));
  const notYet = await localServiceStatus({ engine: magnitude, home: homeDir, platform: 'darwin', readFileImpl: async () => { throw new Error('missing'); } });
  assert.equal(notYet.installed, false);

  await installLocalEngineService({ existsImpl: () => true,  engine: magnitude, binPath: '/opt/magnitude', platform: 'darwin', home: homeDir, uid: 501, runCommand: commandLog().runCommand });
  const running = await localServiceStatus({
    engine: magnitude,
    home: homeDir,
    platform: 'darwin',
    runCommand: (cmd, args) => (cmd === 'launchctl' && args[0] === 'list'
      ? { status: 0, stdout: '99\t0\tdev.gatelane.local.magnitude\n', stderr: '' }
      : { status: 0, stdout: '', stderr: '' }),
  });
  assert.equal(running.installed, true);
  assert.equal(running.running, true);
  assert.match(running.logPath, /magnitude\.log$/);
});

test('waiting for the engine polls until it answers, then gives up', async () => {
  let calls = 0;
  const models = { data: [{ id: 'a-model' }] };
  const ready = await waitForEngine({
    baseUrl: 'http://127.0.0.1:10100/inference',
    sleep: async () => {},
    fetchImpl: async () => {
      calls += 1;
      if (calls < 3) throw new Error('connect ECONNREFUSED');
      return { ok: true, status: 200, text: async () => JSON.stringify(models) };
    },
  });
  assert.equal(ready.ok, true);
  assert.deepEqual(ready.models, ['a-model']);
  assert.equal(calls, 3);

  const slow = await waitForEngine({
    baseUrl: 'http://127.0.0.1:10100/inference',
    timeoutMs: 0,
    sleep: async () => {},
    fetchImpl: async () => {
      throw new Error('connect ECONNREFUSED');
    },
  });
  assert.equal(slow.ok, false);
  assert.match(slow.error, /ECONNREFUSED/);
});
