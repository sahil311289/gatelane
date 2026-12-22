import assert from 'node:assert/strict';
import { test } from 'node:test';

import { restartAll, scheduleRestartAll } from '../../scripts/restart.mjs';

test('restartAll restarts paid bridges first and the free bridge last', async () => {
  const calls = [];
  const list = async () => [
    { id: '', name: 'main', envPath: '/tmp/gatelane/.env' },
    { id: 'ab12cd34', name: 'ab12cd34', envPath: '/tmp/home/bridges/ab12cd34/.env' },
  ];
  const restart = (options) => {
    calls.push(options);
    return { ok: true, restarted: true, pid: 100 + calls.length };
  };
  const results = await restartAll({ list, restart });
  assert.deepEqual(calls.map((c) => c.id), ['ab12cd34', '']);
  assert.equal(calls[0].envFile, '/tmp/home/bridges/ab12cd34/.env');
  assert.equal(calls[1].envFile, '');
  assert.deepEqual(results.map((r) => r.name), ['ab12cd34', 'main']);
  assert.ok(results.every((r) => r.ok));
});

test('scheduleRestartAll detaches the worker so restarting the caller bridge cannot interrupt it', () => {
  let spawned;
  let unrefed = false;
  const out = scheduleRestartAll({
    execPath: '/usr/bin/node',
    delayMs: 1500,
    spawnImpl: (cmd, args, opts) => {
      spawned = { cmd, args, opts };
      return {
        pid: 4321,
        unref() {
          unrefed = true;
        },
      };
    },
  });
  assert.equal(out.ok, true);
  assert.equal(out.pid, 4321);
  assert.equal(unrefed, true);
  assert.equal(spawned.cmd, '/usr/bin/node');
  assert.match(spawned.args[0], /scripts\/restart\.mjs$/);
  assert.deepEqual(spawned.args.slice(1), ['--worker']);
  assert.equal(spawned.opts.detached, true);
  assert.equal(spawned.opts.stdio, 'ignore');
  assert.equal(spawned.opts.env.GATELANE_RESTART_DELAY_MS, '1500');
});
