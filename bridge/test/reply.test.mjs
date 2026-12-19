import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { agentSpeech } from '../src/cline.mjs';
import { runOneOff } from '../src/runs.mjs';
import { markdownToHtml, splitForTelegram } from '../src/telegram.mjs';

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
  const shown = `${long}\n\ntoday usage: 0 in / 0 out · $0.0000`;
  const chunks = splitForTelegram(shown);
  assert.ok(chunks.length > 1, 'the answer needs more than one message');
  assert.deepEqual(sent, chunks);
  assert.equal(edits.length, 0, 'a fresh answer is sent directly; no bubble had to be edited');
  assert.equal(sent.join(' ').replace(/\s+/g, ' '), shown.replace(/\s+/g, ' '));
});

test('Markdown becomes Telegram HTML, with code left literal', () => {
  const html = markdownToHtml('**bold** and `a_b_c` and [docs](https://example.com)\n\n```js\nconst x = 1 < 2;\n```');
  assert.match(html, /<b>bold<\/b>/);
  assert.match(html, /<code>a_b_c<\/code>/);
  assert.match(html, /<a href="https:\/\/example.com">docs<\/a>/);
  assert.match(html, /<pre><code class="language-js">const x = 1 &lt; 2;<\/code><\/pre>/);
});

test('a code fence that crosses a chunk boundary is closed and reopened', () => {
  const block = ['```js', ...Array.from({ length: 400 }, (_, i) => `const line${i} = ${i};`), '```'].join('\n');
  const chunks = splitForTelegram(block, 1200);
  assert.ok(chunks.length > 1);
  for (const chunk of chunks) {
    assert.equal((chunk.match(/```/g) ?? []).length % 2, 0, 'every chunk has balanced fences');
  }
  const html = chunks.map(markdownToHtml).join('\n');
  assert.match(html, /<pre><code class="language-js">/);
});
