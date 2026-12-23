import assert from 'node:assert/strict';
import test from 'node:test';

import { runOneOff } from '../src/runs.mjs';

function liveCtx(telegram, listenerFor) {
  const listeners = new Set();
  return {
    chatId: '111',
    values: { TELEGRAM_CHAT_ID: '111', AGENT_CLI: 'cline', KEEP_GOING_NUDGES: '0' },
    state: { sessions: { 111: 'live' } },
    telegram,
    log() {},
    sleep: async () => {},
    readHubLock: async () => ({ url: 'ws://127.0.0.1/hub', authToken: 'tok' }),
    connectHub: async () => ({
      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      listen() {},
      isOpen() {
        return true;
      },
      close() {},
      async command(name) {
        if (name === 'session.get') return { ok: true, payload: { session: { sessionId: 'live' } } };
        if (name === 'session.send_input') return listenerFor(listeners);
        return { ok: true, payload: {} };
      },
    }),
  };
}

test('a reasoning delta shows in the live thinking placeholder', async () => {
  const sent = [];
  const edits = [];
  const telegram = {
    async send(text) {
      sent.push(text);
      return { ok: true, result: { message_id: 7 } };
    },
    async edit(id, text) {
      edits.push({ id, text });
      return { ok: true };
    },
    async typing() {
      return { ok: true };
    },
    async react() {
      return { ok: true };
    },
  };
  const ctx = liveCtx(telegram, async (listeners) => {
    for (const listener of listeners) {
      listener({
        sessionId: 'live',
        event: 'reasoning.delta',
        payload: { text: 'checking the failing tests carefully' },
      });
    }
    await new Promise((resolve) => setTimeout(resolve, 30));
    return { ok: true, payload: { result: { text: 'done' } } };
  });
  const reply = await (await runOneOff({ ctx, text: 'fix the tests' })).follow();
  assert.equal(reply, '');
  assert.match(sent[0], /Thinking: checking the failing tests carefully/);
  assert.match(sent[0], /· 0s/);
  assert.match(edits.at(-1).text, /^done\n\ntoday usage: 0 in \/ 0 out · \$0\.0000$/);
});

test('a tool event shows step count in the live status bubble', async () => {
  const sent = [];
  const edits = [];
  const telegram = {
    async send(text) {
      sent.push(text);
      return { ok: true, result: { message_id: 8 } };
    },
    async edit(id, text) {
      edits.push({ id, text });
      return { ok: true };
    },
    async typing() {
      return { ok: true };
    },
    async react() {
      return { ok: true };
    },
  };
  const ctx = liveCtx(telegram, async (listeners) => {
    for (const listener of listeners) {
      listener({ sessionId: 'live', event: 'tool.started', payload: { toolName: 'run_command' } });
    }
    await new Promise((resolve) => setTimeout(resolve, 380));
    return { ok: true, payload: { result: { text: 'all done' } } };
  });
  const reply = await (await runOneOff({ ctx, text: 'run the gate' })).follow();
  assert.equal(reply, '');
  assert.match(sent[0], /Step 1: run command/);
  assert.match(edits.at(-1).text, /^all done\n\ntoday usage: 0 in \/ 0 out · \$0\.0000$/);
});
