import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { actSessionConfig, connectHub, hubDropped, hubRetryDelayMs, modelFetchReset, runHubTurn } from '../src/hubchat.mjs';
import { WAITING } from '../src/keepgoing.mjs';
import { continueAfterDrop, recordSessionUsage, runOneOff, steerAfterDrop } from '../src/runs.mjs';
import { createTelegram } from '../src/telegram.mjs';

test('an act session carries the instruction to do exactly what was said', () => {
  const config = actSessionConfig({
    cwd: '/work',
    provider: 'openrouter',
    model: 'deepseek/deepseek-v4.1-flash-1017',
    apiKey: 'sk-test',
    systemPrompt: 'Do exactly what the user says.',
    reasoningEffort: 'high',
    maxTokensPerTurn: 16000,
    compactionMode: 'basic',
  });
  assert.equal(config.sessionConfig.mode, 'act');
  assert.equal(config.sessionConfig.rules, '');
  assert.equal(config.sessionConfig.systemPrompt, 'Do exactly what the user says.');
  assert.equal(config.sessionConfig.reasoningEffort, 'high');
  assert.equal(config.sessionConfig.thinking, true);
  assert.equal(config.runtimeOptions.autoApproveTools, true);
  assert.equal(config.runtimeOptions.enableTools, true);
  assert.equal(config.runtimeOptions.reasoningEffort, 'high');
  assert.equal(config.runtimeOptions.thinking, true);
  assert.equal(config.runtimeOptions.enableSpawn, false, 'subagents are off by default to save tokens');
  assert.equal(config.runtimeOptions.enableTeams, false, 'teams are off by default to save tokens');
  assert.equal(config.metadata.reasoningEffort, 'high');
  assert.deepEqual(config.sessionConfig.compaction, {
    enabled: true,
    strategy: 'basic',
    preserveRecentTokens: 8000,
  });
  assert.equal(config.sessionConfig.maxTokensPerTurn, 16000);
});

test('usage events accumulate context size and session totals', () => {
  const state = {};
  recordSessionUsage(state, '111', { delta: { inputTokens: 50000, outputTokens: 400, reasoningTokenCount: 300 } });
  recordSessionUsage(state, '111', { delta: { inputTokens: 150000, outputTokens: 100 } });
  const usage = state.sessionUsage['111'];
  assert.equal(usage.lastInputTokens, 150000);
  assert.equal(usage.maxInputTokens, 150000);
  assert.equal(usage.totalInputTokens, 200000);
  assert.equal(usage.totalOutputTokens, 500);
  assert.equal(usage.reasoningTokens, 300);
  assert.equal(usage.calls, 2);
  assert.equal(state.lastUsage.totalInputTokens, 200000);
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
    values: { TELEGRAM_CHAT_ID: '1', AGENT_CLI: 'cline', AGENT_REPO: dir, QUEUE_REPO: dir },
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

test('a closed session is replaced and the same message runs on the new one', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-hub-'));
  const sent = [];
  let created = 0;
  const ctx = {
    chatId: '111',
    values: { TELEGRAM_CHAT_ID: '111', AGENT_CLI: 'cline', AGENT_REPO: dir, QUEUE_REPO: dir },
    state: { sessions: { 111: 'dead' } },
    readHubLock: async () => ({ url: 'ws://127.0.0.1/hub', authToken: 'tok' }),
    connectHub: async () => ({
      subscribe() { return () => {}; },
      listen() {},
      async command(name, payload, sessionId) {
        if (name === 'session.get') {
          return { ok: true, payload: { session: { sessionId: 'dead', status: 'failed' } } };
        }
        if (name === 'session.create') {
          created += 1;
          return { ok: true, payload: { session: { sessionId: 's-new' } } };
        }
        if (name === 'session.send_input') {
          sent.push([sessionId, payload.prompt]);
          if (sessionId === 'dead') throw new Error('session not found: dead');
          return { ok: true, payload: { result: { text: 'rendering the video' } } };
        }
        return { ok: true, payload: {} };
      },
    }),
  };
  assert.equal(await (await runOneOff({ ctx, text: 'generate the video' })).follow(), 'rendering the video');
  assert.equal(created, 1);
  assert.deepEqual(sent, [['s-new', 'generate the video']]);
  assert.equal(ctx.state.sessions['111'], 's-new');
});

test('a session the hub rejects on send is dropped and the message is retried', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-hub-'));
  const sent = [];
  const ctx = {
    chatId: '111',
    values: { TELEGRAM_CHAT_ID: '111', AGENT_CLI: 'cline', AGENT_REPO: dir, QUEUE_REPO: dir },
    state: { sessions: { 111: 'stale' } },
    log() {},
    readHubLock: async () => ({ url: 'ws://127.0.0.1/hub', authToken: 'tok' }),
    connectHub: async () => ({
      subscribe() { return () => {}; },
      listen() {},
      async command(name, payload, sessionId) {
        if (name === 'session.get' && sessionId === 'stale') {
          return { ok: true, payload: { session: { sessionId: 'stale' } } };
        }
        if (name === 'session.get') return { ok: true, payload: {} };
        if (name === 'session.create') return { ok: true, payload: { session: { sessionId: 's-new' } } };
        if (name === 'session.send_input') {
          sent.push(sessionId);
          if (sessionId === 'stale') throw new Error('session not found: stale');
          return { ok: true, payload: { result: { text: 'done' } } };
        }
        return { ok: true, payload: {} };
      },
    }),
  };
  assert.equal(await (await runOneOff({ ctx, text: 'generate the video' })).follow(), 'done');
  assert.deepEqual(sent, ['stale', 's-new']);
  assert.equal(ctx.state.sessions['111'], 's-new');
});

test('a message in another chat does not steer the one that is working', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-hub-'));
  let release;
  const hold = new Promise((resolve) => { release = resolve; });
  let ready;
  const started = new Promise((resolve) => { ready = resolve; });
  const steered = [];
  const ctx = {
    values: { AGENT_CLI: 'cline', AGENT_REPO: dir, QUEUE_REPO: dir },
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
    values: { TELEGRAM_CHAT_ID: '42', AGENT_CLI: 'cline', AGENT_REPO: dir, QUEUE_REPO: dir },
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
  assert.equal(sent.length, 1);
  assert.match(sent[0], /^Hel/);
  assert.match(sent[0], /_Working… · 0s_/, 'the elapsed status line stays visible under streamed text');
  assert.equal(edits.at(-1).id, 9);
  assert.match(edits.at(-1).text, /^Hello there\n\ntoday usage: 0 in \/ 0 out · \$0\.0000$/);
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

const MODEL_RESET = 'Failed to process successful response: TypeError: The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch() (ECONNRESET)';

test('hubDropped is a dead socket, not a closed session', () => {
  assert.equal(hubDropped(new Error('hub connection closed')), true);
  assert.equal(hubDropped(new Error('hub connection failed')), true);
  assert.equal(hubDropped(new Error('hub session.get timed out')), true);
  assert.equal(hubDropped(new Error('session not found: stale')), false);
  assert.equal(hubDropped(new Error(MODEL_RESET)), false);
  assert.equal(modelFetchReset(MODEL_RESET), true);
  assert.equal(modelFetchReset('hub connection closed'), false);
  // Cline writes the error as the whole reply. An answer that quotes the text
  // is a real answer and must not be retried.
  assert.equal(
    modelFetchReset('The log said "Failed to process successful response" and then it recovered; here is the fix.'),
    false,
  );
  assert.equal(modelFetchReset(`TypeError: The socket connection was closed unexpectedly (ECONNRESET)`), true);
  assert.equal(modelFetchReset('I saw a socket connection was closed unexpectedly error in the log.'), false);
  assert.equal(hubRetryDelayMs(1), 1000);
  assert.equal(hubRetryDelayMs(3), 4000);
  assert.equal(hubRetryDelayMs(20), 60_000);
});

test('a closed hub socket fails the in-flight turn so the caller can reconnect', async () => {
  class Socket {
    constructor() {
      this.readyState = 0;
      queueMicrotask(() => {
        this.readyState = 1;
        this.onopen?.();
      });
    }

    send(raw) {
      const frame = JSON.parse(raw);
      const env = frame.envelope;
      if (!env) return;
      if (env.command === 'session.send_input') {
        queueMicrotask(() => {
          this.readyState = 3;
          this.onclose?.();
        });
        return;
      }
      queueMicrotask(() => {
        this.onmessage?.({
          data: JSON.stringify({ kind: 'reply', envelope: { ok: true, requestId: env.requestId, payload: {} } }),
        });
      });
    }

    close() {
      this.readyState = 3;
      this.onclose?.();
    }
  }

  const client = await connectHub({
    url: 'ws://127.0.0.1/hub',
    authToken: 'tok',
    WebSocket: Socket,
    cwd: '/work',
  });
  await assert.rejects(
    () => runHubTurn({ client, sessionId: 'sess-1', prompt: 'go' }),
    /hub connection closed/,
  );
  assert.equal(client.isOpen(), false);
});

test('connect after a drop registers again', async () => {
  let sockets = 0;
  class Socket {
    constructor() {
      sockets += 1;
      this.readyState = 0;
      queueMicrotask(() => {
        this.readyState = 1;
        this.onopen?.();
      });
    }

    send(raw) {
      const frame = JSON.parse(raw);
      const env = frame.envelope;
      if (!env) return;
      queueMicrotask(() => {
        this.onmessage?.({
          data: JSON.stringify({ kind: 'reply', envelope: { ok: true, requestId: env.requestId, payload: {} } }),
        });
      });
    }

    close() {
      this.readyState = 3;
      this.onclose?.();
    }
  }

  const client = await connectHub({
    url: 'ws://127.0.0.1/hub',
    authToken: 'tok',
    WebSocket: Socket,
    cwd: '/work',
  });
  assert.equal(sockets, 1);
  client.close();
  assert.equal(client.isOpen(), false);
  await client.connect({ cwd: '/work' });
  assert.equal(client.isOpen(), true);
  assert.equal(sockets, 2);
});

test('a dropped hub is reconnected and the same message still runs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-hub-'));
  const sent = [];
  let connects = 0;
  const ctx = {
    chatId: '111',
    values: { TELEGRAM_CHAT_ID: '111', AGENT_CLI: 'cline', AGENT_REPO: dir, QUEUE_REPO: dir },
    state: {},
    log() {},
    sleep: async () => {},
    readHubLock: async () => ({ url: 'ws://127.0.0.1/hub', authToken: 'tok' }),
    connectHub: async () => {
      connects += 1;
      const id = `s${connects}`;
      return {
        subscribe() { return () => {}; },
        listen() {},
        isOpen() { return true; },
        close() {},
        async command(name, payload, sessionId) {
          if (name === 'session.get') return { ok: true, payload: {} };
          if (name === 'session.create') return { ok: true, payload: { session: { sessionId: id } } };
          if (name === 'session.send_input') {
            sent.push([sessionId, payload.prompt, payload.delivery]);
            if (connects === 1) throw new Error('hub connection closed');
            return { ok: true, payload: { result: { text: 'done after reconnect' } } };
          }
          return { ok: true, payload: {} };
        },
      };
    },
  };
  assert.equal(await (await runOneOff({ ctx, text: 'generate the video' })).follow(), 'done after reconnect');
  assert.equal(connects, 2);
  assert.equal(sent[0][0], 's1');
  assert.equal(sent[1][0], 's2');
  assert.equal(sent[1][1], continueAfterDrop('generate the video'));
});

test('a reused session after a drop is steered to continue', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-hub-'));
  const sent = [];
  let connects = 0;
  const ctx = {
    chatId: '111',
    values: { TELEGRAM_CHAT_ID: '111', AGENT_CLI: 'cline', AGENT_REPO: dir, QUEUE_REPO: dir },
    state: { sessions: { 111: 'live' } },
    log() {},
    sleep: async () => {},
    readHubLock: async () => ({ url: 'ws://127.0.0.1/hub', authToken: 'tok' }),
    connectHub: async () => {
      connects += 1;
      return {
        subscribe() { return () => {}; },
        listen() {},
        isOpen() { return true; },
        close() {},
        async command(name, payload, sessionId) {
          if (name === 'session.get') {
            return { ok: true, payload: { session: { sessionId: 'live' } } };
          }
          if (name === 'session.send_input') {
            sent.push([sessionId, payload.prompt, payload.delivery]);
            if (connects === 1) throw new Error('hub connection closed');
            return { ok: true, payload: { result: { text: 'kept going' } } };
          }
          return { ok: true, payload: {} };
        },
      };
    },
  };
  assert.equal(await (await runOneOff({ ctx, text: 'generate the video' })).follow(), 'kept going');
  assert.equal(connects, 2);
  assert.equal(sent[1][1], steerAfterDrop('generate the video'));
  assert.equal(sent[1][2], 'steer');
});

test('a steer on a closed hub is queued for the current turn', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-hub-'));
  const ctx = {
    chatId: '111',
    values: { TELEGRAM_CHAT_ID: '111', AGENT_CLI: 'cline', AGENT_REPO: dir, QUEUE_REPO: dir },
    state: {
      agentBusy: true,
      activeChatId: '111',
      sessions: { 111: 's1' },
    },
    hubClient: {
      isOpen: () => false,
      command() { throw new Error('should not send on a closed hub'); },
    },
  };
  const result = await runOneOff({ ctx, text: 'also this' });
  assert.match(result.reply, /Steering current task/);
  assert.equal(ctx.state.pendingSteer, 'also this');
});

test('a failed steer is queued so the message is not lost', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-hub-'));
  const ctx = {
    chatId: '111',
    values: { TELEGRAM_CHAT_ID: '111', AGENT_CLI: 'cline', AGENT_REPO: dir, QUEUE_REPO: dir },
    state: {
      agentBusy: true,
      activeChatId: '111',
      sessions: { 111: 's1' },
    },
    hubClient: {
      isOpen: () => true,
      async command() { throw new Error('hub connection closed'); },
    },
  };
  const result = await runOneOff({ ctx, text: 'also this' });
  assert.match(result.reply, /Steering current task/);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ctx.state.pendingSteer, 'also this');
});

test('a missing hub lock is waited for then used', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-hub-'));
  let reads = 0;
  const ctx = {
    chatId: '111',
    values: { TELEGRAM_CHAT_ID: '111', AGENT_CLI: 'cline', AGENT_REPO: dir, QUEUE_REPO: dir },
    state: { active: { chatId: '111', kind: 'chat', text: 'go' } },
    log() {},
    sleep: async () => {},
    readHubLock: async () => {
      reads += 1;
      if (reads < 3) return null;
      return { url: 'ws://127.0.0.1/hub', authToken: 'tok' };
    },
    connectHub: async () => ({
      subscribe() { return () => {}; },
      listen() {},
      async command(name) {
        if (name === 'session.get') return { ok: true, payload: {} };
        if (name === 'session.create') return { ok: true, payload: { session: { sessionId: 's1' } } };
        if (name === 'session.send_input') return { ok: true, payload: { result: { text: 'resumed' } } };
        return { ok: true, payload: {} };
      },
    }),
  };
  assert.equal(await (await runOneOff({ ctx, text: 'keep going' })).follow(), 'resumed');
  assert.equal(reads, 3);
});

test('a cut-off model response is sent again on the same session', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-hub-'));
  const sent = [];
  const logs = [];
  let connects = 0;
  let sends = 0;
  const ctx = {
    chatId: '111',
    values: { TELEGRAM_CHAT_ID: '111', AGENT_CLI: 'cline', AGENT_REPO: dir, QUEUE_REPO: dir },
    state: { sessions: { 111: 'live' } },
    log: (line) => logs.push(line),
    sleep: async () => {},
    readHubLock: async () => ({ url: 'ws://127.0.0.1/hub', authToken: 'tok' }),
    connectHub: async () => {
      connects += 1;
      return {
        subscribe() { return () => {}; },
        listen() {},
        isOpen() { return true; },
        close() {},
        async command(name, payload, sessionId) {
          if (name === 'session.get') return { ok: true, payload: { session: { sessionId: 'live' } } };
          if (name === 'session.send_input') {
            sends += 1;
            sent.push([sessionId, payload.prompt, payload.delivery]);
            if (sends === 1) return { ok: true, payload: { result: { text: MODEL_RESET } } };
            return { ok: true, payload: { result: { text: 'done' } } };
          }
          return { ok: true, payload: {} };
        },
      };
    },
  };
  assert.equal(await (await runOneOff({ ctx, text: 'generate the video' })).follow(), 'done');
  assert.equal(connects, 1);
  assert.equal(sends, 2);
  assert.equal(sent[0][0], 'live');
  assert.equal(sent[1][0], 'live');
  assert.equal(sent[1][1], 'generate the video');
  assert.equal(sent[1][2], undefined);
  assert.ok(logs.some((line) => /model response was cut off/.test(line)));
});

test('a cut-off model response from the cli is tried again', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-hub-'));
  let calls = 0;
  const ctx = {
    chatId: '111',
    values: { TELEGRAM_CHAT_ID: '111', AGENT_CLI: 'cline', AGENT_REPO: dir, QUEUE_REPO: dir },
    state: {},
    log() {},
    sleep: async () => {},
    skipHub: true,
    runCline: async () => {
      calls += 1;
      if (calls === 1) return { ok: false, output: MODEL_RESET, error: 'cline exited 1' };
      return { ok: true, output: 'the real answer' };
    },
  };
  assert.equal(await (await runOneOff({ ctx, text: 'generate the video' })).follow(), 'the real answer');
  assert.equal(calls, 2);
});

// A turn that did work and stopped without asking anything is continued on the
// same session, so the chat does not fall asleep mid-task.
function hubCtxFor(replies, { values = {}, logs = [] } = {}) {
  const sent = [];
  const listeners = new Set();
  let index = 0;
  const ctx = {
    chatId: '111',
    values: { TELEGRAM_CHAT_ID: '111', AGENT_CLI: 'cline', ...values },
    state: { sessions: { 111: 'live' } },
    log: (line) => logs.push(line),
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
      async command(name, payload, sessionId) {
        if (name === 'session.get') return { ok: true, payload: { session: { sessionId: 'live' } } };
        if (name === 'session.send_input') {
          sent.push({ sessionId, prompt: payload.prompt, delivery: payload.delivery });
          const reply = replies[Math.min(index, replies.length - 1)];
          index += 1;
          for (const listener of listeners) {
            if (reply.tool) listener({ sessionId: 'live', event: 'tool.started', payload: { toolName: reply.tool } });
          }
          return { ok: true, payload: { result: { text: reply.text } } };
        }
        return { ok: true, payload: {} };
      },
    }),
  };
  return { ctx, sent };
}

test('a reply that stops without asking is continued on the same session', async () => {
  const logs = [];
  const { ctx, sent } = hubCtxFor(
    [
      { tool: 'run_command', text: 'I fixed the parser.' },
      { text: `Anything else before I commit?\n${WAITING}` },
    ],
    { logs },
  );
  const reply = await (await runOneOff({ ctx, text: 'fix the parser' })).follow();
  assert.equal(sent.length, 2, 'the first turn was continued');
  assert.equal(sent[1].sessionId, 'live', 'same session, so it keeps its context');
  assert.match(sent[1].prompt, /Keep going/);
  assert.match(sent[1].prompt, new RegExp(WAITING));
  assert.equal(reply, 'Anything else before I commit?', 'the marker is not shown to the user');
  assert.ok(logs.some((line) => /keeping it going/.test(line)));
});

test('a reply that asks for an answer is not continued', async () => {
  const { ctx, sent } = hubCtxFor([{ tool: 'read_file', text: `Which database?\n${WAITING}` }]);
  const reply = await (await runOneOff({ ctx, text: 'set up storage' })).follow();
  assert.equal(sent.length, 1);
  assert.equal(reply, 'Which database?');
});

test('a reply that did no work is left alone', async () => {
  const { ctx, sent } = hubCtxFor([{ text: 'Five tasks are approved; nothing is running.' }]);
  const reply = await (await runOneOff({ ctx, text: 'status?' })).follow();
  assert.equal(sent.length, 1, 'a plain answer is not a task to continue');
  assert.match(reply, /Five tasks/);
});

test('a cloud model keeps going without a cap until it asks for an answer', async () => {
  const replies = [
    ...Array.from({ length: 9 }, () => ({ tool: 'run_command', text: 'Working on it.' })),
    { tool: 'run_command', text: `All done.\n${WAITING}` },
  ];
  const { ctx, sent } = hubCtxFor(replies, { values: { MODEL_ORDER: 'openrouter' } });
  const reply = await (await runOneOff({ ctx, text: 'do the thing' })).follow();
  assert.equal(sent.length, 10, 'every turn was continued');
  assert.equal(reply, 'All done.');
  assert.doesNotMatch(reply, /Stopped without asking/);
});

test('KEEP_GOING_NUDGES still allows more nudges when asked', async () => {
  const replies = Array.from({ length: 10 }, () => ({ tool: 'run_command', text: 'Working on it.' }));
  const { ctx, sent } = hubCtxFor(replies, {
    values: { MODEL_ORDER: 'openrouter', KEEP_GOING_NUDGES: '3' },
  });
  const reply = await (await runOneOff({ ctx, text: 'do the thing' })).follow();
  assert.equal(sent.length, 4, 'the first turn plus three nudges');
  assert.match(reply, /Stopped without asking/);
});

test('a local model is not capped', async () => {
  const replies = [
    ...Array.from({ length: 5 }, () => ({ tool: 'run_command', text: 'Still working.' })),
    { text: `Done. Anything else?\n${WAITING}` },
  ];
  const { ctx, sent } = hubCtxFor(replies, {
    values: { MODEL_ORDER: 'local', LOCAL_LLM_BASE_URL: 'http://127.0.0.1:10100/inference' },
  });
  const reply = await (await runOneOff({ ctx, text: 'do the thing' })).follow();
  assert.equal(sent.length, 6, 'it kept going past the cloud cap');
  assert.equal(reply, 'Done. Anything else?');
  assert.doesNotMatch(reply, /Stopped without asking/);
});

test('asking for a progress update while a turn runs answers from the live progress', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-hub-'));
  const ctx = {
    chatId: '111',
    values: { TELEGRAM_CHAT_ID: '111', AGENT_CLI: 'cline', AGENT_REPO: dir, QUEUE_REPO: dir },
    state: {
      agentBusy: true,
      busyKind: 'chat',
      activeChatId: '111',
      sessions: { 111: 's1' },
    },
    activeProgress: {
      summary: () => 'Still working: fix the login · 2m 3s\nStep 4: running npm test',
    },
  };
  const result = await runOneOff({ ctx, text: 'status update?' });
  assert.match(result.reply, /Still working: fix the login/);
  assert.match(result.reply, /Step 4: running npm test/);
  assert.equal(ctx.state.pendingSteer, undefined, 'a progress question is not steered into the agent');
});

test('a chat turn that runs past CHAT_TIMEOUT_MINUTES is aborted with a clear error', async () => {
  let aborted = false;
  const client = {
    subscribe() {
      return () => {};
    },
    listen() {},
    command(name) {
      if (name === 'session.send_input') return new Promise(() => {});
      if (name === 'run.abort') {
        aborted = true;
        return Promise.resolve({ ok: true });
      }
      return Promise.resolve({ ok: true });
    },
  };
  await assert.rejects(
    () => runHubTurn({ client, sessionId: 's1', prompt: 'go on', timeoutMs: 20 }),
    (error) => error.code === 'CHAT_TIMEOUT',
  );
  assert.equal(aborted, true, 'the hub run was aborted, not left running');
});

test('a session that reaches SESSION_MAX_TURNS starts fresh with a handoff note', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-hub-'));
  const created = [];
  const sent = [];
  const ctx = {
    chatId: '111',
    values: { TELEGRAM_CHAT_ID: '111', AGENT_CLI: 'cline', AGENT_REPO: dir, QUEUE_REPO: dir, SESSION_MAX_TURNS: '40' },
    state: { sessions: { 111: 'old' }, sessionTurns: { 111: 40 } },
    log() {},
    readHubLock: async () => ({ url: 'ws://127.0.0.1/hub', authToken: 'tok' }),
    connectHub: async () => ({
      subscribe() {
        return () => {};
      },
      listen() {},
      async command(name, payload, sessionId) {
        if (name === 'session.get') return { ok: true, payload: { session: { sessionId: 'old' } } };
        if (name === 'session.create') {
          created.push(payload.sessionConfig.modelId);
          return { ok: true, payload: { session: { sessionId: 'fresh' } } };
        }
        if (name === 'session.send_input') {
          sent.push([sessionId, payload.prompt]);
          return { ok: true, payload: { result: { text: 'carried on' } } };
        }
        return { ok: true, payload: {} };
      },
    }),
  };
  assert.equal(await (await runOneOff({ ctx, text: 'keep going' })).follow(), 'carried on');
  assert.equal(created.length, 1, 'a new session was created');
  assert.deepEqual(sent, [['fresh', sent[0][1]]]);
  assert.match(sent[0][1], /rotated to keep the context small/);
  assert.equal(ctx.state.sessions['111'], 'fresh');
  assert.equal(ctx.state.sessionTurns['111'], 1);
});

test('a session whose context crosses SESSION_MAX_INPUT_TOKENS rotates with a recap', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-hub-'));
  const sent = [];
  let created = 0;
  const ctx = {
    chatId: '111',
    values: {
      TELEGRAM_CHAT_ID: '111',
      AGENT_CLI: 'cline', AGENT_REPO: dir,
      QUEUE_REPO: dir,
      OPENROUTER_CODING_MODEL: 'deepseek/deepseek-v4.1-flash-1214',
      REASONING_EFFORT: 'high',
      SESSION_MAX_INPUT_TOKENS: '100000',
    },
    state: {
      sessions: { 111: 'big' },
      sessionUsage: { 111: { lastInputTokens: 140000, maxInputTokens: 140000, totalInputTokens: 900000 } },
      chat: [
        { role: 'user', text: 'fix the login' },
        { role: 'assistant', text: 'Fixed the empty email check.' },
      ],
    },
    log() {},
    readHubLock: async () => ({ url: 'ws://127.0.0.1/hub', authToken: 'tok' }),
    connectHub: async () => ({
      subscribe() {
        return () => {};
      },
      listen() {},
      async command(name, payload, sessionId) {
        if (name === 'session.get') return { ok: true, payload: { session: { sessionId: 'big', metadata: { model: 'deepseek/deepseek-v4.1-flash-1214' } } } };
        if (name === 'session.create') {
          created += 1;
          return { ok: true, payload: { session: { sessionId: 'small' } } };
        }
        if (name === 'session.send_input') {
          sent.push([sessionId, payload.prompt]);
          return { ok: true, payload: { result: { text: 'continued' } } };
        }
        return { ok: true, payload: {} };
      },
    }),
  };
  assert.equal(await (await runOneOff({ ctx, text: 'now add a test' })).follow(), 'continued');
  assert.equal(created, 1);
  assert.equal(sent[0][0], 'small');
  assert.match(sent[0][1], /rotated to keep the context small/);
  assert.match(sent[0][1], /Recent conversation/);
  assert.match(sent[0][1], /User: fix the login/);
  assert.match(sent[0][1], /You: Fixed the empty email check/);
  assert.equal(ctx.state.sessionUsage['111'].maxInputTokens, 0, 'usage resets for the new session');
});

test('a session still on an older model is replaced with a fresh one', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-hub-'));
  const sent = [];
  let created = 0;
  const ctx = {
    chatId: '111',
    values: {
      TELEGRAM_CHAT_ID: '111',
      AGENT_CLI: 'cline', AGENT_REPO: dir,
      QUEUE_REPO: dir,
      OPENROUTER_CODING_MODEL: 'deepseek/deepseek-v4.1-flash-1214',
      REASONING_EFFORT: 'high',
    },
    state: { sessions: { 111: 'old' }, sessionTurns: { 111: 3 } },
    log() {},
    readHubLock: async () => ({ url: 'ws://127.0.0.1/hub', authToken: 'tok' }),
    connectHub: async () => ({
      subscribe() {
        return () => {};
      },
      listen() {},
      async command(name, payload, sessionId) {
        if (name === 'session.get') {
          return {
            ok: true,
            payload: { session: { sessionId: 'old', metadata: { model: 'deepseek/deepseek-v4.1-flash-1017' } } },
          };
        }
        if (name === 'session.create') {
          created += 1;
          assert.equal(payload.sessionConfig.reasoningEffort, 'high');
          return { ok: true, payload: { session: { sessionId: 'new' } } };
        }
        if (name === 'session.send_input') {
          sent.push([sessionId, payload.prompt]);
          return { ok: true, payload: { result: { text: 'migrated' } } };
        }
        return { ok: true, payload: {} };
      },
    }),
  };
  assert.equal(await (await runOneOff({ ctx, text: 'hello' })).follow(), 'migrated');
  assert.equal(created, 1, 'the old-model session was replaced');
  assert.equal(sent[0][0], 'new');
  assert.match(sent[0][1], /fresh session/);
  assert.equal(ctx.state.sessions['111'], 'new');
});

test('a turn that crosses the context cap mid-flight continues in a fresh session', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-hub-'));
  const listeners = new Set();
  const sent = [];
  let aborted = false;
  let created = 0;
  const ctx = {
    chatId: '111',
    values: {
      TELEGRAM_CHAT_ID: '111',
      AGENT_CLI: 'cline', AGENT_REPO: dir,
      QUEUE_REPO: dir,
      OPENROUTER_CODING_MODEL: 'deepseek/deepseek-v4.1-flash-1214',
      REASONING_EFFORT: 'high',
      SESSION_MAX_INPUT_TOKENS: '100000',
    },
    state: { sessions: { 111: 'live' } },
    log() {},
    readHubLock: async () => ({ url: 'ws://127.0.0.1/hub', authToken: 'tok' }),
    connectHub: async () => ({
      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      listen() {},
      async command(name, payload, sessionId) {
        if (name === 'session.get') {
          return { ok: true, payload: { session: { sessionId: 'live', metadata: { model: 'deepseek/deepseek-v4.1-flash-1214' } } } };
        }
        if (name === 'session.create') {
          created += 1;
          return { ok: true, payload: { session: { sessionId: 'fresh' } } };
        }
        if (name === 'run.abort') {
          aborted = true;
          return { ok: true, payload: {} };
        }
        if (name === 'session.send_input') {
          if (sessionId === 'live') {
            for (const listener of listeners) {
              listener({
                sessionId: 'live',
                event: 'usage.updated',
                payload: { delta: { inputTokens: 150000, outputTokens: 20 } },
              });
            }
            return new Promise(() => {});
          }
          sent.push([sessionId, payload.prompt]);
          return { ok: true, payload: { result: { text: 'continued fresh' } } };
        }
        return { ok: true, payload: {} };
      },
    }),
  };
  assert.equal(await (await runOneOff({ ctx, text: 'finish the parser' })).follow(), 'continued fresh');
  assert.equal(aborted, true, 'the over-context turn was aborted');
  assert.equal(created, 1, 'a fresh session was opened');
  assert.equal(sent.length, 1);
  assert.equal(sent[0][0], 'fresh');
  assert.match(sent[0][1], /rotated to keep the context small/);
  assert.match(sent[0][1], /finish the parser/);
  assert.equal(ctx.state.sessions['111'], 'fresh');
});

test('a turn that keeps hitting the context cap finishes in its last fresh session instead of failing', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-hub-'));
  const listeners = new Set();
  const sent = [];
  const created = [];
  const aborted = [];
  const logs = [];
  const ctx = {
    chatId: '111',
    values: {
      TELEGRAM_CHAT_ID: '111',
      AGENT_CLI: 'cline', AGENT_REPO: dir,
      QUEUE_REPO: dir,
      OPENROUTER_CODING_MODEL: 'deepseek/deepseek-v4.1-flash-1214',
      REASONING_EFFORT: 'high',
      SESSION_MAX_INPUT_TOKENS: '100000',
    },
    state: { sessions: { 111: 'live' } },
    log(line) {
      logs.push(String(line));
    },
    readHubLock: async () => ({ url: 'ws://127.0.0.1/hub', authToken: 'tok' }),
    connectHub: async () => ({
      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      listen() {},
      async command(name, payload, sessionId) {
        if (name === 'session.get') {
          return { ok: true, payload: { session: { sessionId, metadata: { model: 'deepseek/deepseek-v4.1-flash-1214' } } } };
        }
        if (name === 'session.create') {
          const next = `fresh-${created.length + 1}`;
          created.push(next);
          return { ok: true, payload: { session: { sessionId: next } } };
        }
        if (name === 'run.abort') {
          aborted.push(sessionId);
          return { ok: true, payload: {} };
        }
        if (name === 'session.send_input') {
          sent.push([sessionId, payload.prompt]);
          for (const listener of listeners) {
            listener({
              sessionId,
              event: 'usage.updated',
              payload: { delta: { inputTokens: 150000, outputTokens: 20 } },
            });
          }
          if (sessionId !== 'fresh-3') return new Promise(() => {});
          return { ok: true, payload: { result: { text: 'finished at the cap' } } };
        }
        return { ok: true, payload: {} };
      },
    }),
  };
  const reply = await (await runOneOff({ ctx, text: 'continue the payment work' })).follow();
  assert.equal(reply, 'finished at the cap', 'the message is answered instead of failing');
  assert.deepEqual(created, ['fresh-1', 'fresh-2', 'fresh-3'], 'three rotations, then no more');
  assert.deepEqual(aborted, ['live', 'fresh-1', 'fresh-2'], 'the last fresh session is not aborted');
  assert.equal(sent.length, 4);
  assert.equal(sent[3][0], 'fresh-3');
  assert.match(sent[0][1], /continue the payment work/);
  assert.match(sent[3][1], /rotated to keep the context small/);
  assert.equal(ctx.state.sessions['111'], 'fresh-3');
  assert.equal(ctx.state.sessionUsage['111'].maxInputTokens, 150000, 'the cap still gets recorded for the next message');
  assert.ok(
    logs.some((line) => /will finish the turn without rotating/.test(line)),
    'the log says the fresh session is finishing the turn',
  );
});

test('a rotation handoff uses a cheap model summary when one is available', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-hub-'));
  const sent = [];
  let asked = null;
  const ctx = {
    chatId: '111',
    values: {
      TELEGRAM_CHAT_ID: '111',
      AGENT_CLI: 'cline', AGENT_REPO: dir,
      QUEUE_REPO: dir,
      OPENROUTER_CODING_MODEL: 'deepseek/deepseek-v4.1-flash-1214',
      REASONING_EFFORT: 'high',
      SESSION_MAX_INPUT_TOKENS: '100000',
    },
    state: {
      sessions: { 111: 'big' },
      sessionUsage: { 111: { maxInputTokens: 140000, lastInputTokens: 140000 } },
      chat: [
        { role: 'user', text: 'fix the login' },
        { role: 'assistant', text: 'Fixed the empty email check.' },
      ],
    },
    llm: {
      chat: async ({ messages, forSort }) => {
        asked = { messages, forSort };
        return { ok: true, text: '- login fixed\n- next: add a test', model: 'cheap' };
      },
    },
    log() {},
    readHubLock: async () => ({ url: 'ws://127.0.0.1/hub', authToken: 'tok' }),
    connectHub: async () => ({
      subscribe() {
        return () => {};
      },
      listen() {},
      async command(name, payload, sessionId) {
        if (name === 'session.get') return { ok: true, payload: { session: { sessionId: 'big', metadata: { model: 'deepseek/deepseek-v4.1-flash-1214' } } } };
        if (name === 'session.create') return { ok: true, payload: { session: { sessionId: 'fresh' } } };
        if (name === 'session.send_input') {
          sent.push([sessionId, payload.prompt]);
          return { ok: true, payload: { result: { text: 'continued' } } };
        }
        return { ok: true, payload: {} };
      },
    }),
  };
  assert.equal(await (await runOneOff({ ctx, text: 'now add a test' })).follow(), 'continued');
  assert.equal(asked.forSort, true, 'the summarizer uses the reasoning-off sort model');
  assert.match(asked.messages[1].content, /User: fix the login/);
  assert.match(sent[0][1], /login fixed/);
  assert.doesNotMatch(sent[0][1], /User: fix the login/);
});

test('a hub that stays down falls back to the cli', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-hub-'));
  const ctx = {
    chatId: '111',
    values: { TELEGRAM_CHAT_ID: '111', AGENT_CLI: 'cline', AGENT_REPO: dir, QUEUE_REPO: dir },
    state: {},
    log() {},
    sleep: async () => {},
    skipHub: false,
    hubWaitAttempts: 2,
    readHubLock: async () => ({ url: 'ws://127.0.0.1/hub', authToken: 'tok' }),
    connectHub: async () => {
      throw new Error('hub connection failed');
    },
    runCline: async () => ({ ok: true, output: 'cli finished' }),
  };
  assert.equal(await (await runOneOff({ ctx, text: 'hello' })).follow(), 'cli finished');
});
