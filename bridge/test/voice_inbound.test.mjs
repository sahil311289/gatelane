import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createBridge } from '../src/bridge.mjs';

function fakeTelegram(sent) {
  return {
    async send(text) {
      sent.push(text);
      return { ok: true, result: { message_id: 11 } };
    },
    async react() {
      return { ok: true };
    },
    async typing() {
      return { ok: true };
    },
    async downloadFile() {
      return { ok: true, content: Buffer.from('fake-ogg'), filename: 'voice.ogg' };
    },
  };
}

test('a transcribed voice note becomes the command text', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-voice-inbound-'));
  const captured = [];
  const heardPaths = [];
  const sent = [];
  const bridge = createBridge({
    values: {
      TELEGRAM_CHAT_ID: '4242',
      AGENT_REPO: dir,
      QUEUE_REPO: dir,
      QUEUE_FILE: 'QUEUE.md',
    },
    telegram: fakeTelegram(sent),
    llm: null,
    git: null,
    source: null,
    log: () => {},
    transcribe: async ({ filePath }) => {
      heardPaths.push(filePath);
      return { ok: true, text: 'status.' };
    },
  });
  bridge.handle = async (text, opts) => {
    captured.push({ text, opts });
    return 'the status';
  };
  const handled = await bridge.dispatchUpdate({
    update_id: 9,
    message: {
      message_id: 10,
      chat: { id: 4242, type: 'private' },
      voice: { file_id: 'v1', mime_type: 'audio/ogg' },
    },
  });
  assert.equal(handled, true);
  assert.equal(captured[0].text, 'status', 'trailing punctuation is stripped so it parses as a command');
  assert.match(heardPaths[0], /voice\.ogg$/);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /^the status\n\ntoday usage: 0 in \/ 0 out · \$0\.0000$/);
});

test('a voice note that cannot be transcribed is saved with a clear note', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-voice-fail-'));
  const captured = [];
  const sent = [];
  const bridge = createBridge({
    values: { TELEGRAM_CHAT_ID: '4242', AGENT_REPO: dir, QUEUE_REPO: dir, QUEUE_FILE: 'QUEUE.md' },
    telegram: fakeTelegram(sent),
    llm: null,
    git: null,
    source: null,
    log: () => {},
    transcribe: async () => ({ ok: false, error: 'whisper-cli not found' }),
  });
  bridge.handle = async (text, opts) => {
    captured.push({ text, opts });
    return '';
  };
  await bridge.dispatchUpdate({
    update_id: 10,
    message: {
      message_id: 13,
      chat: { id: 4242, type: 'private' },
      voice: { file_id: 'v1', mime_type: 'audio/ogg' },
    },
  });
  assert.match(captured[0].text, /voice note, saved at/);
  assert.match(captured[0].text, /Automatic transcription is not available \(whisper-cli not found\)/);
});
