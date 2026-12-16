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

test('small model calls turn reasoning off, so the budget goes to the answer', async () => {
  const seen = [];
  const llm = createLlm({
    mode: 'openrouter',
    apiKey: 'test-key',
    codingModel: 'deepseek/deepseek-v4.1-flash-1214',
    fetchImpl: async (url, init) => {
      seen.push(JSON.parse(init.body));
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({ choices: [{ message: { content: '1, 2' } }] });
        },
      };
    },
  });
  await llm.chat({ forSort: true, messages: [{ role: 'user', content: 'order' }], maxTokens: 80 });
  assert.equal(seen[0].model, 'deepseek/deepseek-v4.1-flash-1214');
  assert.deepEqual(seen[0].reasoning, { effort: 'none' });
});

// Magnitude serves the OpenAI API under /inference, and Gatelane only appends
// /v1 and /chat/completions to whatever base the wizard saved.
test('a local call goes to the base URL it was given', async () => {
  const seen = [];
  const llm = createLlm({
    mode: 'local',
    localBaseUrl: 'http://127.0.0.1:10100/inference',
    localModel: 'qwen3-coder-30b',
    fetchImpl: async (url, init) => {
      seen.push({ url: String(url), body: JSON.parse(init.body) });
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({ choices: [{ message: { content: 'sorted' } }] });
        },
      };
    },
  });
  const answer = await llm.chat({ messages: [{ role: 'user', content: 'order the queue' }], maxTokens: 32 });
  assert.equal(answer.ok, true);
  assert.equal(answer.text, 'sorted');
  assert.equal(seen[0].url, 'http://127.0.0.1:10100/inference/v1/chat/completions');
  assert.equal(seen[0].body.model, 'qwen3-coder-30b');
  assert.equal(seen[0].body.max_tokens, 32);
});

// A provider that is rate limited is skipped for a while, and the next one in
// MODEL_ORDER answers instead of the task dying on the first error.
test('a rate-limited provider falls through, and is skipped while it cools down', async () => {
  const seen = [];
  const notes = [];
  let openrouterCalls = 0;
  const fetchImpl = async (url) => {
    const target = String(url);
    seen.push(target);
    if (target.includes('openrouter.ai')) {
      openrouterCalls += 1;
      return { ok: false, status: 429, text: async () => JSON.stringify({ error: { message: 'rate limited' } }) };
    }
    return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: 'from the local model' } }] }) };
  };
  const health = { providers: {} };
  const router = {
    async noteSuccess(provider) { notes.push(['ok', provider]); },
    async noteFailure(provider, error) {
      notes.push(['fail', provider, error]);
      health.providers[provider] = { until: Date.now() + 60_000, failures: 1, why: 'provider busy (429)' };
      return { waitMs: 60_000, failures: 1 };
    },
  };
  const llm = createLlm({
    mode: 'openrouter,local',
    apiKey: 'sk-or-test',
    codingModel: 'a/model',
    localBaseUrl: 'http://127.0.0.1:10100/inference',
    localModel: 'local-model',
    fetchImpl,
    health,
    router,
  });
  const first = await llm.chat({ messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(first.ok, true);
  assert.equal(first.text, 'from the local model', 'the second provider answered');
  assert.deepEqual(notes[0].slice(0, 2), ['fail', 'openrouter']);
  assert.deepEqual(notes[1], ['ok', 'local']);
  assert.equal(openrouterCalls, 1);

  // Second call: the cooling provider is not even asked.
  const second = await llm.chat({ messages: [{ role: 'user', content: 'again' }] });
  assert.equal(second.ok, true);
  assert.equal(openrouterCalls, 1, 'no second call to a provider in cooldown');
  assert.ok(seen.some((url) => url.includes('/inference/v1/chat/completions')));
});

test('when every provider is down the error names each one', async () => {
  const llm = createLlm({
    mode: 'openrouter,local',
    apiKey: 'sk-or-test',
    codingModel: 'a/model',
    localBaseUrl: 'http://127.0.0.1:10100/inference',
    fetchImpl: async () => ({ ok: false, status: 503, text: async () => JSON.stringify({ error: 'down' }) }),
  });
  const answer = await llm.chat({ messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(answer.ok, false);
  assert.match(answer.error, /openrouter: .*503/);
  assert.match(answer.error, /local: .*503/);
});
