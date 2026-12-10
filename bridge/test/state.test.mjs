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

test('a missing or corrupt file is a clean start', async () => {
  assert.deepEqual(await readState({ QUEUE_REPO: '/nope/nowhere' }), {
    ok: true,
    offset: 0,
    seen: [],
    chat: [],
    sessions: {},
    active: null,
  });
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
    active: { chatId: '4242', kind: 'task', text: '  fix the login  ', extra: 'no' },
  });
  const back = await readState(values);
  assert.equal(back.offset, 17);
  assert.deepEqual(back.seen, ['u:15', 'u:16', 'u:17']);
  assert.deepEqual(back.chat, [
    { role: 'user', text: 'what is waiting?' },
    { role: 'assistant', text: 'Fix login is still approved.' },
  ]);
  assert.deepEqual(back.sessions, { 4242: 'sess-a' });
  assert.deepEqual(back.active, { chatId: '4242', kind: 'task', text: 'fix the login' });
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
