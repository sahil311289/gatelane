import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { agentSpeech } from '../src/cline.mjs';
import { runOneOff } from '../src/runs.mjs';
import { chunkText } from '../src/telegram.mjs';

// 5,000 characters of words, the kind of long answer a run used to lose.
const long = Array.from({ length: 700 }, (_, i) => `word${i}`).join(' ');

test('a long answer is kept whole, not cut with a marker', () => {
  const speech = agentSpeech(long);
  assert.equal(speech, long);
  assert.doesNotMatch(speech, /logs has the rest/);
});

test('a long answer reaches the chat in as many messages as it needs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-long-'));
  const sent = [];
  const edits = [];
  const ctx = {
    chatId: '42',
    values: { TELEGRAM_CHAT_ID: '42', AGENT_REPO: dir, QUEUE_REPO: dir },
    state: {},
    runCline: async () => ({ ok: true, output: long, exitCode: 0 }),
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
  };
  const result = await runOneOff({ ctx, text: 'show me everything' });
  assert.equal(await result.follow(), '');
  const chunks = chunkText(long);
  assert.ok(chunks.length > 1, 'the answer needs more than one message');
  assert.deepEqual(sent, chunks);
  assert.equal(edits.at(-1).text, chunks[0]);
  assert.equal(sent.join(' ').replace(/\s+/g, ' '), long);
});
