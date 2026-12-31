import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createBridge } from '../src/bridge.mjs';
import { runCli } from '../src/cli.mjs';
import { handleCommand } from '../src/handlers.mjs';
import { runStart } from '../src/runs.mjs';
import { stampOf } from '../src/sort.mjs';
import { costUsageLine, readCostUsage, recordCostUsage, usageFooter, withUsageFooter } from '../src/usage.mjs';

const QUEUE = '# Tasks\n\n### Approved for Execution\n\n1. A0 — Do the thing\n\n### In Progress\n\n_Empty._\n\n### Done\n\n### Backlog\n';

async function workspace() {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-cost-'));
  await writeFile(join(dir, 'QUEUE.md'), QUEUE);
  return dir;
}

test('the daily cost ledger accumulates across runs, survives a corrupt file and resets at midnight', async () => {
  const dir = await workspace();
  const values = { QUEUE_REPO: dir, AGENT_REPO: dir };
  const DAY = new Date('2026-12-12T10:00:00Z');
  const NEXT = new Date('2026-12-13T09:00:00Z');
  assert.equal((await readCostUsage(values, { now: DAY })).calls, 0);

  await recordCostUsage(values, { inputTokens: 1000, outputTokens: 200, reasoningTokens: 10, cost: 0.0025, calls: 2 }, { now: DAY });
  await recordCostUsage(values, { inputTokens: 500, outputTokens: 50, cost: 0.001, tasks: 1, calls: 1 }, { now: DAY });
  const saved = await readCostUsage(values, { now: DAY });
  assert.equal(saved.inputTokens, 1500);
  assert.equal(saved.outputTokens, 250);
  assert.equal(saved.reasoningTokens, 10);
  assert.equal(saved.cost, 0.0035);
  assert.equal(saved.calls, 3);
  assert.equal(saved.tasks, 1);
  assert.ok(saved.updatedAt);
  const raw = JSON.parse(await readFile(join(dir, '.gatelane', 'cost.json'), 'utf8'));
  assert.equal(raw.cost, 0.0035);
  assert.match(costUsageLine(saved), /today usage: 1,500 in \/ 250 out \(10 reasoning\) over 3 model calls · 1 task · \$0\.0035 estimated/);

  assert.equal((await readCostUsage(values, { now: NEXT })).inputTokens, 0, 'a new day starts at zero');
  await recordCostUsage(
    values,
    { inputTokens: 400, outputTokens: 40, cost: 0.001, calls: 1 },
    { now: NEXT },
  );
  const fresh = await readCostUsage(values, { now: NEXT });
  assert.equal(fresh.inputTokens, 400, 'the new day does not carry yesterday\'s tokens');
  assert.equal(fresh.cost, 0.001);
  assert.equal(fresh.date, stampOf(NEXT));

  await writeFile(join(dir, '.gatelane', 'cost.json'), 'not json');
  assert.equal((await readCostUsage(values, { now: NEXT })).inputTokens, 0, 'a corrupt ledger reads as empty');
});

test('a task run adds its usage to the persistent cost ledger', async () => {
  const dir = await workspace();
  const ctx = {
    values: {
      AGENT_CLI: 'cline',
      QUEUE_REPO: dir,
      QUEUE_FILE: 'QUEUE.md',
      AGENT_REPO: dir,
      GATE_COMMAND: 'true',
      BRANCH_PREFIX: 'agent/',
      MODEL_ORDER: 'local',
    },
    state: {},
    log() {},
    syncRepos: async () => ({ repos: [] }),
    git: null,
    runCline: async () => ({
      ok: true,
      exitCode: 0,
      output: JSON.stringify({
        type: 'agent_event',
        event: { type: 'usage', totalInputTokens: 1000, totalOutputTokens: 200, totalCost: 0.0025 },
      }),
    }),
    runGate: async () => ({ ok: true, output: 'ok' }),
  };
  await runStart({ ctx, target: 'next' });
  const cost = await readCostUsage({ QUEUE_REPO: dir });
  assert.equal(cost.inputTokens, 1000);
  assert.equal(cost.outputTokens, 200);
  assert.equal(cost.cost, 0.0025);
  assert.equal(cost.tasks, 1);
  assert.equal(cost.calls, 1);
});

test('the terminal usage command prints the persistent cost without running the agent', async () => {
  const dir = await workspace();
  await recordCostUsage({ QUEUE_REPO: dir }, { inputTokens: 1000, outputTokens: 200, cost: 0.0025, calls: 1 });
  const out = [];
  const result = await runCli({
    argv: ['usage'],
    values: { AGENT_REPO: dir, QUEUE_REPO: dir, QUEUE_FILE: 'QUEUE.md', GATE_COMMAND: 'true' },
    stdout: (line) => out.push(line),
    stderr: () => {},
    deps: {
      runCline: async () => {
        throw new Error('the usage command must not run the agent');
      },
    },
  });
  assert.equal(result.code, 0);
  assert.match(result.reply, /today usage: 1,000 in \/ 200 out over 1 model call · \$0\.0025 estimated/);
  assert.match(out.join('\n'), /today usage:/);
});

test('Telegram usage and status show today\'s usage cost', async () => {
  const dir = await workspace();
  await recordCostUsage({ QUEUE_REPO: dir }, { inputTokens: 1000, outputTokens: 200, cost: 0.0025, calls: 1 });
  const ctx = {
    values: {
      AGENT_REPO: dir,
      QUEUE_REPO: dir,
      QUEUE_FILE: 'QUEUE.md',
      GATE_COMMAND: 'true',
      MODEL_ORDER: 'openrouter',
      OPENROUTER_API_KEY: 'sk-or-test',
    },
    state: {},
    chatId: '42',
    log() {},
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ data: { usage: 12.5, limit: 50 } }),
    }),
  };
  const usage = await handleCommand({ text: 'usage', ctx });
  assert.match(usage.reply, /today usage: 1,000 in \/ 200 out/);
  assert.match(usage.reply, /today \$0\.00/);

  const status = await handleCommand({ text: 'status', ctx });
  assert.match(status.reply, /today usage: 1,000 in \/ 200 out/);
});

test('every terminal reply carries the daily tokens and cost footer', async () => {
  const dir = await workspace();
  await recordCostUsage({ QUEUE_REPO: dir }, { inputTokens: 1000, outputTokens: 200, reasoningTokens: 30, cost: 0.0025, calls: 1 });
  const out = [];
  const result = await runCli({
    argv: ['rules'],
    values: { AGENT_REPO: dir, QUEUE_REPO: dir, QUEUE_FILE: 'QUEUE.md', GATE_COMMAND: 'true' },
    stdout: (line) => out.push(line),
    stderr: () => {},
  });
  assert.equal(result.code, 0);
  assert.match(result.reply, /today usage: 1,000 in \/ 200 out \(30 reasoning\) · \$0\.0025$/);
  assert.match(out.join('\n'), /today usage: 1,000 in \/ 200 out \(30 reasoning\) · \$0\.0025$/);

  const cost = await readCostUsage({ QUEUE_REPO: dir });
  assert.equal(usageFooter(cost), 'today usage: 1,000 in / 200 out (30 reasoning) · $0.0025');
  assert.equal(await withUsageFooter({ QUEUE_REPO: dir }, `${costUsageLine(cost)}`), costUsageLine(cost), 'a reply that already has the detailed line is not given a second one');
});

test('every Telegram reply carries the daily tokens and cost footer', async () => {
  const dir = await workspace();
  const saved = await recordCostUsage({ QUEUE_REPO: dir }, { inputTokens: 900, outputTokens: 100, cost: 0.0012, calls: 1 });
  assert.equal(saved.ok, true);
  const sent = [];
  const bridge = createBridge({
    values: { TELEGRAM_CHAT_ID: '4242', AGENT_REPO: dir, QUEUE_REPO: dir, QUEUE_FILE: 'QUEUE.md' },
    telegram: {
      async send(text) {
        sent.push(text);
        return { ok: true, result: { message_id: 1 } };
      },
    },
    llm: null,
    git: null,
    source: null,
    log: () => {},
  });
  await bridge.dispatchUpdate({
    update_id: 1,
    message: { message_id: 1, chat: { id: 4242, type: 'private' }, text: 'rules', date: 1 },
  });
  assert.equal(sent.length, 1);
  assert.match(sent[0], /today usage: 900 in \/ 100 out · \$0\.0012$/);
  assert.equal((sent[0].match(/today usage:/g) ?? []).length, 1);
});

test('the usage footer names the model that answered', async () => {
  const dir = await workspace();
  await recordCostUsage({ QUEUE_REPO: dir }, { inputTokens: 1000, outputTokens: 200, cost: 0.0025, calls: 1 });
  const cost = await readCostUsage({ QUEUE_REPO: dir });
  assert.equal(
    usageFooter(cost, { model: 'deepseek/deepseek-v4.1-flash-1214' }),
    'today usage: 1,000 in / 200 out · $0.0025 · deepseek/deepseek-v4.1-flash-1214',
  );
  const named = await withUsageFooter(
    { QUEUE_REPO: dir, OPENROUTER_CODING_MODEL: 'deepseek/deepseek-v4.1-flash-1214' },
    'done',
  );
  assert.match(named, /today usage: 1,000 in \/ 200 out · \$0\.0025 · deepseek\/deepseek-v4\.1-flash-1214$/);
  const bare = await withUsageFooter({ QUEUE_REPO: dir }, 'done');
  assert.match(bare, /today usage: 1,000 in \/ 200 out · \$0\.0025$/);
});

test('a Telegram reply footer carries the live model from the bridge', async () => {
  const dir = await workspace();
  await recordCostUsage({ QUEUE_REPO: dir }, { inputTokens: 900, outputTokens: 100, cost: 0.0012, calls: 1 });
  const sent = [];
  const bridge = createBridge({
    values: {
      TELEGRAM_CHAT_ID: '4242',
      AGENT_REPO: dir,
      QUEUE_REPO: dir,
      QUEUE_FILE: 'QUEUE.md',
      OPENROUTER_CODING_MODEL: 'from-env/model',
    },
    telegram: {
      async send(text) {
        sent.push(text);
        return { ok: true, result: { message_id: 1 } };
      },
    },
    llm: { codingModel: 'deepseek/deepseek-v4.1-flash-1214' },
    git: null,
    source: null,
    log: () => {},
  });
  await bridge.dispatchUpdate({
    update_id: 1,
    message: { message_id: 1, chat: { id: 4242, type: 'private' }, text: 'rules', date: 1 },
  });
  assert.equal(sent.length, 1);
  assert.match(sent[0], /today usage: 900 in \/ 100 out · \$0\.0012 · deepseek\/deepseek-v4\.1-flash-1214$/);
});
