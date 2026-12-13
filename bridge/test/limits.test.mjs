import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runStart } from '../src/runs.mjs';
import { stampOf } from '../src/sort.mjs';

const DAY = new Date('2026-12-12T10:00:00Z');
const NEXT = new Date('2026-12-13T09:00:00Z');

// A queue repo with N approved tasks and nothing else.
async function workspace(tasks = 1) {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-limits-'));
  const lines = ['# Tasks', '', '### Approved for Execution', ''];
  for (let i = 0; i < tasks; i += 1) lines.push(`${i + 1}. A${i} — Do the thing number ${i + 1}`, '');
  lines.push('### In Progress', '', '_Empty._', '', '### Done', '', '### Backlog', '');
  await writeFile(join(dir, 'QUEUE.md'), lines.join('\n'));
  return dir;
}

async function seedSpend(dir, entry) {
  await mkdir(join(dir, '.gatelane'), { recursive: true });
  await writeFile(join(dir, '.gatelane', 'spend.json'), `${JSON.stringify(entry)}\n`);
}

function ctxFor(dir, { usd, now = DAY, values = {}, ran = [] } = {}) {
  return {
    values: {
      QUEUE_REPO: dir,
      QUEUE_FILE: 'QUEUE.md',
      AGENT_REPO: dir,
      GATE_COMMAND: 'true',
      BRANCH_PREFIX: 'agent/',
      MODEL_ORDER: 'openrouter',
      OPENROUTER_API_KEY: 'sk-or-test',
      DAILY_SOFT_USD: '2',
      DAILY_HARD_USD: '5',
      ...values,
    },
    state: {},
    now,
    log() {},
    // The provider's own figure for the key, in dollars.
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ data: { usage: usd, limit: 50 } }) }),
    syncRepos: async () => ({ repos: [] }),
    git: null,
    runCline: async ({ args }) => {
      ran.push(args);
      return { ok: true, output: 'did the work', exitCode: 0 };
    },
    runGate: async () => ({ ok: true, output: 'ok' }),
  };
}

test('the hard limit stops the day and leaves the queue untouched', async () => {
  const dir = await workspace(1);
  await seedSpend(dir, { date: stampOf(DAY), baselineUsd: 0 });
  const ran = [];
  const reply = await runStart({ ctx: ctxFor(dir, { usd: 6, ran }), target: 'next' });
  assert.match(reply, /Rest for the day/);
  assert.match(reply, /tomorrow at 00:00/);
  assert.match(reply, /queue is as it was/);
  assert.equal(ran.length, 0, 'no agent run');

  const queue = await readFile(join(dir, 'QUEUE.md'), 'utf8');
  assert.match(queue, /### Approved for Execution\n\n1\. A0 — Do the thing number 1/, 'the task is still approved');
  assert.match(queue, /### In Progress\n\n_Empty\._/, 'nothing was moved to in progress');
});

test('the soft limit lets the task run, says so once, and stops saying it', async () => {
  const dir = await workspace(2);
  await seedSpend(dir, { date: stampOf(DAY), baselineUsd: 0 });
  const ran = [];
  const first = await runStart({ ctx: ctxFor(dir, { usd: 2.5, ran }), target: 'next' });
  assert.match(first, /Slow down for the rest of the day/);
  assert.match(first, /today \$2\.50 · soft \$2 · hard \$5/, 'the spend is in the reply');
  assert.equal(ran.length, 1, 'the task still ran');

  const saved = JSON.parse(await readFile(join(dir, '.gatelane', 'spend.json'), 'utf8'));
  assert.equal(saved.softWarnedOn, stampOf(DAY), 'the warning is remembered for the day');

  const second = await runStart({ ctx: ctxFor(dir, { usd: 2.5, ran }), target: 'next' });
  assert.doesNotMatch(second, /Slow down for the rest of the day/, 'told once, not every run');
  assert.match(second, /today \$2\.50/);
});

test('before the hard limit the reply says to rest after this task', async () => {
  const dir = await workspace(1);
  await seedSpend(dir, { date: stampOf(DAY), baselineUsd: 0 });
  const reply = await runStart({ ctx: ctxFor(dir, { usd: 4.7 }), target: 'next' });
  assert.match(reply, /Rest for the day after this one/);
});

test('the next day picks the work up again', async () => {
  const dir = await workspace(1);
  // Yesterday's spend is irrelevant once the day turns over: the baseline is
  // taken from the key again, so today starts at zero.
  await seedSpend(dir, { date: '2026-12-11', baselineUsd: 0, usd: 6 });
  const ran = [];
  const reply = await runStart({ ctx: ctxFor(dir, { usd: 12, now: NEXT, ran }), target: 'next' });
  assert.doesNotMatch(reply, /Rest for the day/);
  assert.match(reply, /today \$0\.00/);
  assert.equal(ran.length, 1, 'the task ran on the new day');
  const queue = await readFile(join(dir, 'QUEUE.md'), 'utf8');
  assert.match(queue, /### In Progress\n\n1\. A0/, 'and it is in progress now');
});

test('a local model has no spend and no limit to hit', async () => {
  const dir = await workspace(1);
  let asked = 0;
  const ctx = ctxFor(dir, { usd: 0, values: { MODEL_ORDER: 'local', LOCAL_LLM_BASE_URL: 'http://127.0.0.1:10100/inference' } });
  ctx.fetchImpl = async () => {
    asked += 1;
    return { ok: true, status: 200, text: async () => JSON.stringify({ data: { usage: 99 } }) };
  };
  const reply = await runStart({ ctx, target: 'next' });
  assert.equal(asked, 0, 'a local model is never billed');
  assert.doesNotMatch(reply, /Rest for the day|Slow down/);
});
