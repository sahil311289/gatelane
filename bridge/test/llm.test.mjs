import assert from 'node:assert/strict';
import { test } from 'node:test';

import { completionText, createLlm } from '../src/llm.mjs';

test('an empty content field still yields a JSON decision from the reasoning field', () => {
  const text = completionText({
    content: '',
    reasoning: 'Looking at the queue.\n{"reply":"Closing it.","actions":[{"op":"done","section":"inProgress","numbers":[1]}]}',
  });
  assert.match(text, /"section":"inProgress"/);
});

test('a content array is the reply, and reasoning without JSON is ignored', () => {
  assert.equal(completionText({ content: [{ type: 'text', text: '{"reply":"hi","actions":[]}' }] }), '{"reply":"hi","actions":[]}');
  assert.equal(completionText({ content: null, reasoning: 'just thinking, no decision' }), '');
});

test('the chat call reads the decision when the provider leaves content empty', async () => {
  const llm = createLlm({
    mode: 'openrouter',
    apiKey: 'test-key',
    codingModel: 'test-model',
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify({
          choices: [{ message: { content: '', reasoning_content: '{"reply":"done","actions":[]}' } }],
        });
      },
    }),
  });
  const answer = await llm.chat({ messages: [{ role: 'user', content: 'mark it done' }] });
  assert.equal(answer.ok, true);
  assert.match(answer.text, /"reply":"done"/);
});
