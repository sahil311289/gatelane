import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runCli } from '../src/cli.mjs';
import { handleCommand } from '../src/handlers.mjs';
import { runStart } from '../src/runs.mjs';
import { costUsageLine, readCostUsage, recordCostUsage } from '../src/usage.mjs';

const QUEUE = '# Tasks\n\n### Approved for Execution\n\n1. A0 — Do the thing\n\n### In Progress\n\n_Empty._\n\n### Done\n\n### Backlog\n';

async function workspace() {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-cost-'));
  await writeFile(join(dir, 'QUEUE.md'), QUEUE);
  return dir;
}

test('the persistent cost ledger accumulates across runs and survives a corrupt file', async () => {
  const dir = await workspace();
  const values = { QUEUE_REPO: dir, AGENT_REPO: dir };
  assert.equal((await readCostUsage(values)).calls, 0);

  await recordCostUsage(values, { inputTokens: 1000, outputTokens: 200, reasoningTokens: 10, cost: 0.0025, calls: 2 });
  await recordCostUsage(values, { inputTokens: 500, outputTokens: 50, cost: 0.001, tasks: 1, calls: 1 });
  const saved = await readCostUsage(values);
  assert.equal(saved.inputTokens, 1500);
  assert.equal(saved.outputTokens, 250);
  assert.equal(saved.reasoningTokens, 10);
  assert.equal(saved.cost, 0.0035);
  assert.equal(saved.calls, 3);
  assert.equal(saved.tasks, 1);
  assert.ok(saved.updatedAt);
  const raw = JSON.parse(await readFile(join(dir, '.gatelane', 'cost.json'), 'utf8'));
  assert.equal(raw.cost, 0.0035);
  assert.match(costUsageLine(saved), /lifetime usage: 1,500 in \/ 250 out \(10 reasoning\) over 3 model calls · 1 task · \$0\.0035 estimated/);

  await writeFile(join(dir, '.gatelane', 'cost.json'), 'not json');
  assert.equal((await readCostUsage(values)).inputTokens, 0, 'a corrupt ledger reads as empty');
});

test('a task run adds its usage to the persistent cost ledger', async () => {
  const dir = await workspace();
  const ctx = {
    values: {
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
  assert.match(result.reply, /lifetime usage: 1,000 in \/ 200 out over 1 model call · \$0\.0025 estimated/);
  assert.match(out.join('\n'), /lifetime usage:/);
});

test('Telegram usage and status show lifetime cost and the provider total', async () => {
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
  assert.match(usage.reply, /lifetime usage: 1,000 in \/ 200 out/);
  assert.match(usage.reply, /provider total: \$12\.50 on this key/);

  const status = await handleCommand({ text: 'status', ctx });
  assert.match(status.reply, /lifetime usage: 1,000 in \/ 200 out/);

  // Provider unreachable next time: the stored total still shows, marked stale.
  ctx.fetchImpl = async () => ({ ok: false, status: 500, text: async () => 'down' });
  const later = await handleCommand({ text: 'usage', ctx });
  assert.match(later.reply, /provider total: \$12\.50 on this key \(last measured\)/);
});
