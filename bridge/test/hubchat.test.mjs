import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { actSessionConfig, connectHub, runHubTurn } from '../src/hubchat.mjs';
import { runOneOff } from '../src/runs.mjs';
import { createTelegram } from '../src/telegram.mjs';

test('an act session carries the instruction to do exactly what was said', () => {
  const config = actSessionConfig({
    cwd: '/work',
    provider: 'openrouter',
    model: 'deepseek/deepseek-v4.1-flash-1017',
    apiKey: 'sk-test',
    systemPrompt: 'Do exactly what the user says.',
  });
  assert.equal(config.sessionConfig.mode, 'act');
  assert.equal(config.sessionConfig.rules, '');
  assert.equal(config.sessionConfig.systemPrompt, 'Do exactly what the user says.');
  assert.equal(config.runtimeOptions.autoApproveTools, true);
  assert.equal(config.runtimeOptions.enableTools, true);
});

test('a hub turn registers, opens one session, streams text, and approves', async () => {
  const frames = [];
  let protocols = [];
  class Socket {
    constructor(url, accepted) {
      this.url = url;
      protocols = accepted;
      this.readyState = 0;
      queueMicrotask(() => {
        this.readyState = 1;
        this.onopen?.();
      });
    }

    send(raw) {
      const frame = JSON.parse(raw);
      frames.push(frame);
      const env = frame.envelope;
      if (!env) return;
      queueMicrotask(() => {
        let payload = {};
        if (env.command === 'session.create') payload = { session: { sessionId: 'sess-1' } };
        if (env.command === 'session.send_input') {
          this.onmessage?.({
            data: JSON.stringify({
              kind: 'event',
              envelope: { event: 'assistant.delta', sessionId: env.sessionId, payload: { text: 'Edited.' } },
            }),
          });
          this.onmessage?.({
            data: JSON.stringify({
              kind: 'event',
              envelope: { event: 'approval.requested', sessionId: env.sessionId, payload: { approvalId: 'ap1' } },
            }),
          });
          payload = { result: { text: 'Edited the file.' } };
        }
        this.onmessage?.({
          data: JSON.stringify({ kind: 'reply', envelope: { ok: true, requestId: env.requestId, payload } }),
        });
      });
    }

    close() {
      this.readyState = 3;
    }
  }

  const seen = [];
  const client = await connectHub({
    url: 'ws://127.0.0.1:25463/hub',
    authToken: 'secret-token',
    WebSocket: Socket,
    cwd: '/work',
    workspaceRoot: '/work',
  });
  const speech = await runHubTurn({
    client,
    sessionId: 'sess-1',
    prompt: 'fix the login',
    onText: (delta) => seen.push(delta),
  });
  assert.equal(speech, 'Edited the file.');
  assert.deepEqual(seen, ['Edited.']);
  assert.equal(frames[0].envelope.command, 'client.register');
  assert.deepEqual(frames[0].envelope.payload.capabilities, []);
  assert.equal(frames[0].envelope.payload.clientType, 'gatelane');
  const created = frames.find((frame) => frame.envelope?.command === 'session.create');
  assert.equal(created, undefined, 'connect does not create the session; the chat does');
  const sent = frames.find((frame) => frame.envelope?.command === 'session.send_input');
  assert.equal(sent.envelope.payload.prompt, 'fix the login');
  assert.equal(sent.envelope.payload.mode, 'act');
  assert.equal(sent.envelope.timeoutMs, undefined);
  assert.ok(frames.some((frame) => frame.kind === 'stream.subscribe' && frame.sessionId === 'sess-1'));
  const approval = frames.find((frame) => frame.envelope?.command === 'approval.respond');
  assert.equal(approval.envelope.payload.approved, true);
  assert.equal(approval.envelope.payload.approvalId, 'ap1');
  assert.deepEqual(protocols, ['cline-hub-auth.secret-token']);
});

test('each telegram chat keeps its own session', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-hub-'));
  const created = [];
  const known = new Set();
  const ctx = {
    values: { TELEGRAM_CHAT_ID: '1', AGENT_REPO: dir, QUEUE_REPO: dir },
    state: {},
    readHubLock: async () => ({ url: 'ws://127.0.0.1/hub', authToken: 'tok' }),
    connectHub: async () => ({
      subscribe() { return () => {}; },
      listen() {},
      async command(name, payload, sessionId) {
        if (name === 'session.get') {
          return { ok: true, payload: known.has(sessionId) ? { session: { sessionId } } : {} };
        }
        if (name === 'session.create') {
          const id = `s${created.length + 1}`;
          created.push(payload.sessionConfig.systemPrompt);
          known.add(id);
          assert.equal(payload.sessionConfig.mode, 'act');
          assert.equal(payload.sessionConfig.rules, '');
          return { ok: true, payload: { session: { sessionId: id } } };
        }
        if (name === 'session.send_input') {
          return { ok: true, payload: { result: { text: `ran ${sessionId}` } } };
        }
        return { ok: true, payload: {} };
      },
    }),
  };
  ctx.chatId = '111';
  assert.equal(await (await runOneOff({ ctx, text: 'one' })).follow(), 'ran s1');
  ctx.chatId = '222';
  assert.equal(await (await runOneOff({ ctx, text: 'two' })).follow(), 'ran s2');
  ctx.chatId = '111';
  assert.equal(await (await runOneOff({ ctx, text: 'again' })).follow(), 'ran s1');
  assert.match(created[0], /Do exactly what the user says/);
  assert.match(created[0], /The queue file is/);
  assert.equal(created[1], created[0]);
  assert.equal(ctx.state.sessions['111'], 's1');
  assert.equal(ctx.state.sessions['222'], 's2');
});

test('a message in another chat does not steer the one that is working', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-hub-'));
  let release;
  const hold = new Promise((resolve) => { release = resolve; });
  let ready;
  const started = new Promise((resolve) => { ready = resolve; });
  const steered = [];
  const ctx = {
    values: { AGENT_REPO: dir, QUEUE_REPO: dir },
    state: {},
    readHubLock: async () => ({ url: 'ws://127.0.0.1/hub', authToken: 'tok' }),
    connectHub: async () => ({
      subscribe() { return () => {}; },
      listen() {},
      async command(name, payload, sessionId) {
        if (name === 'session.get') return { ok: true, payload: {} };
        if (name === 'session.create') return { ok: true, payload: { session: { sessionId: 's1' } } };
        if (name === 'session.send_input' && payload?.delivery === 'steer') {
          steered.push([sessionId, payload.prompt]);
          return { ok: true, payload: {} };
        }
        if (name === 'session.send_input') {
          ready();
          await hold;
          return { ok: true, payload: { result: { text: 'done' } } };
        }
        return { ok: true, payload: {} };
      },
    }),
  };
  ctx.chatId = '111';
  const first = await runOneOff({ ctx, text: 'edit a' });
  const done = first.follow();
  await started;
  ctx.chatId = '222';
  const other = await runOneOff({ ctx, text: 'edit b' });
  assert.match(other.reply, /another chat/);
  ctx.chatId = '111';
  const same = await runOneOff({ ctx, text: 'also this' });
  assert.match(same.reply, /Steering current task/);
  assert.deepEqual(steered, [['s1', 'also this']]);
  release();
  assert.equal(await done, 'done');
});

test('the same telegram message is edited as the answer grows', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-hub-'));
  const sent = [];
  const edits = [];
  const ctx = {
    chatId: '42',
    values: { TELEGRAM_CHAT_ID: '42', AGENT_REPO: dir, QUEUE_REPO: dir },
    state: {},
    telegram: {
      async send(text) {
        sent.push(text);
        return { ok: true, result: { message_id: 9 } };
      },
      async edit(id, text) {
        edits.push({ id, text });
        return { ok: true };
      },
    },
    readHubLock: async () => ({ url: 'ws://127.0.0.1/hub', authToken: 'tok' }),
    connectHub: async () => ({
      listen() {},
      subscribe(listener) {
        this.listener = listener;
        return () => {};
      },
      async command(name, _payload, sessionId) {
        if (name === 'session.get') return { ok: true, payload: {} };
        if (name === 'session.create') return { ok: true, payload: { session: { sessionId: 's1' } } };
        if (name === 'session.send_input') {
          this.listener?.({ sessionId, event: 'assistant.delta', payload: { text: 'Hel' } });
          await new Promise((resolve) => setTimeout(resolve, 600));
          this.listener?.({ sessionId, event: 'assistant.delta', payload: { accumulated: 'Hello' } });
          await new Promise((resolve) => setTimeout(resolve, 600));
          return { ok: true, payload: { result: { text: 'Hello there' } } };
        }
        return { ok: true, payload: {} };
      },
    }),
  };
  const result = await runOneOff({ ctx, text: 'say hello' });
  assert.equal(await result.follow(), '');
  assert.deepEqual(sent, ['Hel']);
  assert.equal(edits.at(-1).id, 9);
  assert.equal(edits.at(-1).text, 'Hello there');
});

test('editMessageText updates the bubble already on screen', async () => {
  const calls = [];
  const telegram = createTelegram({
    token: '1:abc',
    chatId: '42',
    fetchImpl: async (url, opts) => {
      calls.push([url, JSON.parse(opts.body)]);
      return { ok: true, text: async () => JSON.stringify({ ok: true, result: { message_id: 3 } }) };
    },
  });
  const edited = await telegram.edit(3, 'Hello');
  assert.equal(edited.ok, true);
  assert.match(calls[0][0], /editMessageText$/);
  assert.equal(calls[0][1].chat_id, '42');
  assert.equal(calls[0][1].message_id, 3);
  assert.equal(calls[0][1].text, 'Hello');
});
