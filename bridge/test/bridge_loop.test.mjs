import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ackText, createBridge } from '../src/bridge.mjs';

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

let nextId = 1;
const message = (text, chat = 4242) => {
  const id = nextId++;
  return { update_id: id, message: { message_id: id, chat: { id: chat, type: 'private' }, text, date: 1 } };
};

test('the ack does not clip a list so it looks like only the first task arrived', () => {
  const text = 'Add task to approved section:\n1. Workflow for managed bridge.\n2. Workflow for full 1-time setup.';
  assert.equal(ackText(text), 'On it: Add task to approved section:…');
  assert.equal(ackText('start next'), 'On it: start next');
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
  assert.equal(handled.handled, 2, 'both messages were handled in one poll');
  assert.ok(telegram.sent.some((m) => /On it: start next/.test(m)));
  assert.ok(telegram.sent.some((m) => /Nothing is running|Stopped/.test(m)), 'stop is answered directly, not with a second ack');
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.ok(telegram.sent.some((m) => m.startsWith('Finished: the task')), 'the task reply still arrives');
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
  assert.equal((await bridge.poll({ timeoutSeconds: 0 })).handled, 0);
  assert.deepEqual(telegram.sent, []);
});

test('a poll saves the offset, and a resend of the same message is skipped', async () => {
  const { mkdtemp } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-loop-'));

  const first = { update_id: 1, message: { message_id: 1, chat: { id: 4242, type: 'private' }, text: 'status', date: 1 } };
  const telegram = fakeTelegram([first]);
  const bridge = createBridge({
    values: { TELEGRAM_CHAT_ID: '4242', AGENT_REPO: dir, QUEUE_REPO: dir, QUEUE_FILE: 'QUEUE.md' },
    telegram,
    llm: null,
    git: null,
    source: null,
    log: () => {},
  });
  await bridge.poll({ timeoutSeconds: 0 });

  const { readState } = await import('../src/state.mjs');
  const saved = await readState({ QUEUE_REPO: dir });
  assert.equal(saved.offset, 1);
  assert.ok(saved.seen.includes('u:1'), saved.seen.join(','));
  assert.ok(saved.seen.includes('m:4242:1'));

  // the same update delivered again must not run twice
  const again = createBridge({
    values: { TELEGRAM_CHAT_ID: '4242', AGENT_REPO: dir, QUEUE_REPO: dir, QUEUE_FILE: 'QUEUE.md' },
    telegram: fakeTelegram([first]),
    llm: null,
    git: null,
    source: null,
    log: () => {},
    state: { seen: saved.seen },
  });
  const before = again.ctx.telegram.sent.length;
  assert.equal((await again.poll({ timeoutSeconds: 0 })).handled, 0, 'nothing handled the second time');
  assert.equal(again.ctx.telegram.sent.length, before, 'and nothing said');
});


test('a long run sends a heartbeat while it works', async () => {
  const telegram = fakeTelegram([message('start next')]);
  const bridge = createBridge({
    values: {
      TELEGRAM_CHAT_ID: '4242',
      AGENT_REPO: '/tmp/none',
      QUEUE_FILE: 'QUEUE.md',
      HEARTBEAT_MINUTES: '0.002',
    },
    telegram,
    llm: null,
    git: null,
    source: null,
    log: () => {},
  });
  bridge.handle = (text) =>
    text === 'start next'
      ? new Promise((resolve) => setTimeout(() => resolve('Finished: slow task'), 400))
      : Promise.resolve('');

  const before = telegram.sent.length;
  await bridge.poll({ timeoutSeconds: 0 });
  await new Promise((resolve) => setTimeout(resolve, 460));
  const sent = telegram.sent.slice(before);
  assert.ok(sent.some((m) => /On it: start next/.test(m)));
  assert.ok(
    sent.some((m) => /Still working: start next/.test(m)),
    'the heartbeat interval comes from the bridge .env values',
  );
  assert.ok(sent.some((m) => m.startsWith('Finished: slow task')), 'the result still arrives');
});

test('HEARTBEAT_MINUTES is read from values, and 0 turns it off', async () => {
  const { heartbeatIntervalMs } = await import('../src/runs.mjs');
  assert.equal(heartbeatIntervalMs({ HEARTBEAT_MINUTES: '2' }), 120_000);
  assert.equal(heartbeatIntervalMs({ HEARTBEAT_MINUTES: '0' }), 0);
  assert.equal(heartbeatIntervalMs({ HEARTBEAT_MINUTES: 'off' }), 0);
  assert.equal(heartbeatIntervalMs({}), 5 * 60_000);
});


test('a dropped network is retried until Telegram answers again', async () => {
  const { retryDelayMs } = await import('../src/bridge.mjs');
  assert.equal(retryDelayMs(1), 1000);
  assert.equal(retryDelayMs(3), 4000);
  assert.equal(retryDelayMs(20), 15_000);

  let polls = 0;
  const logs = [];
  const waits = [];
  const telegram = {
    sent: [],
    async send(text) {
      this.sent.push(text);
      return { ok: true };
    },
    async updates() {
      polls += 1;
      if (polls < 3) return { ok: false, error: 'network down', updates: [], offset: 0 };
      return { ok: true, updates: [], offset: 0 };
    },
  };
  const bridge = createBridge({
    values: { TELEGRAM_CHAT_ID: '4242', AGENT_REPO: '/tmp/none', QUEUE_FILE: 'QUEUE.md' },
    telegram,
    llm: null,
    git: null,
    source: null,
    log: (line) => logs.push(line),
  });
  let hubClosed = false;
  bridge.ctx.hubClient = {
    isOpen: () => false,
    close() { hubClosed = true; },
  };
  await bridge.run({
    sleep: async (ms) => {
      waits.push(ms);
    },
    shouldStop: () => polls >= 3 && waits.length >= 2,
  });
  assert.deepEqual(waits, [1000, 2000]);
  assert.ok(logs.some((line) => /telegram reconnected/.test(line)));
  assert.ok(logs.some((line) => /hub socket was dead/.test(line)));
  assert.equal(bridge.ctx.hubClient, null);
  assert.equal(hubClosed, true);
});

test('a shutdown tells the chat and clears the running marker', async () => {
  const { installShutdown } = await import('../src/bridge.mjs');
  const telegram = fakeTelegram([]);
  const state = { running: 'a task', childKill: () => {} };
  const exits = [];
  const stop = installShutdown({ bridge: { values: {}, state }, telegram, exit: (code) => exits.push(code), log: () => {} });
  await stop('SIGTERM');
  assert.match(telegram.sent.at(-1), /Going down \(SIGTERM\)/);
  assert.equal(state.running, '');
  assert.equal(state.childKill, null);
  assert.deepEqual(exits, [0]);
});

test('a reply Telegram refuses is queued and sent when it answers again', async () => {
  const { mkdtemp } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-outbox-'));
  let fail = true;
  const sent = [];
  const telegram = {
    async send(text) {
      if (fail) return { ok: false, error: 'Bad Gateway' };
      sent.push(text);
      return { ok: true, result: { message_id: 1 } };
    },
  };
  const bridge = createBridge({
    values: { TELEGRAM_CHAT_ID: '4242', AGENT_REPO: dir, QUEUE_REPO: dir, QUEUE_FILE: 'QUEUE.md' },
    telegram,
    llm: null,
    git: null,
    source: null,
    log: () => {},
  });
  await bridge.sendText('the answer');
  assert.equal(bridge.state.outbox.length, 1, 'the undelivered reply is kept');
  fail = false;
  await bridge.flushOutbox();
  assert.equal(sent.length, 1);
  assert.match(sent[0], /^the answer\n\ntoday usage: 0 in \/ 0 out · \$0\.0000$/);
  assert.equal(bridge.state.outbox.length, 0);
});

test('a long undelivered reply is kept whole in the outbox', async () => {
  const { mkdtemp } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-outbox-long-'));
  const long = `Long reply: ${'abcdefghij'.repeat(5000)}: end`;
  const bridge = createBridge({
    values: { TELEGRAM_CHAT_ID: '4242', AGENT_REPO: dir, QUEUE_REPO: dir, QUEUE_FILE: 'QUEUE.md' },
    telegram: { async send() { return { ok: false, error: 'Bad Gateway' }; } },
    llm: null,
    git: null,
    source: null,
    log: () => {},
  });
  await bridge.sendText(long, { footer: false });
  const { readState } = await import('../src/state.mjs');
  assert.equal((await readState({ QUEUE_REPO: dir })).outbox[0].text, long, 'the queued reply is not truncated');
});

test('a chat that ends with "Stopped before answering." keeps the message for retry', async () => {
  const { mkdtemp, mkdir } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-failed-reply-'));
  await mkdir(join(dir, '.git'));
  const sent = [];
  const telegram = {
    async send(text) {
      sent.push(text);
      return { ok: true, result: { message_id: 1 } };
    },
    async typing() {
      return { ok: true };
    },
    async react() {
      return { ok: true };
    },
  };
  const bridge = createBridge({
    values: { TELEGRAM_CHAT_ID: '4242', AGENT_REPO: dir, QUEUE_REPO: dir, QUEUE_FILE: 'QUEUE.md', AGENT_CLI: 'hermes' },
    telegram,
    llm: null,
    git: null,
    source: null,
    log: () => {},
  });
  const waitFor = async (pattern) => {
    for (let i = 0; i < 200 && !sent.some((m) => pattern.test(m)); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  bridge.ctx.runCline = async () => ({ ok: false, exitCode: 1, output: '' });
  await bridge.dispatchUpdate(message('fix the parser'));
  await waitFor(/Stopped before answering\./);
  assert.ok(sent.some((m) => /Stopped before answering\. Send \/retry or send that again\./.test(m)), 'the failure message is not a dead end');
  const { readState } = await import('../src/state.mjs');
  let saved = await readState({ QUEUE_REPO: dir });
  for (let i = 0; i < 100 && saved.lastFailed?.text !== 'fix the parser'; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    saved = await readState({ QUEUE_REPO: dir });
  }
  assert.equal(saved.lastFailed?.text, 'fix the parser', 'the failed message is kept for /retry');

  bridge.ctx.runCline = async () => ({
    ok: true,
    exitCode: 0,
    output: [
      JSON.stringify({ type: 'system', subtype: 'init' }),
      JSON.stringify({ type: 'text', text: 'Fixed it.' }),
      JSON.stringify({ type: 'result', text: 'Fixed it.', tokens: { input: 10, output: 2 } }),
    ].join('\n'),
  });
  await bridge.dispatchUpdate(message('all good now?'));
  await waitFor(/Fixed it\./);
  let after = await readState({ QUEUE_REPO: dir });
  for (let i = 0; i < 100 && after.lastFailed !== null; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    after = await readState({ QUEUE_REPO: dir });
  }
  assert.equal(after.lastFailed, null, 'a real answer clears the failed request');
});

test('a long message that fails is kept whole for retry', async () => {
  const { mkdtemp } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-failed-long-'));
  const long = `Long request: ${'abcdefghij'.repeat(5000)}: end`;
  const bridge = createBridge({
    values: { TELEGRAM_CHAT_ID: '4242', AGENT_REPO: dir, QUEUE_REPO: dir, QUEUE_FILE: 'QUEUE.md' },
    telegram: { async send() { return { ok: true }; }, async typing() { return { ok: true }; } },
    llm: null,
    git: null,
    source: null,
    log: () => {},
  });
  bridge.handle = async () => { throw new Error('boom'); };
  await bridge.dispatchUpdate(message(long));
  const { readState } = await import('../src/state.mjs');
  const saved = await readState({ QUEUE_REPO: dir });
  assert.equal(saved.lastFailed.text, long, 'the whole failed message is kept for retry');
  assert.equal(saved.inbox.length, 0);
});

test('a photo sent to the bot is downloaded and attached to the turn', async () => {
  const { mkdtemp } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-inbound-'));
  const sent = [];
  const captured = [];
  const telegram = {
    async send(text) {
      sent.push(text);
      return { ok: true, result: { message_id: 1 } };
    },
    async react() {
      return { ok: true };
    },
    async typing() {
      return { ok: true };
    },
    async downloadFile() {
      return { ok: true, content: Buffer.from('fake-jpeg'), filename: 'photo.jpg' };
    },
  };
  const bridge = createBridge({
    values: { TELEGRAM_CHAT_ID: '4242', AGENT_REPO: dir, QUEUE_REPO: dir, QUEUE_FILE: 'QUEUE.md' },
    telegram,
    llm: null,
    git: null,
    source: null,
    log: () => {},
  });
  bridge.handle = async (text, opts) => {
    captured.push({ text, opts });
    return 'looked at it';
  };
  const handled = await bridge.dispatchUpdate({
    update_id: 5,
    message: {
      message_id: 6,
      chat: { id: 4242, type: 'private' },
      caption: 'what is this?',
      photo: [{ file_id: 'big' }],
    },
  });
  assert.equal(handled, true);
  assert.match(captured[0].text, /^what is this\?/);
  assert.match(captured[0].text, /saved at/);
  assert.match(captured[0].opts.attachments.userImages[0], /^data:image\/jpeg;base64,/);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /^looked at it\n\ntoday usage: 0 in \/ 0 out · \$0\.0000$/);
});

test('a reply to an earlier message answers under that message', async () => {
  const calls = [];
  let capturedOpts = null;
  const telegram = {
    async send(text, opts = {}) {
      calls.push({ text, replyTo: Number(opts.replyTo) || 0 });
      return { ok: true, result: { message_id: calls.length } };
    },
    async typing() {
      return { ok: true };
    },
  };
  const bridge = createBridge({
    values: { TELEGRAM_CHAT_ID: '4242', AGENT_REPO: '/tmp/none', QUEUE_FILE: 'QUEUE.md' },
    telegram,
    llm: null,
    git: null,
    source: null,
    log: () => {},
  });
  bridge.handle = async (text, opts) => {
    capturedOpts = opts;
    return 'here you go';
  };
  await bridge.dispatchUpdate({
    update_id: 20,
    message: {
      message_id: 21,
      chat: { id: 4242, type: 'private' },
      text: 'and this?',
      date: 1,
      reply_to_message: { message_id: 42, chat: { id: 4242, type: 'private' }, text: 'the original' },
    },
  });
  assert.equal(capturedOpts.messageId, 21);
  assert.equal(capturedOpts.replyTo, 42);
  assert.equal(calls.at(-1).replyTo, 42);
});

test('a plain message still answers under itself', async () => {
  const calls = [];
  const telegram = {
    async send(text, opts = {}) {
      calls.push({ text, replyTo: Number(opts.replyTo) || 0 });
      return { ok: true, result: { message_id: calls.length } };
    },
    async typing() {
      return { ok: true };
    },
  };
  const bridge = createBridge({
    values: { TELEGRAM_CHAT_ID: '4242', AGENT_REPO: '/tmp/none', QUEUE_FILE: 'QUEUE.md' },
    telegram,
    llm: null,
    git: null,
    source: null,
    log: () => {},
  });
  bridge.handle = async () => 'ok';
  await bridge.dispatchUpdate({
    update_id: 30,
    message: { message_id: 31, chat: { id: 4242, type: 'private' }, text: 'status', date: 1 },
  });
  assert.equal(calls.at(-1).replyTo, 31);
});

test('messages that arrive while work runs wait in the queue and none are lost', async () => {
  const { mkdtemp } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-msgqueue-'));
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const sent = [];
  const handled = [];
  const telegram = {
    async send(text, opts = {}) {
      sent.push({ text, replyTo: Number(opts.replyTo) || 0 });
      return { ok: true };
    },
    async typing() { return { ok: true }; },
  };
  const bridge = createBridge({
    values: { TELEGRAM_CHAT_ID: '4242', AGENT_REPO: dir, QUEUE_REPO: dir, QUEUE_FILE: 'QUEUE.md' },
    telegram,
    llm: null,
    git: null,
    source: null,
    log: () => {},
  });
  bridge.handle = async (text) => {
    handled.push(text);
    if (text === 'start next') {
      await gate;
      return 'Finished: task';
    }
    return `Answered: ${text}`;
  };

  await bridge.dispatchUpdate(message('start next'));
  for (let i = 0; i < 50 && !handled.includes('start next'); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  const first = message('first follow-up');
  const second = message('second follow-up');
  await bridge.dispatchUpdate(first);
  await bridge.dispatchUpdate(second);

  assert.deepEqual(handled, ['start next'], 'later messages wait for the running task');
  assert.equal(bridge.state.inbox.length, 2, 'both messages are kept in the durable queue');
  const { readState } = await import('../src/state.mjs');
  const saved = await readState({ QUEUE_REPO: dir });
  assert.deepEqual(saved.inbox.map((item) => item.text), ['first follow-up', 'second follow-up'], 'queued messages survive a restart');
  assert.equal(sent.filter((item) => item.text.startsWith('Queued.')).length, 2);

  release();
  for (let i = 0; i < 200 && !(handled.length >= 3 && sent.some((item) => item.text.startsWith('Answered: second follow-up'))); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.deepEqual(handled, ['start next', 'first follow-up', 'second follow-up'], 'every message runs, in order');
  assert.ok(sent.some((item) => item.text.startsWith('Answered: first follow-up') && item.replyTo === first.message.message_id));
  assert.ok(sent.some((item) => item.text.startsWith('Answered: second follow-up') && item.replyTo === second.message.message_id));
  assert.equal(bridge.state.inbox.length, 0);
});

test('messages queued while work runs are replayed after a restart in order', async () => {
  const { mkdtemp } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-msgqueue-restart-'));
  const values = { TELEGRAM_CHAT_ID: '4242', AGENT_REPO: dir, QUEUE_REPO: dir, QUEUE_FILE: 'QUEUE.md' };
  const firstBridge = createBridge({
    values,
    telegram: { async send() { return { ok: true }; }, async typing() { return { ok: true }; } },
    llm: null,
    git: null,
    source: null,
    log: () => {},
  });
  firstBridge.handle = (text) => (text === 'start next' ? new Promise(() => {}) : Promise.resolve('ok'));
  await firstBridge.dispatchUpdate(message('start next'));
  await firstBridge.dispatchUpdate(message('queued one'));
  await firstBridge.dispatchUpdate(message('queued two'));
  const { readState } = await import('../src/state.mjs');
  assert.deepEqual(
    (await readState({ QUEUE_REPO: dir })).inbox.map((item) => item.text),
    ['queued one', 'queued two'],
  );

  const sent = [];
  const handled = [];
  let polls = 0;
  const secondBridge = createBridge({
    values,
    telegram: {
      async send(text) {
        sent.push(text);
        return { ok: true };
      },
      async updates() {
        polls += 1;
        return { ok: true, updates: [], offset: 0 };
      },
    },
    llm: null,
    git: null,
    source: null,
    log: () => {},
  });
  secondBridge.handle = async (text) => {
    handled.push(text);
    return `Answered: ${text}`;
  };
  await secondBridge.run({ shouldStop: () => polls >= 1 });
  for (let i = 0; i < 200 && !(handled.length >= 2 && sent.some((text) => text.startsWith('Answered: queued two'))); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.deepEqual(handled, ['queued one', 'queued two'], 'the saved queue is worked after the restart, in order');
  assert.ok(sent.some((text) => text.startsWith('Answered: queued one')));
  assert.ok(sent.some((text) => text.startsWith('Answered: queued two')));
});

test('a long queued message is kept whole, in FIFO order, through a restart', async () => {
  const { mkdtemp } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-longmsg-'));
  const values = { TELEGRAM_CHAT_ID: '4242', AGENT_REPO: dir, QUEUE_REPO: dir, QUEUE_FILE: 'QUEUE.md' };
  const longText = `Long request: ${'abcdefghij'.repeat(5000)}: end`;
  const firstBridge = createBridge({
    values,
    telegram: { async send() { return { ok: true }; }, async typing() { return { ok: true }; } },
    llm: null,
    git: null,
    source: null,
    log: () => {},
  });
  firstBridge.handle = (text) => (text === 'start next' ? new Promise(() => {}) : Promise.resolve('ok'));
  await firstBridge.dispatchUpdate(message('start next'));
  const longUpdate = message(longText);
  await firstBridge.dispatchUpdate(longUpdate);
  await firstBridge.dispatchUpdate(message('after the long one'));
  const { readState } = await import('../src/state.mjs');
  const saved = await readState({ QUEUE_REPO: dir });
  assert.equal(saved.inbox[0].text, longText, 'the full long message is on disk, not truncated');
  assert.deepEqual(saved.inbox.map((item) => item.text), [longText, 'after the long one']);

  const handled = [];
  let polls = 0;
  const secondBridge = createBridge({
    values,
    telegram: {
      async send() { return { ok: true }; },
      async updates() {
        polls += 1;
        return { ok: true, updates: [], offset: 0 };
      },
    },
    llm: null,
    git: null,
    source: null,
    log: () => {},
  });
  secondBridge.handle = async (text) => {
    handled.push(text);
    return 'ok';
  };
  await secondBridge.run({ shouldStop: () => polls >= 1 });
  for (let i = 0; i < 100 && handled.length < 2; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(handled[0], longText, 'the long message reaches the handler whole');
  assert.equal(handled[1], 'after the long one', 'the next message still runs after it');
});

test('a whole poll batch is queued in order, including a long message, and none is lost', async () => {
  const { mkdtemp } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-batch-fifo-'));
  const longText = `Long request: ${'abcdefghij'.repeat(5000)}: end`;
  const batch = [message('start next'), message(longText), message('third'), message('fourth')];
  const handled = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let polls = 0;
  const bridge = createBridge({
    values: { TELEGRAM_CHAT_ID: '4242', AGENT_REPO: dir, QUEUE_REPO: dir, QUEUE_FILE: 'QUEUE.md' },
    telegram: {
      async send() { return { ok: true }; },
      async typing() { return { ok: true }; },
      async updates({ offset }) {
        polls += 1;
        return polls === 1
          ? { ok: true, updates: batch, offset: batch.length + 1 }
          : { ok: true, updates: [], offset };
      },
    },
    llm: null,
    git: null,
    source: null,
    log: () => {},
  });
  bridge.handle = async (text) => {
    handled.push(text);
    if (text === 'start next') await gate;
    return `Answered: ${text.slice(0, 20)}`;
  };

  await bridge.poll({ timeoutSeconds: 0 });
  assert.deepEqual(handled, ['start next'], 'the first message starts before the rest of the batch');
  assert.deepEqual(bridge.state.inbox.map((item) => item.text), [longText, 'third', 'fourth'], 'the rest of the batch is saved in order');
  const { readState } = await import('../src/state.mjs');
  assert.equal((await readState({ QUEUE_REPO: dir })).inbox[0].text, longText, 'the long queued message is whole on disk');

  release();
  for (let i = 0; i < 200 && handled.length < 4; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.deepEqual(handled, ['start next', longText, 'third', 'fourth'], 'every message in the batch runs in FIFO order');
  assert.equal(bridge.state.inbox.length, 0);
});

test('a failed dispatch does not advance the offset past unqueued messages', async () => {
  const { mkdtemp } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-batch-retry-'));
  const updates = [message('one'), message('two'), message('three')];
  const handled = [];
  const telegram = {
    async send() { return { ok: true }; },
    async updates({ offset }) {
      return offset >= updates.length + 1
        ? { ok: true, updates: [], offset }
        : { ok: true, updates, offset: updates.length + 1 };
    },
  };
  const bridge = createBridge({
    values: { TELEGRAM_CHAT_ID: '4242', AGENT_REPO: dir, QUEUE_REPO: dir, QUEUE_FILE: 'QUEUE.md' },
    telegram,
    llm: null,
    git: null,
    source: null,
    log: () => {},
  });
  bridge.handle = async (text) => {
    handled.push(text);
    return `Answered: ${text}`;
  };
  const original = bridge.dispatchUpdate.bind(bridge);
  let failOnce = true;
  bridge.dispatchUpdate = async (update, opts) => {
    if (failOnce && update.message?.text === 'two') {
      failOnce = false;
      throw new Error('disk full');
    }
    return original(update, opts);
  };

  await bridge.poll({ timeoutSeconds: 0 });
  assert.ok(!bridge.state.offset, 'the offset stays put when a message in the batch could not be queued');
  assert.deepEqual(handled, ['one']);

  await bridge.poll({ timeoutSeconds: 0 });
  assert.equal(bridge.state.offset, updates.length + 1, 'the next poll catches up once the batch is safe');
  assert.deepEqual(handled, ['one', 'two', 'three'], 'no message is lost and none runs twice');
  assert.equal(bridge.state.inbox.length, 0);
});
