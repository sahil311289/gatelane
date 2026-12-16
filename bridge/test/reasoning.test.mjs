import assert from 'node:assert/strict';
import { test } from 'node:test';

import { normalizeReasoning, reasoningEffort, reasoningEnabled } from '../src/reasoning.mjs';

test('reasoning effort defaults to high and accepts the Cline levels', () => {
  assert.equal(reasoningEffort({}), 'high');
  assert.equal(reasoningEffort({ REASONING_EFFORT: 'low' }), 'low');
  assert.equal(reasoningEffort({ REASONING_EFFORT: 'xhigh' }), 'xhigh');
  assert.equal(reasoningEffort({ REASONING_EFFORT: 'max' }), 'xhigh', 'max maps to the Cline spelling');
  assert.equal(reasoningEffort({ REASONING_EFFORT: 'nonsense' }), 'high');
  assert.equal(reasoningEnabled({ REASONING_EFFORT: 'none' }), false);
  assert.equal(normalizeReasoning('none'), 'none');
});

test('CLI task and chat usage is added to state totals', async () => {
  const { recordCliSessionUsage, recordTaskUsage } = await import('../src/runs.mjs');
  const state = {};
  recordTaskUsage(
    state,
    { ok: true, inputTokens: 1000, outputTokens: 200, reasoningTokens: 50, peakInputTokens: 900, cost: 0.01 },
    new Date(2026, 11, 16, 12),
  );
  recordTaskUsage(
    state,
    { ok: true, inputTokens: 500, outputTokens: 100, reasoningTokens: 0, peakInputTokens: 400, cost: 0.005 },
    new Date(2026, 11, 16, 13),
  );
  assert.equal(state.taskUsage.tasks, 2);
  assert.equal(state.taskUsage.inputTokens, 1500);
  assert.equal(state.taskUsage.outputTokens, 300);
  assert.equal(state.taskUsage.reasoningTokens, 50);
  assert.equal(state.taskUsage.peakInputTokens, 900);
  assert.equal(state.taskUsage.cost, 0.015);

  recordCliSessionUsage(state, '111', {
    ok: true,
    inputTokens: 2000,
    outputTokens: 300,
    reasoningTokens: 40,
    peakInputTokens: 1500,
    calls: 2,
  });
  assert.equal(state.sessionUsage['111'].totalInputTokens, 2000);
  assert.equal(state.sessionUsage['111'].maxInputTokens, 1500);
  assert.equal(state.sessionUsage['111'].totalOutputTokens, 300);
  assert.equal(state.sessionUsage['111'].reasoningTokens, 40);
  assert.equal(state.sessionUsage['111'].calls, 2);
});

test('clamp and cap helpers read the env values with safe defaults', async () => {
  const { chatMaxOutputTokens, clineCompaction, sessionMaxInputTokens } = await import('../src/runs.mjs');
  assert.equal(sessionMaxInputTokens({}), 100_000);
  assert.equal(sessionMaxInputTokens({ SESSION_MAX_INPUT_TOKENS: '0' }), 0);
  assert.equal(sessionMaxInputTokens({ SESSION_MAX_INPUT_TOKENS: 'abc' }), 100_000);
  assert.equal(chatMaxOutputTokens({}), 16_000);
  assert.equal(chatMaxOutputTokens({ CHAT_MAX_OUTPUT_TOKENS: '0' }), 0);
  assert.equal(clineCompaction({}), 'basic');
  assert.equal(clineCompaction({ CLINE_COMPACTION: 'off' }), 'off');
  assert.equal(clineCompaction({ CLINE_COMPACTION: 'nonsense' }), 'basic');
});
