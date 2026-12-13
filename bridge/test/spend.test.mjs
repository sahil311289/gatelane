import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { capState, describeSpend, markWarned, providerUsage, spendCaps, todaySpend, warnedToday } from '../src/spend.mjs';

const local = { MODEL_ORDER: 'local', LOCAL_LLM_BASE_URL: 'http://127.0.0.1:10100/inference' };
const cloud = { MODEL_ORDER: 'openrouter', OPENROUTER_API_KEY: 'sk-or-test' };
async function repo() {
  return { QUEUE_REPO: await mkdtemp(join(tmpdir(), 'gatelane-spend-')) };
}
const keyJson = (usage) => ({ ok: true, status: 200, text: async () => JSON.stringify({ data: { usage, limit: 50 } }) });

test('a local model costs nothing and is not asked about', async () => {
  const values = await repo();
  let asked = 0;
  const spend = await todaySpend({ ...values, ...local }, { now: new Date('2026-12-12T09:00:00Z'), fetchImpl: async () => { asked += 1; } });
  assert.equal(spend.usd, 0);
  assert.equal(spend.measured, false);
  assert.equal(asked, 0, 'no provider call for a local model');
});

test('today is the provider total minus the total when the day started', async () => {
  const values = await repo();
  const now = new Date('2026-12-12T09:00:00Z');
  const first = await todaySpend({ ...values, ...cloud }, { now, fetchImpl: async () => keyJson(20) });
  assert.equal(first.usd, 0, 'the first call of the day sets the baseline');
  assert.equal(first.measured, true);

  const later = await todaySpend({ ...values, ...cloud }, { now: new Date('2026-12-12T14:00:00Z'), fetchImpl: async () => keyJson(22.5) });
  assert.equal(later.usd, 2.5);

  const tomorrow = await todaySpend({ ...values, ...cloud }, { now: new Date('2026-12-13T08:00:00Z'), fetchImpl: async () => keyJson(30) });
  assert.equal(tomorrow.date, '2026-12-13');
  assert.equal(tomorrow.usd, 0, 'a new day starts from what the key had already spent');
});

test('a provider that cannot be reached keeps the last figure and says it is unmeasured', async () => {
  const values = await repo();
  const now = new Date('2026-12-12T09:00:00Z');
  await todaySpend({ ...values, ...cloud }, { now, fetchImpl: async () => keyJson(10) });
  await todaySpend({ ...values, ...cloud }, { now, fetchImpl: async () => keyJson(13) });
  const offline = await todaySpend({ ...values, ...cloud }, {
    now,
    fetchImpl: async () => {
      throw new Error('getaddrinfo ENOTFOUND openrouter.ai');
    },
  });
  assert.equal(offline.measured, false);
  assert.equal(offline.usd, 3, 'the last measured figure is kept');
  assert.match(offline.reason, /ENOTFOUND/);
});

test('the caps are read from the environment, and 0 means none', () => {
  assert.deepEqual(spendCaps({ DAILY_SOFT_USD: '2', DAILY_HARD_USD: '5' }), { soft: 2, hard: 5 });
  assert.deepEqual(spendCaps({ DAILY_SOFT_USD: '0', DAILY_HARD_USD: '' }), { soft: 0, hard: 0 });
});

test('soft asks you to slow down, near-hard says rest after this, hard stops the day', () => {
  const caps = { soft: 2, hard: 5 };
  assert.equal(capState({ spend: { usd: 0.5, caps } }).level, 'ok');
  const soft = capState({ spend: { usd: 2.2, caps } });
  assert.equal(soft.level, 'soft');
  assert.match(soft.message, /Slow down for the rest of the day/);
  const near = capState({ spend: { usd: 4.6, caps } });
  assert.equal(near.level, 'near');
  assert.match(near.message, /Rest for the day after this one/);
  const hard = capState({ spend: { usd: 5, caps } });
  assert.equal(hard.level, 'hard');
  assert.match(hard.message, /Rest for the day/);
  assert.match(hard.message, /tomorrow at 00:00/);
  // 0 disables a limit.
  assert.equal(capState({ spend: { usd: 99, caps: { soft: 0, hard: 0 } } }).level, 'ok');
});

test('a warning is told once a day, not on every run', async () => {
  const values = await repo();
  const now = new Date('2026-12-12T09:00:00Z');
  assert.equal(await warnedToday(values, 'soft', { now }), false);
  await markWarned(values, 'soft', { now });
  assert.equal(await warnedToday(values, 'soft', { now }), true);
  assert.equal(await warnedToday(values, 'near', { now }), false);
  // Tomorrow it is told again.
  assert.equal(await warnedToday(values, 'soft', { now: new Date('2026-12-13T09:00:00Z') }), false);
  const saved = JSON.parse(await readFile(join(values.QUEUE_REPO, '.gatelane', 'spend.json'), 'utf8'));
  assert.equal(saved.softWarnedOn, '2026-12-12');
});

test('the provider figure comes from the key itself, not a price table', async () => {
  const drawn = await providerUsage({ ...cloud }, { fetchImpl: async () => keyJson(12.34) });
  assert.equal(drawn.usage, 12.34);
  assert.equal(drawn.limit, 50);
  const skipped = await providerUsage({ ...local }, { fetchImpl: async () => keyJson(1) });
  assert.equal(skipped.skipped, true);
});

test('the spend line reads like a sentence', () => {
  assert.match(describeSpend({ usd: 1.2, measured: true, caps: { soft: 2, hard: 5 } }), /today \$1\.20 · soft \$2 · hard \$5/);
  assert.match(describeSpend({ usd: 0, measured: false, caps: { soft: 0, hard: 0 } }), /not measured · no daily spend limit/);
});
