import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createBridge } from '../src/bridge.mjs';

// A telegram that records sends and answers from a script.
function fakeTelegram(updates) {
  const sent = [];
  let served = false;
  return {
    sent,
    async send(text) {
      sent.push(text);
      return { ok: true };
    },
    async updates() {
      if (served) return { ok: true, updates: [], offset: 1 };
      served = true;
      return { ok: true, updates, offset: updates.length };
    },
  };
}

const message = (text, chat = 4242) => ({
  update_id: 1,
  message: { message_id: 1, chat: { id: chat, type: 'private' }, text, date: 1 },
});

test('a task start does not block the poll: stop is reachable while it runs', async () => {
  const telegram = fakeTelegram([message('start next'), message('stop')]);
  let finished = null;
  const bridge = createBridge({
    values: { TELEGRAM_CHAT_ID: '4242', AGENT_REPO: '/tmp/none', QUEUE_FILE: 'QUEUE.md' },
    telegram,
    llm: null,
    git: null,
    source: null,
    log: () => {},
  });
  // Stand in for the long pipeline: it finishes only when the test says so.
  bridge.ctx.runGate = async () => ({ ok: true, output: '' });
  const handle = bridge.handle.bind(bridge);
  bridge.handle = async (text) => {
    if (text === 'start next') {
      finished = await new Promise((resolve) => setTimeout(() => resolve('Finished: the task'), 50));
      return finished;
    }
    return handle(text);
  };

  const handled = await bridge.poll({ timeoutSeconds: 0 });
  assert.equal(handled, 2, 'both messages were handled in one poll');
  assert.ok(telegram.sent.some((m) => /On it: start next/.test(m)));
  assert.ok(telegram.sent.some((m) => /On it: stop/.test(m)));
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.ok(telegram.sent.includes('Finished: the task'), 'the task reply still arrives');
});

test('a message from another chat is ignored', async () => {
  const telegram = fakeTelegram([message('status', 9999)]);
  const bridge = createBridge({
    values: { TELEGRAM_CHAT_ID: '4242', AGENT_REPO: '/tmp/none', QUEUE_FILE: 'QUEUE.md' },
    telegram,
    llm: null,
    git: null,
    source: null,
    log: () => {},
  });
  assert.equal(await bridge.poll({ timeoutSeconds: 0 }), 0);
  assert.deepEqual(telegram.sent, []);
});
