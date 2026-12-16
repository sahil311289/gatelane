import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  downloadVoiceModel,
  ensureVoiceModel,
  parseWhisperOutput,
  transcodeToWav,
  transcribeVoiceFile,
  voiceCommand,
  voiceConfig,
  voiceEnabled,
  voiceModelPath,
} from '../src/voice.mjs';

test('voice defaults are local whisper.cpp with base.en and can be turned off', () => {
  const config = voiceConfig({});
  assert.equal(config.enabled, true);
  assert.equal(config.model, 'base.en');
  assert.equal(config.language, 'en');
  assert.match(config.modelPath, /ggml-base\.en\.bin$/);
  assert.equal(config.binary, 'whisper-cli');
  assert.equal(voiceEnabled({ VOICE_TRANSCRIBE: 'false' }), false);
  assert.equal(voiceEnabled({ VOICE_TRANSCRIBE: '0' }), false);
  assert.equal(voiceModelPath({ VOICE_MODEL_PATH: '/tmp/custom.bin' }), '/tmp/custom.bin');
  assert.match(voiceModelPath({ VOICE_MODEL: 'tiny.en' }, { home: '/home/u' }), /ggml-tiny\.en\.bin$/);
});

test('whisper output is trimmed and blank markers are dropped', () => {
  assert.equal(parseWhisperOutput('  Start the next task.\n[BLANK_AUDIO]\n'), 'Start the next task.');
  assert.equal(parseWhisperOutput('\n  status  \n\n'), 'status');
  assert.equal(parseWhisperOutput(''), '');
});

test('a spoken command loses a trailing full stop before dispatch', () => {
  assert.equal(voiceCommand('Start the next task.'), 'start next');
  assert.equal(voiceCommand('"status!"'), 'status');
  assert.equal(voiceCommand('Status, please.'), 'status');
  assert.equal(voiceCommand('show me the status'), 'status');
  assert.equal(voiceCommand('start task 2 please'), 'start 2');
  assert.equal(voiceCommand('stop please'), 'stop');
  assert.equal(voiceCommand('ship it please'), 'ship it');
  assert.equal(voiceCommand('run the tests?'), 'run the tests');
  assert.equal(voiceCommand('please fix the failing tests'), 'please fix the failing tests');
  assert.equal(voiceCommand('Approved tasks.'), 'approved');
  assert.equal(voiceCommand('show me the approved tasks'), 'approved');
  assert.equal(voiceCommand('what are the approved tasks?'), 'approved');
  assert.equal(voiceCommand('Show the backlog tasks'), 'backlog');
  assert.equal(voiceCommand('show in progress'), 'inprogress');
  assert.equal(voiceCommand('completed tasks'), 'done');
  assert.equal(voiceCommand('Delete task 3.'), 'delete 3');
  assert.equal(voiceCommand('delete task 3 from backlog'), 'delete 3 from backlog');
  assert.equal(voiceCommand('remove tasks 2 and 5 from backlog'), 'delete 2,5 from backlog');
  assert.equal(voiceCommand('delete approved task 4'), 'delete 4 from approved');
  assert.equal(voiceCommand('approve task 3'), 'approve 3');
  assert.equal(voiceCommand('show the rules'), 'rules');
  assert.equal(voiceCommand('list bridges'), 'bridges');
});

test('transcribeVoiceFile runs whisper-cli locally and returns its text', async () => {
  const calls = [];
  const result = await transcribeVoiceFile({
    filePath: '/tmp/voice.ogg',
    values: { VOICE_LANGUAGE: 'en' },
    existsImpl: async () => true,
    transcode: async ({ filePath }) => ({ ok: true, path: filePath }),
    run: async (options) => {
      calls.push(options);
      return { ok: true, stdout: '  Start the next task.\n' };
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.text, 'Start the next task.');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].binary, 'whisper-cli');
  const args = calls[0].args;
  assert.deepEqual(args.slice(0, 2), ['-m', voiceModelPath({})]);
  assert.deepEqual(args.slice(2), ['-f', '/tmp/voice.ogg', '-l', 'en', '-nt', '-np']);
});

test('transcribeVoiceFile reports disabled, empty and failed runs', async () => {
  const off = await transcribeVoiceFile({ filePath: '/tmp/v.ogg', values: { VOICE_TRANSCRIBE: 'false' } });
  assert.equal(off.ok, false);
  assert.match(off.error, /off/);

  const blank = await transcribeVoiceFile({
    filePath: '/tmp/v.ogg',
    existsImpl: async () => true,
    transcode: async ({ filePath }) => ({ ok: true, path: filePath }),
    run: async () => ({ ok: true, stdout: '[BLANK_AUDIO]\n' }),
  });
  assert.equal(blank.ok, false);
  assert.match(blank.error, /no speech/);

  const failed = await transcribeVoiceFile({
    filePath: '/tmp/v.ogg',
    existsImpl: async () => true,
    transcode: async ({ filePath }) => ({ ok: true, path: filePath }),
    run: async () => ({ ok: false, error: 'model missing' }),
  });
  assert.equal(failed.ok, false);
  assert.match(failed.error, /model missing/);

  const badAudio = await transcribeVoiceFile({
    filePath: '/tmp/v.ogg',
    existsImpl: async () => true,
    transcode: async () => ({ ok: false, error: 'audio conversion failed: ffmpeg exited 1' }),
    run: async () => {
      throw new Error('whisper should not run when conversion fails');
    },
  });
  assert.equal(badAudio.ok, false);
  assert.match(badAudio.error, /audio conversion failed/);
});

test('a wav file is already whisper-ready and skips transcode', async () => {
  const result = await transcodeToWav({ filePath: '/tmp/already.wav' });
  assert.equal(result.ok, true);
  assert.equal(result.path, '/tmp/already.wav');
  assert.equal(result.cleanup, null);
});

test('ensureVoiceModel uses a cached model without downloading', async () => {
  let downloaded = false;
  const result = await ensureVoiceModel({
    existsImpl: async () => true,
    download: async () => {
      downloaded = true;
      return { ok: true };
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.cached, true);
  assert.equal(downloaded, false);
});

test('downloadVoiceModel joins verified parts from the manifest and checks sha256', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-voice-'));
  const path = join(dir, 'ggml-test.bin');
  const manifestUrl = 'https://raw.example/user/repo/main/model.json';
  const parts = [
    { path: 'model/ggml-test.bin.part-00', data: Buffer.from('hello ') },
    { path: 'model/ggml-test.bin.part-01', data: Buffer.from('world') },
  ];
  const sha = (value) => createHash('sha256').update(value).digest('hex');
  const full = Buffer.concat(parts.map((part) => part.data));
  const manifest = {
    name: 'ggml-test.bin',
    size: full.length,
    sha256: sha(full),
    parts: parts.map((part) => ({ path: part.path, size: part.data.length, sha256: sha(part.data) })),
  };
  const requested = [];
  const fetchImpl = async (url) => {
    requested.push(String(url));
    if (String(url) === manifestUrl) {
      return { ok: true, status: 200, text: async () => JSON.stringify(manifest) };
    }
    const part = parts.find((item) => String(url).endsWith(item.path));
    if (!part) return { ok: false, status: 404 };
    return { ok: true, status: 200, arrayBuffer: async () => part.data };
  };
  const result = await downloadVoiceModel({ path, manifestUrl, fetchImpl });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.downloaded, true);
  assert.equal(await readFile(path, 'utf8'), 'hello world');
  assert.deepEqual(requested.slice(1), [
    'https://raw.example/user/repo/main/model/ggml-test.bin.part-00',
    'https://raw.example/user/repo/main/model/ggml-test.bin.part-01',
  ]);

  const badPath = join(dir, 'bad.bin');
  const badFetch = async (url) => {
    if (String(url) === manifestUrl) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ ...manifest, sha256: '0'.repeat(64) }),
      };
    }
    return fetchImpl(url);
  };
  const bad = await downloadVoiceModel({ path: badPath, manifestUrl, fetchImpl: badFetch });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /checksum/);
});
