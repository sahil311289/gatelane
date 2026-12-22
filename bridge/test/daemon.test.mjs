import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SERVICE_LABEL, restartBridge, startBridge } from '../src/daemon.mjs';

test('the bridge is detached and the shell is not held', async () => {
  const root = await mkdtemp(join(tmpdir(), 'gatelane-daemon-'));
  let unrefed = false;
  const calls = [];
  const started = startBridge({
    root,
    platform: 'none',
    alive: () => false,
    spawnImpl: (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      return { pid: 4321, unref() { unrefed = true; } };
    },
  });

  assert.equal(started.ok, true);
  assert.equal(started.already, false);
  assert.equal(started.pid, 4321);
  assert.equal(unrefed, true);
  assert.equal(calls[0].opts.detached, true);
  assert.equal(calls[0].opts.stdio[0], 'ignore');
  assert.equal(typeof calls[0].opts.stdio[1], 'number');
  assert.equal(calls[0].opts.stdio[1], calls[0].opts.stdio[2]);
  assert.equal(calls[0].args[0], join(root, 'bridge', 'src', 'bridge.mjs'));
  assert.equal(await readFile(join(root, 'logs', 'bridge.pid'), 'utf8'), '4321\n');
});

test('a live pid is left alone', async () => {
  const root = await mkdtemp(join(tmpdir(), 'gatelane-daemon-'));
  let spawns = 0;
  const spawnImpl = () => {
    spawns += 1;
    return { pid: 99, unref() {} };
  };
  const first = startBridge({ root, platform: 'none', alive: () => false, spawnImpl });
  const second = startBridge({ root, platform: 'none', alive: (pid) => pid === first.pid, spawnImpl });
  assert.equal(second.already, true);
  assert.equal(second.pid, 99);
  assert.equal(spawns, 1);
});

test('macOS installs a launch agent that starts at login and stays up', async () => {
  const root = await mkdtemp(join(tmpdir(), 'gatelane-daemon-'));
  const home = await mkdtemp(join(tmpdir(), 'gatelane-home-'));
  const calls = [];
  let loaded = false;
  const runCommand = (cmd, args) => {
    calls.push([cmd, ...args].join(' '));
    if (args[0] === 'list') {
      if (!loaded) return { status: 1, stdout: '', stderr: 'not found' };
      return { status: 0, stdout: `555\t0\t${SERVICE_LABEL}\n`, stderr: '' };
    }
    if (args[0] === 'bootstrap') loaded = true;
    return { status: 0, stdout: '', stderr: '' };
  };
  const started = startBridge({
    root,
    home,
    uid: 501,
    platform: 'darwin',
    execPath: '/usr/bin/node',
    alive: (pid) => pid === 555,
    runCommand,
    spawnImpl: () => {
      throw new Error('must use launchd, not a loose process');
    },
  });
  assert.equal(started.ok, true);
  assert.equal(started.persistent, true);
  assert.equal(started.pid, 555);
  assert.match(started.stop, /launchctl bootout gui\/501\/dev\.gatelane\.bridge/);
  assert.ok(calls.some((line) => line.startsWith('launchctl bootstrap')));
  assert.ok(calls.some((line) => line.includes('launchctl enable')));
  const plist = await readFile(join(home, 'Library', 'LaunchAgents', `${SERVICE_LABEL}.plist`), 'utf8');
  assert.match(plist, /<key>RunAtLoad<\/key><true\/>/);
  assert.match(plist, /<key>SuccessfulExit<\/key><false\/>/);
  assert.match(plist, /<key>Crashed<\/key><true\/>/);
  assert.match(plist, /bridge\/src\/bridge\.mjs/);

  const again = startBridge({
    root,
    home,
    uid: 501,
    platform: 'darwin',
    alive: (pid) => pid === 555,
    runCommand,
    spawnImpl: () => {
      throw new Error('must not start a second process');
    },
  });
  assert.equal(again.already, true);
  assert.equal(calls.filter((line) => line.startsWith('launchctl bootstrap')).length, 1);
});

test('a second wizard recognizes the pid launchctl prints now and does not unload the service', async () => {
  const root = await mkdtemp(join(tmpdir(), 'gatelane-daemon-'));
  const home = await mkdtemp(join(tmpdir(), 'gatelane-home-'));
  const calls = [];
  const runCommand = (cmd, args) => {
    calls.push([cmd, ...args].join(' '));
    if (args[0] === 'list') {
      return {
        status: 0,
        stdout: `{\n\t"Label" = "${SERVICE_LABEL}";\n\t"PID" = 555;\n}\n`,
        stderr: '',
      };
    }
    return { status: 0, stdout: '', stderr: '' };
  };
  const started = startBridge({
    root,
    home,
    uid: 501,
    platform: 'darwin',
    alive: (pid) => pid === 555,
    runCommand,
    spawnImpl: () => {
      throw new Error('must not start a second process');
    },
  });
  assert.equal(started.already, true);
  assert.equal(started.pid, 555);
  assert.equal(calls.some((line) => line.startsWith('launchctl bootout')), false);
  assert.equal(calls.some((line) => line.startsWith('launchctl bootstrap')), false);
});

test('Linux installs a user service and leaves a running one alone', async () => {
  const root = await mkdtemp(join(tmpdir(), 'gatelane-daemon-'));
  const home = await mkdtemp(join(tmpdir(), 'gatelane-home-'));
  const calls = [];
  let active = false;
  const runCommand = (cmd, args) => {
    calls.push([cmd, ...args].join(' '));
    if (args.includes('is-active')) {
      return { status: active ? 0 : 3, stdout: active ? 'active\n' : 'inactive\n', stderr: '' };
    }
    if (args.includes('enable')) {
      active = true;
      return { status: 0, stdout: '', stderr: '' };
    }
    if (args.includes('MainPID')) return { status: 0, stdout: '777\n', stderr: '' };
    return { status: 0, stdout: '', stderr: '' };
  };
  const started = startBridge({
    root,
    home,
    platform: 'linux',
    execPath: '/usr/bin/node',
    alive: (pid) => pid === 777,
    runCommand,
    spawnImpl: () => {
      throw new Error('must use systemd');
    },
  });
  assert.equal(started.persistent, true);
  assert.equal(started.pid, 777);
  assert.equal(started.stop, 'systemctl --user disable --now gatelane.service');
  const unit = await readFile(join(home, '.config', 'systemd', 'user', 'gatelane.service'), 'utf8');
  assert.match(unit, /Restart=on-failure/);
  assert.match(unit, /WantedBy=default.target/);

  const again = startBridge({
    root,
    home,
    platform: 'linux',
    alive: (pid) => pid === 777,
    runCommand,
    spawnImpl: () => {
      throw new Error('must not start a second process');
    },
  });
  assert.equal(again.already, true);
  assert.equal(calls.filter((line) => line.includes('enable --now')).length, 1);
});

test('a paid bridge gets its own label, log, and env file', async () => {
  const root = await mkdtemp(join(tmpdir(), 'gatelane-daemon-'));
  const home = await mkdtemp(join(tmpdir(), 'gatelane-home-'));
  const envFile = join(home, 'bridges', 'ab12cd34', '.env');
  const runCommand = (cmd, args) => {
    if (args[0] === 'list') return { status: 0, stdout: `{"Label" = "dev.gatelane.bridge.ab12cd34"; "PID" = 42;}\n`, stderr: '' };
    return { status: 0, stdout: '', stderr: '' };
  };
  const started = startBridge({
    root,
    home,
    uid: 501,
    platform: 'darwin',
    id: 'ab12cd34',
    envFile,
    execPath: '/usr/bin/node',
    alive: (pid) => pid === 42,
    runCommand,
    spawnImpl: () => {
      throw new Error('must use launchd');
    },
  });
  assert.equal(started.ok, true);
  assert.match(started.stop, /dev\.gatelane\.bridge\.ab12cd34/);
  const plist = await readFile(join(home, 'Library', 'LaunchAgents', 'dev.gatelane.bridge.ab12cd34.plist'), 'utf8');
  assert.match(plist, /GATELANE_ENV/);
  assert.match(plist, /ab12cd34/);
  assert.match(plist, /bridge-ab12cd34\.log/);
  const free = await readFile(join(home, 'Library', 'LaunchAgents', 'dev.gatelane.bridge.plist'), 'utf8').then(() => true, () => false);
  assert.equal(free, false);
});

test('restarting a loaded launch agent uses kickstart -k and never bootout', async () => {
  const root = await mkdtemp(join(tmpdir(), 'gatelane-daemon-'));
  const home = await mkdtemp(join(tmpdir(), 'gatelane-home-'));
  const calls = [];
  let pid = 555;
  const runCommand = (cmd, args) => {
    calls.push([cmd, ...args].join(' '));
    if (args[0] === 'list') return { status: 0, stdout: `${pid}\t0\t${SERVICE_LABEL}\n`, stderr: '' };
    if (args[0] === 'kickstart') {
      pid = 556;
      return { status: 0, stdout: '', stderr: '' };
    }
    return { status: 0, stdout: '', stderr: '' };
  };
  const out = restartBridge({
    root,
    home,
    uid: 501,
    platform: 'darwin',
    execPath: '/usr/bin/node',
    runCommand,
    spawnImpl: () => {
      throw new Error('must use launchd');
    },
  });
  assert.equal(out.ok, true);
  assert.equal(out.restarted, true);
  assert.equal(out.pid, 556);
  assert.ok(calls.includes(`launchctl kickstart -k gui/501/${SERVICE_LABEL}`));
  assert.equal(calls.some((line) => line.startsWith('launchctl bootout')), false);
  assert.equal(await readFile(join(root, 'logs', 'bridge.pid'), 'utf8'), '556\n');
});

test('restarting a booted-out launch agent bootstraps it back', async () => {
  const root = await mkdtemp(join(tmpdir(), 'gatelane-daemon-'));
  const home = await mkdtemp(join(tmpdir(), 'gatelane-home-'));
  const calls = [];
  let loaded = false;
  const runCommand = (cmd, args) => {
    calls.push([cmd, ...args].join(' '));
    if (args[0] === 'list') {
      if (!loaded) return { status: 1, stdout: '', stderr: 'not found' };
      return { status: 0, stdout: `557\t0\t${SERVICE_LABEL}\n`, stderr: '' };
    }
    if (args[0] === 'bootstrap') loaded = true;
    return { status: 0, stdout: '', stderr: '' };
  };
  const out = restartBridge({
    root,
    home,
    uid: 501,
    platform: 'darwin',
    execPath: '/usr/bin/node',
    alive: (pid) => pid === 557,
    runCommand,
    spawnImpl: () => {
      throw new Error('must use launchd');
    },
  });
  assert.equal(out.ok, true);
  assert.equal(out.restarted, true);
  assert.equal(out.persistent, true);
  assert.equal(out.pid, 557);
  assert.ok(calls.some((line) => line.startsWith('launchctl bootstrap gui/501')));
  assert.equal(calls.some((line) => line.startsWith('launchctl bootout')), false);
});

test('restarting a Linux user service uses systemctl restart and keeps the unit loaded', async () => {
  const root = await mkdtemp(join(tmpdir(), 'gatelane-daemon-'));
  const home = await mkdtemp(join(tmpdir(), 'gatelane-home-'));
  const calls = [];
  const runCommand = (cmd, args) => {
    calls.push([cmd, ...args].join(' '));
    if (args.includes('MainPID')) return { status: 0, stdout: '778\n', stderr: '' };
    return { status: 0, stdout: '', stderr: '' };
  };
  const out = restartBridge({
    root,
    home,
    platform: 'linux',
    execPath: '/usr/bin/node',
    runCommand,
    spawnImpl: () => {
      throw new Error('must use systemd');
    },
  });
  assert.equal(out.ok, true);
  assert.equal(out.restarted, true);
  assert.equal(out.pid, 778);
  assert.ok(calls.includes('systemctl --user restart gatelane.service'));
  assert.equal(calls.some((line) => line.includes('disable')), false);
  assert.equal(await readFile(join(root, 'logs', 'bridge.pid'), 'utf8'), '778\n');
});
