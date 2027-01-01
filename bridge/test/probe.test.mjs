import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  checkLocalModel,
  checkOpenRouter,
  getMe,
  listOpenRouterModels,
  normalizeBaseUrl,
  telegramBotUrl,
  waitForChatId,
} from '../src/probe.mjs';

const json = (body, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  text: async () => JSON.stringify(body),
});

test('the bot url is built once, in one place', () => {
  assert.equal(telegramBotUrl('123:abc', 'getMe'), 'https://api.telegram.org/bot123:abc/getMe');
});

test('a token never comes back whole in an error', async () => {
  const token = '123456789:AAHsecretvalue-wxyz';
  const thrown = await getMe(token, {
    fetchImpl: async (url) => {
      throw new Error(`Failed to parse URL from ${url}`);
    },
  });
  assert.equal(thrown.ok, false);
  assert.ok(!thrown.error.includes(token), 'the token is not echoed');
  assert.match(thrown.error, /1234…wxyz/);

  const rejected = await getMe(token, {
    fetchImpl: async () => ({
      ok: false,
      status: 404,
      text: async () => JSON.stringify({ ok: false, description: `Not Found ${token}` }),
    }),
  });
  assert.equal(rejected.ok, false);
  assert.ok(!rejected.error.includes(token));
  assert.match(rejected.error, /1234…wxyz/);
});

test('getMe reports the bot, and a rejection is not silent', async () => {
  const ok = await getMe('123:abc', {
    fetchImpl: async () => json({ ok: true, result: { username: 'gatelane_bot', first_name: 'Gatelane' } }),
  });
  assert.deepEqual(ok, { ok: true, username: 'gatelane_bot', name: 'Gatelane' });

  const bad = await getMe('123:abc', {
    fetchImpl: async () => json({ ok: false, description: 'Unauthorized' }, 401),
  });
  assert.equal(bad.ok, false);
  assert.equal(bad.error, 'Unauthorized');

  assert.equal((await getMe('')).ok, false);
});

test('waitForChatId reads the first chat it sees and advances the offset', async () => {
  let calls = 0;
  const seen = await waitForChatId('123:abc', {
    pollMs: 0,
    sleep: async () => {},
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) return json({ ok: true, result: [] });
      return json({
        ok: true,
        result: [{ update_id: 7, message: { chat: { id: 8614315, first_name: 'Sam', type: 'private' } } }],
      });
    },
  });
  assert.equal(seen.ok, true);
  assert.equal(seen.chatId, '8614315');
  assert.equal(seen.chatType, 'private');
});

test('waitForChatId gives up and says so', async () => {
  const result = await waitForChatId('123:abc', {
    timeoutMs: 0,
    pollMs: 0,
    sleep: async () => {},
    fetchImpl: async () => json({ ok: true, result: [] }),
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /no message/);
});

test('an OpenRouter key is checked against the key endpoint', async () => {
  const ok = await checkOpenRouter('sk-or-abc', {
    fetchImpl: async () => json({ data: { label: 'my key', is_free_tier: false, usage: 1.5 } }),
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.label, 'my key');

  const bad = await checkOpenRouter('nope', {
    fetchImpl: async () => json({ error: { message: 'No auth credentials found' } }, 401),
  });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /No auth/);
});

test('the model list is read without a key', async () => {
  const live = await listOpenRouterModels({
    fetchImpl: async () => json({ data: [{ id: 'a/b' }, { id: '' }] }),
  });
  assert.deepEqual(live.models, ['a/b']);
});

test('a local server url gets one /v1, never two', () => {
  assert.equal(normalizeBaseUrl('http://localhost:11434'), 'http://localhost:11434/v1');
  assert.equal(normalizeBaseUrl('http://localhost:11434/'), 'http://localhost:11434/v1');
  assert.equal(normalizeBaseUrl('http://localhost:11434/v1'), 'http://localhost:11434/v1');
  // Magnitude keeps its OpenAI API under /inference, so that path has to survive.
  assert.equal(normalizeBaseUrl('http://127.0.0.1:10100/inference'), 'http://127.0.0.1:10100/inference/v1');
  assert.equal(normalizeBaseUrl('http://127.0.0.1:10100/inference/v1'), 'http://127.0.0.1:10100/inference/v1');
  assert.equal(normalizeBaseUrl(''), '');
});

test('a Magnitude base is probed at its own /inference path', async () => {
  const seen = [];
  const check = await checkLocalModel('http://127.0.0.1:10100/inference', '', {
    fetchImpl: async (url) => {
      seen.push(String(url));
      return json({ data: [{ id: 'qwen3-coder-30b' }] });
    },
  });
  assert.deepEqual(seen, ['http://127.0.0.1:10100/inference/v1/models']);
  assert.deepEqual(check.models, ['qwen3-coder-30b']);
  assert.equal(check.ok, true);
});

test('a local model is checked for reachability and for the named model', async () => {
  const reachable = await checkLocalModel('http://localhost:11434', 'qwen2.5-coder:7b', {
    fetchImpl: async () => json({ data: [{ id: 'qwen2.5-coder:7b' }] }),
  });
  assert.equal(reachable.ok, true);

  const wrongName = await checkLocalModel('http://localhost:11434', 'llama3', {
    fetchImpl: async () => json({ data: [{ id: 'qwen2.5-coder:7b' }] }),
  });
  assert.equal(wrongName.ok, false);
  assert.match(wrongName.error, /none named llama3/);

  const down = await checkLocalModel('http://localhost:11434', '', {
    fetchImpl: async () => {
      throw new Error('ECONNREFUSED');
    },
  });
  assert.equal(down.ok, false);
  assert.match(down.error, /ECONNREFUSED/);
});

test('a 429 waits for retry_after and tries once more', async () => {
  const { createTelegram } = await import('../src/telegram.mjs');
  const slept = [];
  let attempts = 0;
  const telegram = createTelegram({
    token: '123:abc',
    chatId: '42',
    sleep: async (ms) => {
      slept.push(ms);
    },
    fetchImpl: async () => {
      attempts += 1;
      if (attempts === 1) {
        return {
          ok: false,
          status: 429,
          text: async () => JSON.stringify({ ok: false, description: 'Too Many Requests', parameters: { retry_after: 2 } }),
        };
      }
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, result: { message_id: 1 } }) };
    },
  });

  const sent = await telegram.send('hello');
  assert.equal(sent.ok, true, 'the retry delivered it');
  assert.deepEqual(slept, [2000], 'it waited exactly retry_after');
  assert.equal(attempts, 2);
});

test('a long Telegram flood wait stops calls until it passes', async () => {
  const { createTelegram } = await import('../src/telegram.mjs');
  let attempts = 0;
  const telegram = createTelegram({
    token: '123:abc',
    chatId: '42',
    sleep: async () => {},
    fetchImpl: async () => {
      attempts += 1;
      return {
        ok: false,
        status: 429,
        text: async () => JSON.stringify({ ok: false, description: 'Too Many Requests', parameters: { retry_after: 3600 } }),
      };
    },
  });
  const first = await telegram.send('one');
  assert.equal(first.ok, false);
  assert.equal(first.retryAfter, 3600);
  assert.ok(telegram.floodRemaining() > 0);
  const second = await telegram.send('two');
  assert.equal(second.ok, false);
  assert.match(second.error, /Too Many Requests/);
  assert.equal(attempts, 1, 'no further API call while the flood wait runs');
});

test('a 429 past the retry only reports the error', async () => {
  const { createTelegram } = await import('../src/telegram.mjs');
  let attempts = 0;
  const telegram = createTelegram({
    token: '123:abc',
    chatId: '42',
    sleep: async () => {},
    fetchImpl: async () => {
      attempts += 1;
      return {
        ok: false,
        status: 429,
        text: async () => JSON.stringify({ ok: false, description: 'Too Many Requests', parameters: { retry_after: 1 } }),
      };
    },
  });
  const sent = await telegram.send('hello');
  assert.equal(sent.ok, false);
  assert.match(sent.error, /Too Many Requests/);
  assert.equal(attempts, 2, 'exactly one retry, never a loop');
});
