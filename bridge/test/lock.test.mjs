import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  acquireBotLock,
  acquireHermesBotLock,
  hermesLockDir,
  hermesLockPathFor,
  lockPathFor,
  releaseBotLock,
  releaseHermesBotLock,
} from '../src/lock.mjs';

test('a bot token gets one live owner; stale pids are taken over', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-lock-'));
  const first = await acquireBotLock({ dir, token: '123:abc', pid: 111, alive: () => true });
  assert.equal(first.ok, true);
  assert.equal(await readFile(first.path, 'utf8'), '111\n');
  assert.equal(lockPathFor({ dir, token: '123:abc' }), first.path);

  const second = await acquireBotLock({ dir, token: '123:abc', pid: 222, alive: () => true });
  assert.equal(second.ok, false);
  assert.match(second.error, /already polling this bot token \(pid 111\)/);

  // The first process died; the lock is stale and can be taken over.
  const third = await acquireBotLock({ dir, token: '123:abc', pid: 333, alive: (pid) => pid === 333 });
  assert.equal(third.ok, true);
  assert.equal(await readFile(third.path, 'utf8'), '333\n');

  // A different token has its own lock.
  const other = await acquireBotLock({ dir, token: '999:xyz', pid: 444, alive: () => true });
  assert.equal(other.ok, true);
  assert.notEqual(other.path, third.path);

  await releaseBotLock(third.path);
  await writeFile(third.path, 'stale');
  const fourth = await acquireBotLock({ dir, token: '123:abc', pid: 555, alive: () => false });
  assert.equal(fourth.ok, true);
});

test('a bridge holds the Hermes bot-token lock so its profile gateway does not poll the same bot', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-hermes-lock-'));
  const lock = await acquireHermesBotLock({
    token: '123:abc',
    dir,
    pid: 111,
    profileHome: '/home/.hermes/profiles/gatelane-abc',
    profileName: 'gatelane-abc',
  });
  assert.equal(lock.ok, true);
  const record = JSON.parse(await readFile(lock.path, 'utf8'));
  assert.equal(record.pid, 111);
  assert.equal(record.scope, 'telegram-bot-token');
  assert.equal(record.metadata.owner_kind, 'process');
  assert.equal(record.profile, 'gatelane-abc');
  assert.equal(hermesLockPathFor({ dir, token: '123:abc' }), lock.path);

  // A second live bridge may not steal the same token's Hermes lock.
  const second = await acquireHermesBotLock({ token: '123:abc', dir, pid: 222, alive: () => true });
  assert.equal(second.ok, false);
  assert.match(second.error, /pid 111/);

  await releaseHermesBotLock(lock.path, { pid: 222 });
  assert.equal(JSON.parse(await readFile(lock.path, 'utf8')).pid, 111, 'a different pid does not release our lock');
  await releaseHermesBotLock(lock.path, { pid: 111 });
  await assert.rejects(readFile(lock.path, 'utf8'));
});

test('Hermes lock directory follows HERMES_GATEWAY_LOCK_DIR, XDG_STATE_HOME, then the default state path', () => {
  assert.equal(hermesLockDir({ env: { HERMES_GATEWAY_LOCK_DIR: '/tmp/locks' }, home: '/home/me' }), '/tmp/locks');
  assert.equal(hermesLockDir({ env: { XDG_STATE_HOME: '/tmp/state' }, home: '/home/me' }), '/tmp/state/hermes/gateway-locks');
  assert.equal(hermesLockDir({ env: { XDG_STATE_HOME: 'relative' }, home: '/home/me' }), '/home/me/.local/state/hermes/gateway-locks');
});
