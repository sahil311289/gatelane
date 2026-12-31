import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createBridge, voiceOptionButtons } from '../src/bridge.mjs';
import { parseCommand } from '../src/commands.mjs';
import { handleCommand } from '../src/handlers.mjs';
import { createTelegram } from '../src/telegram.mjs';
import {
  speakableText,
  synthesizeSpeech,
  voiceCommand,
  voiceReplyConfig,
  voiceReplyEnabled,
} from '../src/voice.mjs';

test('voice replies are off by default, local, and the chat toggle wins', () => {
  assert.equal(voiceReplyConfig({}).enabled, false);
  assert.match(voiceReplyConfig({}).binary, /^(?:say|espeak-ng)$/);
  const config = voiceReplyConfig({
    VOICE_REPLY: 'true',
    VOICE_REPLY_VOICE: 'Samantha',
    VOICE_REPLY_RATE: '170',
    VOICE_TTS_COMMAND: 'say',
  });
  assert.equal(config.enabled, true);
  assert.equal(config.binary, 'say');
  assert.equal(config.voice, 'Samantha');
  assert.equal(config.rate, 170);
  assert.equal(voiceReplyEnabled({ VOICE_REPLY: 'true' }, null), true);
  assert.equal(voiceReplyEnabled({}, { voiceReply: true }), true);
  assert.equal(voiceReplyEnabled({ VOICE_REPLY: 'true' }, { voiceReply: false }), false);
});

test('spoken text drops markdown, code fences and URLs', () => {
  const said = speakableText(
    '**Done.** See [the docs](https://example.com/a).\n\n```js\nconst x = 1;\n```\n\n- one\n- two',
  );
  assert.equal(said, 'Done. See the docs. one two');
  assert.equal(speakableText('`make test` passed'), 'make test passed');
  assert.equal(speakableText('   '), '');
  assert.ok(speakableText(`${'word '.repeat(2000)}`).length <= 4000);
});

test('synthesizeSpeech speaks locally with say and converts with ffmpeg', async () => {
  const calls = [];
  const made = await synthesizeSpeech({
    text: 'Hello **there**',
    values: { VOICE_TTS_COMMAND: 'say', VOICE_REPLY_VOICE: 'Samantha', VOICE_REPLY_RATE: '180' },
    run: async ({ binary, args }) => {
      calls.push({ binary, args });
      if (binary === 'say') {
        await writeFile(args[args.indexOf('-o') + 1], Buffer.from('aiff'));
      } else if (binary === 'ffmpeg') {
        await writeFile(args[args.length - 1], Buffer.from('oggdata'));
      }
      return { ok: true, stdout: '', stderr: '' };
    },
  });
  assert.equal(made.ok, true);
  assert.equal(made.content.toString(), 'oggdata');
  assert.equal(made.filename, 'reply.ogg');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].binary, 'say');
  assert.deepEqual(calls[0].args.slice(0, 4), ['-f', calls[0].args[1], '-o', calls[0].args[3]]);
  assert.match(calls[0].args.join(' '), /-v Samantha -r 180/);
  assert.equal(calls[1].binary, 'ffmpeg');
  assert.match(calls[1].args.join(' '), /libopus/);
});

test('a text-to-speech failure is reported, not thrown', async () => {
  const made = await synthesizeSpeech({
    text: 'Hello',
    values: { VOICE_TTS_COMMAND: 'say' },
    run: async () => ({ ok: false, error: 'say not found' }),
  });
  assert.equal(made.ok, false);
  assert.match(made.error, /text-to-speech failed: say not found/);
});

test('telegram sendVoice posts the voice note as a multipart reply', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return {
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify({ ok: true, result: { message_id: 5 } });
      },
    };
  };
  const telegram = createTelegram({ token: '123:abc', chatId: '42', fetchImpl });
  const result = await telegram.sendVoice({ content: Buffer.from('ogg'), replyTo: 7 });
  assert.equal(result.ok, true);
  assert.match(calls[0].url, /\/sendVoice$/);
  const form = calls[0].init.body;
  assert.equal(form.get('chat_id'), '42');
  assert.equal(form.get('reply_to_message_id'), '7');
  assert.equal(form.get('allow_sending_without_reply'), 'true');
  assert.ok(form.get('voice'));
});

test('the bridge speaks an answer only when voice replies are on', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-voice-reply-'));
  const sentVoice = [];
  const telegram = {
    async send() {
      return { ok: true };
    },
    async sendVoice(payload) {
      sentVoice.push(payload);
      return { ok: true, result: { message_id: 1 } };
    },
  };
  const heard = [];
  const bridge = createBridge({
    values: { TELEGRAM_CHAT_ID: '42', AGENT_REPO: dir, QUEUE_REPO: dir, QUEUE_FILE: 'QUEUE.md' },
    telegram,
    state: { voiceReply: true },
    log: () => {},
    synthesize: async ({ text }) => {
      heard.push(text);
      return { ok: true, content: Buffer.from('ogg'), filename: 'reply.ogg' };
    },
  });
  const result = await bridge.speakReply('Hello **there**', { replyTo: 5 });
  assert.equal(result.ok, true);
  assert.deepEqual(heard, ['Hello there']);
  assert.equal(sentVoice.length, 1);
  assert.equal(sentVoice[0].to, '42');
  assert.equal(sentVoice[0].replyTo, 5);
  assert.equal(sentVoice[0].filename, 'reply.ogg');

  const offBridge = createBridge({
    values: { TELEGRAM_CHAT_ID: '42', AGENT_REPO: dir, QUEUE_REPO: dir, QUEUE_FILE: 'QUEUE.md' },
    telegram,
    state: { voiceReply: false },
    log: () => {},
    synthesize: async () => {
      throw new Error('must not be called when voice replies are off');
    },
  });
  const skipped = await offBridge.speakReply('Hello');
  assert.equal(skipped.skipped, true);
  assert.equal(sentVoice.length, 1);
});

test('voice commands parse, including spoken forms', () => {
  assert.deepEqual(parseCommand('voice on'), { kind: 'voice', mode: 'on' });
  assert.deepEqual(parseCommand('/voice off'), { kind: 'voice', mode: 'off' });
  assert.deepEqual(parseCommand('voice'), { kind: 'voice', mode: 'status' });
  assert.deepEqual(parseCommand('voice test'), { kind: 'voice', mode: 'test' });
  assert.equal(parseCommand('voice message me tomorrow').kind, 'message');
  assert.equal(voiceCommand('turn voice replies on please'), 'voice on');
  assert.equal(voiceCommand('voice off'), 'voice off');
  assert.equal(voiceCommand('voice test'), 'voice test');
});

test('the voice command toggles, reports and tests spoken replies', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-voice-cmd-'));
  const state = {};
  const ctx = {
    values: { TELEGRAM_CHAT_ID: '42', AGENT_REPO: dir, QUEUE_REPO: dir, QUEUE_FILE: 'QUEUE.md' },
    state,
    chatId: '42',
  };
  const on = await handleCommand({ text: 'voice on', ctx });
  assert.match(on.reply, /Voice replies are on/);
  assert.equal(state.voiceReply, true);
  const status = await handleCommand({ text: 'voice', ctx });
  assert.match(status.reply, /Voice replies are on/);
  assert.match(status.reply, /no paid service/);
  const off = await handleCommand({ text: 'voice off', ctx });
  assert.match(off.reply, /Voice replies are off/);
  assert.equal(state.voiceReply, false);
  const spoken = [];
  ctx.speakReply = async (text, opts) => {
    spoken.push({ text, opts });
    return { ok: true };
  };
  const test = await handleCommand({ text: 'voice test', ctx });
  assert.match(test.reply, /Sent a test voice note/);
  assert.equal(spoken.length, 1);
  assert.equal(spoken[0].opts.force, true);
});

test('every answer offers both voice choices inline by default', () => {
  const off = voiceOptionButtons({}, null).flat().map((button) => button.callback_data);
  assert.deepEqual(off, ['voice-this', 'voice-on']);
  assert.match(voiceOptionButtons({}, null).flat().map((button) => button.text).join(' '), /Voice reply.*Voice on/);
  const on = voiceOptionButtons({ VOICE_REPLY: 'true' }, null).flat();
  assert.deepEqual(on.map((button) => button.callback_data), ['voice-off']);
  assert.equal(on[0].text, '🔇 Text only');
});

test('reply buttons speak the answer on one tap and let the user turn voice on', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-voice-buttons-'));
  const sent = [];
  const sentVoice = [];
  const heard = [];
  const telegram = {
    async send(text, options = {}) {
      sent.push({ text, options });
      return { ok: true, result: { message_id: 70 } };
    },
    async sendVoice(payload) {
      sentVoice.push(payload);
      return { ok: true, result: { message_id: 71 } };
    },
    async answerCallback() {
      return { ok: true };
    },
  };
  const state = { voiceReply: false };
  const bridge = createBridge({
    values: { TELEGRAM_CHAT_ID: '42', AGENT_REPO: dir, QUEUE_REPO: dir, QUEUE_FILE: 'QUEUE.md' },
    telegram,
    state,
    log: () => {},
    synthesize: async ({ text }) => {
      heard.push(text);
      return { ok: true, content: Buffer.from('ogg'), filename: 'reply.ogg' };
    },
  });

  await bridge.sendText('Hello **there**', { chatId: '42' });
  assert.equal(sent.length, 1);
  const rows = sent[0].options.buttons;
  assert.deepEqual(rows.flat().map((button) => button.callback_data), ['voice-this', 'voice-on']);

  // One tap on "Voice reply" sends a voice note of that answer, keeping text.
  await bridge.dispatchUpdate({
    update_id: 900,
    callback_query: {
      id: 'cb-1',
      data: 'voice-this',
      from: { id: '42' },
      message: { message_id: 70, chat: { id: '42' } },
    },
  });
  assert.deepEqual(heard, ['Hello there']);
  assert.equal(sentVoice.length, 1);
  assert.equal(sentVoice[0].replyTo, 70);
  assert.equal(state.voiceReply, false, 'one message as voice does not flip the global toggle');

  // One tap on "Voice on" turns voice replies on for every answer.
  await bridge.dispatchUpdate({
    update_id: 901,
    callback_query: {
      id: 'cb-2',
      data: 'voice-on',
      from: { id: '42' },
      message: { message_id: 72, chat: { id: '42' } },
    },
  });
  assert.equal(state.voiceReply, true);
  const confirmation = sent.find((item) => /Voice replies are on/.test(item.text));
  assert.ok(confirmation);
  assert.deepEqual(confirmation.options.buttons.flat().map((button) => button.callback_data), ['voice-off']);
});