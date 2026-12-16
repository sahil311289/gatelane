import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { pruneClineSessions, protectedSessionIds } from '../../scripts/prune.mjs';

async function old(path, when) {
  await utimes(path, when, when);
}

async function makeSession(home, id, status, ageDays, now) {
  const dir = join(home, '.cline', 'data', 'sessions', id);
  await mkdir(dir, { recursive: true });
  const manifest = join(dir, `${id}.json`);
  const messages = join(dir, `${id}.messages.json`);
  await writeFile(manifest, JSON.stringify({ session_id: id, status }));
  await writeFile(messages, JSON.stringify({ sessionId: id, messages: [1, 2, 3] }));
  const when = new Date(now - ageDays * 86_400_000);
  await old(manifest, when);
  await old(messages, when);
  await old(dir, when);
  return dir;
}

test('prune keeps running, recent and state-referenced sessions and removes only old ones', async () => {
  const home = await mkdtemp(join(tmpdir(), 'gatelane-prune-'));
  const now = Date.now();
  const workDir = join(home, 'work');
  const stateDir = join(workDir, 'repo-queue', '.gatelane');
  await mkdir(stateDir, { recursive: true });
  await writeFile(
    join(stateDir, 'state.json'),
    JSON.stringify({ sessions: { 42: 'protected-1' }, clineSessionId: 'protected-2' }),
  );
  const outsideQueue = join(home, 'elsewhere', 'my-queue');
  await mkdir(join(outsideQueue, '.gatelane'), { recursive: true });
  await writeFile(join(outsideQueue, '.gatelane', 'state.json'), JSON.stringify({ sessions: { 7: 'env-protected' } }));
  const bridgeDir = join(home, '.config', 'gatelane', 'bridges', 'abc');
  await mkdir(bridgeDir, { recursive: true });
  await writeFile(join(bridgeDir, '.env'), `QUEUE_REPO=${outsideQueue}\n`);

  const oldUnused = await makeSession(home, 'old-unused', 'failed', 30, now);
  const oldProtected = await makeSession(home, 'protected-1', 'idle', 30, now);
  const oldProtected2 = await makeSession(home, 'protected-2', 'idle', 30, now);
  const oldEnvProtected = await makeSession(home, 'env-protected', 'idle', 30, now);
  const oldRunning = await makeSession(home, 'old-running', 'running', 30, now);
  const recent = await makeSession(home, 'recent', 'idle', 1, now);

  const logsDir = join(home, '.cline', 'data', 'logs');
  await mkdir(logsDir, { recursive: true });
  const oldLog = join(logsDir, 'old.log');
  const newLog = join(logsDir, 'new.log');
  await writeFile(oldLog, 'old log');
  await writeFile(newLog, 'new log');
  await old(oldLog, new Date(now - 30 * 86_400_000));

  const ids = await protectedSessionIds({ home, workDir });
  assert.deepEqual([...ids].sort(), ['env-protected', 'protected-1', 'protected-2']);

  const sessionsDir = join(home, '.cline', 'data', 'sessions');
  const dry = await pruneClineSessions({ home, workDir, sessionsDir, logsDir, olderThanDays: 7, now, dryRun: true });
  assert.equal(dry.ok, true);
  assert.equal(dry.sessions.removed, 1);
  assert.equal(dry.sessions.protected, 3);
  assert.equal(dry.sessions.running, 1);
  assert.equal(dry.sessions.recent, 1);
  assert.equal(dry.logs.removed, 1);
  assert.ok(existsSync(oldUnused), 'dry run deletes nothing');
  assert.ok(existsSync(oldLog));

  const done = await pruneClineSessions({ home, workDir, sessionsDir, logsDir, olderThanDays: 7, now });
  assert.equal(done.ok, true);
  assert.deepEqual(done.removedIds, ['old-unused']);
  assert.ok(!existsSync(oldUnused), 'old unused session is removed');
  assert.ok(existsSync(oldProtected), 'session referenced by state is kept');
  assert.ok(existsSync(oldProtected2), 'clineSessionId is protected too');
  assert.ok(existsSync(oldEnvProtected), 'a queue repo outside ~/work found via bridge .env is protected');
  assert.ok(existsSync(oldRunning), 'a running session is kept');
  assert.ok(existsSync(recent), 'a recent session is kept');
  assert.ok(!existsSync(oldLog), 'old log is removed');
  assert.ok(existsSync(newLog), 'recent log is kept');

  const bad = await pruneClineSessions({ home, olderThanDays: 0 });
  assert.equal(bad.ok, false);
});
