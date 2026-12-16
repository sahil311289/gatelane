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
