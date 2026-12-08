import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { capCheck, describeUsage, readUsage, recordRun, todayUsage, usagePath } from '../src/usage.mjs';
import { readRules } from '../src/rules.mjs';
import { stampOf } from '../src/sort.mjs';

test('usage lives under the queue repo', () => {
  assert.equal(usagePath({ QUEUE_REPO: '/q', AGENT_REPO: '/w' }), '/q/.gatelane/usage.json');
  assert.equal(usagePath({ QUEUE_REPO: '', AGENT_REPO: '/w' }), '/w/.gatelane/usage.json');
  assert.equal(usagePath({}), '');
});

test('a missing file is zero usage, and runs accumulate in one day', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-usage-'));
  const values = { QUEUE_REPO: dir };
  const now = new Date();

  assert.deepEqual(await todayUsage(values, { now }), { ok: true, date: stampOf(now), tasks: 0, minutes: 0 });

  await recordRun(values, { minutes: 2.5, now });
  const afterOne = await recordRun(values, { minutes: 1.5, now });
  assert.equal(afterOne.tasks, 2);
  assert.equal(afterOne.minutes, 4);
  assert.equal((await readUsage(values)).tasks, 2);
});

test('yesterday does not count against today', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-usage-'));
  const values = { QUEUE_REPO: dir };
  await recordRun(values, { minutes: 30, now: new Date('2026-12-06T10:00:00Z') });
  const today = await todayUsage(values, { now: new Date('2026-12-07T10:00:00Z') });
  assert.equal(today.tasks, 0);
  assert.equal(today.minutes, 0);
});

test('the caps refuse at the limit and allow under it', () => {
  const strict = readRules({ MAX_TASKS_PER_DAY: '3', MAX_RUN_MINUTES_PER_DAY: '30' });
  assert.equal(capCheck({ rules: strict, usage: { tasks: 2, minutes: 10 } }).ok, true);
  const tasksHit = capCheck({ rules: strict, usage: { tasks: 3, minutes: 10 } });
  assert.equal(tasksHit.ok, false);
  assert.match(tasksHit.reason, /3 tasks already ran today/);
  const timeHit = capCheck({ rules: strict, usage: { tasks: 1, minutes: 30 } });
  assert.equal(timeHit.ok, false);
  assert.match(timeHit.reason, /30 minutes of agent time/);

  const open = readRules({});
  assert.equal(capCheck({ rules: open, usage: { tasks: 99, minutes: 999 } }).ok, true, 'no cap by default');
});

test('the caps can be described for the chat', () => {
  const rules = readRules({ MAX_TASKS_PER_DAY: '5' });
  assert.match(describeUsage({ tasks: 2, minutes: 7 }, rules), /today: 2 tasks, 7 min/);
  assert.match(describeUsage({ tasks: 2, minutes: 7 }, rules), /cap 5 tasks/);
  assert.match(describeUsage({ tasks: 0, minutes: 0 }, readRules({})), /no daily cap/);
});
