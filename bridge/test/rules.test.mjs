import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  canStartAnother,
  describeRules,
  dueForAutoUpdate,
  readRules,
  RULE_DEFAULTS,
} from '../src/rules.mjs';

test('the defaults are one task at a time and no automatic updates', () => {
  const rules = readRules({});
  assert.equal(rules.maxConcurrentTasks, 1);
  assert.equal(rules.autoStartNext, false);
  assert.equal(rules.autoUpdateMinutes, 0);
  assert.equal(rules.autoShip, false);
  assert.equal(rules.mergeRequiresApproval, true);
  assert.equal(rules.requireGate, true);
  assert.equal(rules.branchPrefix, 'agent/');
  assert.equal(rules.conventionalCommits, true);
});

test('values are parsed from the env strings people actually type', () => {
  const rules = readRules({
    MAX_CONCURRENT_TASKS: '3',
    AUTO_START_NEXT: 'yes',
    AUTO_UPDATE_MINUTES: '30',
    AUTO_SHIP: 'on',
    MERGE_REQUIRES_APPROVAL: 'false',
    REQUIRE_GATE: '0',
    BRANCH_PREFIX: 'bot/',
    CONVENTIONAL_COMMITS: 'no',
  });
  assert.equal(rules.maxConcurrentTasks, 3);
  assert.equal(rules.autoStartNext, true);
  assert.equal(rules.autoUpdateMinutes, 30);
  assert.equal(rules.autoShip, true);
  assert.equal(rules.mergeRequiresApproval, false);
  assert.equal(rules.requireGate, false);
  assert.equal(rules.branchPrefix, 'bot/');
  assert.equal(rules.conventionalCommits, false);
});

test('nonsense falls back to the default rather than breaking a run', () => {
  const rules = readRules({ MAX_CONCURRENT_TASKS: 'many', AUTO_UPDATE_MINUTES: '-5' });
  assert.equal(rules.maxConcurrentTasks, 1);
  assert.equal(rules.autoUpdateMinutes, 0);
});

test('one task at a time refuses a second start, multiple allows it', () => {
  const single = readRules({});
  assert.equal(canStartAnother({ rules: single, openTasks: 0 }).ok, true);
  assert.equal(canStartAnother({ rules: single, openTasks: 1 }).ok, false);
  assert.match(canStartAnother({ rules: single, openTasks: 1 }).reason, /one task at a time/);
  const many = readRules({ MAX_CONCURRENT_TASKS: '2' });
  assert.equal(canStartAnother({ rules: many, openTasks: 0 }).ok, true);
  assert.equal(canStartAnother({ rules: many, openTasks: 1 }).ok, true);
  assert.equal(canStartAnother({ rules: many, openTasks: 2 }).ok, false);
  assert.match(canStartAnother({ rules: many, openTasks: 2 }).reason, /limit is 2/);
});

test('automatic updates respect the interval, and off means off', () => {
  const now = Date.UTC(2026, 11, 7, 12, 0, 0);
  assert.deepEqual(dueForAutoUpdate({ now, everyMinutes: 0 }), {
    due: false,
    reason: 'automatic updates are off',
  });
  assert.equal(dueForAutoUpdate({ now, everyMinutes: 30 }).due, true, 'nothing ran yet');
  const tenMinutesAgo = now - 10 * 60_000;
  const waiting = dueForAutoUpdate({ now, lastRunAt: tenMinutesAgo, everyMinutes: 30 });
  assert.equal(waiting.due, false);
  assert.match(waiting.reason, /20 min/);
  assert.equal(dueForAutoUpdate({ now, lastRunAt: now - 31 * 60_000, everyMinutes: 30 }).due, true);
});

test('the rules can be read out in chat', () => {
  const text = describeRules(readRules({ MAX_CONCURRENT_TASKS: '2', AUTO_UPDATE_MINUTES: '15' }));
  assert.match(text, /tasks at a time: 2/);
  assert.match(text, /tasks start when you message, not on a timer/);
  assert.match(text, /merge without asking: no/);
});

test('every default has a key in the env file', () => {
  for (const key of Object.keys(RULE_DEFAULTS)) {
    assert.ok(/^[A-Z_]+$/.test(key), key);
  }
});
