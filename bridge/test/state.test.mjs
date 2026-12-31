import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  alreadyHandled,
  messageKeys,
  readState,
  remember,
  saveState,
  statePath,
} from '../src/state.mjs';

const update = (id, messageId = id, chat = 42) => ({
  update_id: id,
  message: { message_id: messageId, chat: { id: chat }, text: 'hi' },
});

test('state lives under the queue repo', () => {
  assert.equal(statePath({ QUEUE_REPO: '/q', AGENT_REPO: '/w' }), '/q/.gatelane/state.json');
  assert.equal(statePath({ QUEUE_REPO: '', AGENT_REPO: '/w' }), '/w/.gatelane/state.json');
  assert.equal(statePath({}), '');
});

test('hermes chat session names survive a save and reject malformed entries', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-state-'));
  const values = { QUEUE_REPO: dir };
  await saveState(values, {
    hermesSessions: {
      42: { name: 'gatelane-abc-1', signature: 'openrouter|m|high|false|false|basic|v5' },
      7: 'gatelane-old',
      bad: { name: '' },
    },
  });
  const state = await readState(values);
  assert.deepEqual(state.hermesSessions, {
    42: { name: 'gatelane-abc-1', signature: 'openrouter|m|high|false|false|basic|v5' },
    7: { name: 'gatelane-old', signature: '' },
  });
});

test('a missing or corrupt file is a clean start', async () => {
  assert.deepEqual(await readState({ QUEUE_REPO: '/nope/nowhere' }), {
    ok: true,
    offset: 0,
    seen: [],
    chat: [],
    sessions: {},
    hermesSessions: {},
    sessionSignatures: {},
    sessionTurns: {},
    sessionUsage: {},
    taskUsage: null,
    inbox: [],
    outbox: [],
    lastResume: null,
    lastFailed: null,
    active: null,
    progress: null,
    cleanStop: false,
    voiceReply: null,
  });
});

test('the voice reply toggle survives a save and reload', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-state-voice-'));
  const values = { QUEUE_REPO: dir };
  await saveState(values, { voiceReply: true });
  assert.equal((await readState(values)).voiceReply, true);
  await saveState(values, { voiceReply: false });
  assert.equal((await readState(values)).voiceReply, false);
});

test('a long active turn and failed request are kept whole across a save', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-state-long-'));
  const values = { QUEUE_REPO: dir };
  const long = `Long request: ${'abcdefghij'.repeat(5000)}: end`;
  await saveState(values, {
    active: { chatId: '4242', kind: 'chat', text: long },
    lastFailed: { chatId: '4242', text: long },
  });
  const back = await readState(values);
  assert.equal(back.active.text, long, 'the whole active request survives a restart');
  assert.equal(back.lastFailed.text, long, 'the whole failed request is kept for retry');
});

test('the offset and seen list survive a save', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-state-'));
  const values = { QUEUE_REPO: dir };
  await saveState(values, {
    offset: 17,
    seen: ['u:15', 'u:16', 'u:17'],
    chat: [
      { role: 'user', text: 'what is waiting?' },
      { role: 'nope', text: 'drop me' },
      { role: 'assistant', text: 'Fix login is still approved.' },
    ],
    sessions: { '4242': 'sess-a', '': 'drop', '99': '' },
    sessionSignatures: { '4242': 'openrouter|model|high|v2' },
    sessionTurns: { '4242': 7, 'bad': -1 },
    sessionUsage: {
      '4242': {
        lastInputTokens: 1200.4,
        maxInputTokens: 5000,
        totalInputTokens: 9000,
        totalOutputTokens: 300,
        reasoningTokens: 120,
        calls: 3,
        updatedAt: '2026-12-16T00:00:00.000Z',
      },
    },
    taskUsage: {
      date: '2026-12-16',
      tasks: 2,
      inputTokens: 7000,
      outputTokens: 400,
      reasoningTokens: 80,
      peakInputTokens: 4000,
      cost: 0.012,
    },
    outbox: [{ chatId: '4242', text: 'queued reply', at: 1 }],
    lastResume: { fingerprint: 'f1', at: 123 },
    lastFailed: { chatId: '4242', text: 'fix the login' },
    active: { chatId: '4242', kind: 'task', text: '  fix the login  ', extra: 'no' },
    progress: {
      kind: 'task',
      chatId: '4242',
      bubbleId: 77,
      title: '  Fix the export  ',
      stepCount: 3,
      step: 'Step 3: editing src/export.js',
      text: 'adding tests',
      startedAt: 1700000000000,
      extra: 'no',
    },
  });
  const back = await readState(values);
  assert.equal(back.offset, 17);
  assert.deepEqual(back.seen, ['u:15', 'u:16', 'u:17']);
  assert.deepEqual(back.chat, [
    { role: 'user', text: 'what is waiting?' },
    { role: 'assistant', text: 'Fix login is still approved.' },
  ]);
  assert.deepEqual(back.sessions, { 4242: 'sess-a' });
  assert.deepEqual(back.sessionSignatures, { 4242: 'openrouter|model|high|v2' });
  assert.deepEqual(back.sessionTurns, { 4242: 7 }, 'turn counts survive a restart');
  assert.equal(back.sessionUsage['4242'].maxInputTokens, 5000);
  assert.equal(back.sessionUsage['4242'].totalInputTokens, 9000);
  assert.equal(back.sessionUsage['4242'].reasoningTokens, 120);
  assert.equal(back.taskUsage.tasks, 2);
  assert.equal(back.taskUsage.inputTokens, 7000);
  assert.deepEqual(back.lastResume, { fingerprint: 'f1', at: 123 });
  assert.deepEqual(back.lastFailed, { chatId: '4242', text: 'fix the login' });
  assert.deepEqual(back.outbox, [{ chatId: '4242', text: 'queued reply', at: 1 }], 'a queued reply survives a restart');
  assert.deepEqual(back.active, { chatId: '4242', kind: 'task', text: 'fix the login' });
  assert.deepEqual(back.progress, {
    kind: 'task',
    chatId: '4242',
    bubbleId: 77,
    title: 'Fix the export',
    stepCount: 3,
    step: 'Step 3: editing src/export.js',
    text: 'adding tests',
    startedAt: 1700000000000,
  });
});

test('a live progress record survives a save, and junk becomes empty', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-state-progress-'));
  const values = { QUEUE_REPO: dir };
  await saveState(values, {
    progress: { kind: 'chat', bubbleId: 'not-a-number', step: '   ', text: '' },
  });
  assert.equal((await readState(values)).progress, null);
  await saveState(values, {
    progress: { kind: 'chat', chatId: 42, bubbleId: 9, step: 'Step 2: running npm test', stepCount: 2, startedAt: 5 },
  });
  assert.deepEqual((await readState(values)).progress, {
    kind: 'chat',
    chatId: '42',
    bubbleId: 9,
    title: '',
    stepCount: 2,
    step: 'Step 2: running npm test',
    text: '',
    startedAt: 5,
  });
});

test('a message is remembered by update id and chat+message id', () => {
  assert.deepEqual(messageKeys(update(9)), ['u:9', 'm:42:9']);
  const seen = remember([], update(9));
  assert.ok(alreadyHandled(seen, update(9)));
  // the same message resent with a new update id is still the same message
  assert.ok(alreadyHandled(seen, update(99, 9)));
  assert.ok(!alreadyHandled(seen, update(10, 10)));
});

test('the seen list stays bounded', () => {
  let seen = [];
  for (let i = 0; i < 500; i += 1) seen = remember(seen, update(i), { limit: 200 });
  assert.equal(seen.length, 200);
  assert.ok(alreadyHandled(seen, update(499)));
  assert.ok(!alreadyHandled(seen, update(1)));
});
