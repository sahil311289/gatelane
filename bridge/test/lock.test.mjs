import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { acquireBotLock, lockPathFor, releaseBotLock } from '../src/lock.mjs';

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
