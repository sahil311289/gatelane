import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createTelegram, markdownToHtml, readCallback, readMessage } from '../src/telegram.mjs';

function json(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) };
}

test('a 502 is retried and the reply still arrives', async () => {
  const slept = [];
  let attempts = 0;
  const telegram = createTelegram({
    token: '1:abc',
    chatId: '42',
    sleep: async (ms) => slept.push(ms),
    fetchImpl: async () => {
      attempts += 1;
      if (attempts === 1) return json({ ok: false, description: 'Bad Gateway' }, 502);
      return json({ ok: true, result: { message_id: 7 } });
    },
  });
  const sent = await telegram.send('hello');
  assert.equal(sent.ok, true);
  assert.equal(sent.result.message_id, 7);
  assert.equal(attempts, 2);
  assert.deepEqual(slept, [500]);
});

test('a markup rejection falls back to plain text for that chunk', async () => {
  const calls = [];
  const telegram = createTelegram({
    token: '1:abc',
    chatId: '42',
    fetchImpl: async (url, options) => {
      const body = JSON.parse(options.body);
      calls.push(body);
      if (body.parse_mode) return json({ ok: false, description: 'Bad Request: can\'t parse entities' }, 400);
      return json({ ok: true, result: { message_id: 3 } });
    },
  });
  const sent = await telegram.send('**bold**');
  assert.equal(sent.ok, true);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].parse_mode, 'HTML');
  assert.equal(calls[1].parse_mode, undefined);
  assert.equal(calls[1].text, '**bold**');
});

test('an edit that changes nothing is a success', async () => {
  const telegram = createTelegram({
    token: '1:abc',
    chatId: '42',
    fetchImpl: async () => json({ ok: false, description: 'Bad Request: message is not modified' }, 400),
  });
  const result = await telegram.edit(3, 'same');
  assert.equal(result.ok, true);
});

test('a reply is threaded under the message that asked for it', async () => {
  const calls = [];
  const telegram = createTelegram({
    token: '1:abc',
    chatId: '42',
    fetchImpl: async (url, options) => {
      calls.push(JSON.parse(options.body));
      return json({ ok: true, result: { message_id: 1 } });
    },
  });
  await telegram.send('answer', { replyTo: 99 });
  assert.equal(calls[0].reply_to_message_id, 99);
  assert.equal(calls[0].allow_sending_without_reply, true);
});

test('a photo, document and voice note are described for the bridge', () => {
  const photo = readMessage({
    update_id: 1,
    message: {
      message_id: 5,
      chat: { id: 42 },
      caption: 'look',
      photo: [{ file_id: 'small' }, { file_id: 'big', width: 10, height: 20 }],
    },
  });
  assert.equal(photo.text, 'look');
  assert.equal(photo.hasMedia, true);
  assert.equal(photo.photo.fileId, 'big');

  const doc = readMessage({
    update_id: 2,
    message: { message_id: 6, chat: { id: 42 }, document: { file_id: 'd1', file_name: 'notes.txt' } },
  });
  assert.equal(doc.document.filename, 'notes.txt');
  assert.equal(doc.hasMedia, true);

  const voice = readMessage({
    update_id: 3,
    message: { message_id: 7, chat: { id: 42 }, voice: { file_id: 'v1' } },
  });
  assert.equal(voice.voice.fileId, 'v1');
});

test('an inline button press is reduced to its callback data', () => {
  const cb = readCallback({
    update_id: 4,
    callback_query: {
      id: 'q1',
      data: 'ship',
      from: { id: 1 },
      message: { message_id: 9, chat: { id: 42 } },
    },
  });
  assert.deepEqual(cb, { id: 'q1', chatId: '42', messageId: 9, fromId: '1', data: 'ship' });
});

test('a file can be downloaded from Telegram', async () => {
  const seen = [];
  const telegram = createTelegram({
    token: '1:abc',
    chatId: '42',
    fetchImpl: async (url) => {
      seen.push(String(url));
      if (String(url).endsWith('/getFile')) return json({ ok: true, result: { file_path: 'photos/p.jpg' } });
      return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer };
    },
  });
  const file = await telegram.downloadFile('f1');
  assert.equal(file.ok, true);
  assert.equal(file.filename, 'p.jpg');
  assert.equal(file.content.length, 3);
  assert.ok(seen[1].includes('/file/bot1:abc/photos/p.jpg'));
});

test('a 409 poll conflict is marked so the bridge can say why', async () => {
  const telegram = createTelegram({
    token: '1:abc',
    chatId: '42',
    fetchImpl: async () => json({ ok: false, description: 'Conflict: terminated by other getUpdates request' }, 409),
  });
  const result = await telegram.updates({ offset: 0, timeoutSeconds: 0 });
  assert.equal(result.ok, false);
  assert.equal(result.conflict, true);
});

test('markdown headings and quotes become Telegram HTML', () => {
  const html = markdownToHtml('# Title\n> note\n**x**');
  assert.match(html, /<b>Title<\/b>/);
  assert.match(html, /<blockquote>note<\/blockquote>/);
});
