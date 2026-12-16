import assert from 'node:assert/strict';
import test from 'node:test';

import { ensureVoicePackages, VOICE_PACKAGES, voiceInstallCommand } from '../src/voice-setup.mjs';

function mockPrompter(answers = []) {
  const asked = [];
  const prompter = {
    asked,
    info(message) {
      asked.push(['info', message]);
    },
    ok(message) {
      asked.push(['ok', message]);
    },
    warn(message) {
      asked.push(['warn', message]);
    },
    fail(message) {
      asked.push(['fail', message]);
    },
    async yesNo(label, { defaultValue = true } = {}) {
      asked.push(['yesNo', label]);
      for (const [match, value] of answers) {
        if (label.includes(match)) return value;
      }
      return defaultValue;
    },
  };
  return prompter;
}

function lines(prompter, kind) {
  return prompter.asked.filter(([tag]) => tag === kind).map(([, message]) => message).join('\n');
}

test('voice install command lists only the missing Homebrew formulas', () => {
  assert.equal(
    voiceInstallCommand([VOICE_PACKAGES[0], VOICE_PACKAGES[1]]),
    'brew install whisper.cpp ffmpeg',
  );
  assert.equal(voiceInstallCommand([VOICE_PACKAGES[1]]), 'brew install ffmpeg');
  assert.equal(
    voiceInstallCommand([VOICE_PACKAGES[1], VOICE_PACKAGES[1]]),
    'brew install ffmpeg',
    'duplicates are removed',
  );
  assert.equal(voiceInstallCommand([]), '');
});

test('ensureVoicePackages reports ready when whisper-cli and ffmpeg exist', async () => {
  const prompter = mockPrompter();
  const result = await ensureVoicePackages({
    prompter,
    find: (name) => `/opt/homebrew/bin/${name}`,
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.missing, []);
  assert.equal(prompter.asked.some(([tag]) => tag === 'yesNo'), false);
  assert.match(lines(prompter, 'ok'), /voice tools ready: whisper-cli and ffmpeg/);
});

test('ensureVoicePackages installs missing whisper.cpp and ffmpeg with Homebrew', async () => {
  let installed = false;
  const brewCalls = [];
  const prompter = mockPrompter();
  const result = await ensureVoicePackages({
    prompter,
    find: (name) => {
      if (name === 'brew') return '/opt/homebrew/bin/brew';
      if (name === 'whisper-cli' || name === 'ffmpeg') return installed ? `/opt/homebrew/bin/${name}` : '';
      return '/usr/bin/tool';
    },
    installImpl: async ({ command, args }) => {
      brewCalls.push({ command, args });
      installed = true;
      return { status: 0, stdout: '', stderr: '' };
    },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.installed, ['whisper.cpp', 'ffmpeg']);
  assert.equal(brewCalls.length, 1);
  assert.equal(brewCalls[0].command, '/opt/homebrew/bin/brew');
  assert.deepEqual(brewCalls[0].args, ['install', 'whisper.cpp', 'ffmpeg']);
  assert.match(lines(prompter, 'yesNo'), /Install whisper\.cpp \(whisper-cli\), ffmpeg with Homebrew now\?/);
  assert.match(lines(prompter, 'ok'), /voice tools installed: whisper-cli at .*whisper-cli, ffmpeg at .*ffmpeg/);
});

test('ensureVoicePackages installs only ffmpeg when whisper-cli is already present', async () => {
  let ffmpegInstalled = false;
  const calls = [];
  const prompter = mockPrompter();
  const result = await ensureVoicePackages({
    prompter,
    find: (name) => {
      if (name === 'brew') return '/opt/homebrew/bin/brew';
      if (name === 'whisper-cli') return '/opt/homebrew/bin/whisper-cli';
      if (name === 'ffmpeg') return ffmpegInstalled ? '/opt/homebrew/bin/ffmpeg' : '';
      return '/usr/bin/tool';
    },
    installImpl: async ({ args }) => {
      calls.push(args);
      ffmpegInstalled = true;
      return { status: 0, stdout: '', stderr: '' };
    },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(calls, [['install', 'ffmpeg']]);
  assert.deepEqual(result.installed, ['ffmpeg']);
});

test('a failed Homebrew install explains the error and offers to turn voice off', async () => {
  const prompter = mockPrompter();
  const result = await ensureVoicePackages({
    prompter,
    find: (name) => (name === 'brew' ? '/opt/homebrew/bin/brew' : ''),
    installImpl: async () => ({ status: 1, stdout: '', stderr: 'Error: brew exploded\nsecond line' }),
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'install-failed');
  assert.equal(result.turnOff, true);
  assert.match(result.error, /second line/);
  assert.deepEqual(result.missing, ['whisper-cli', 'ffmpeg']);
  assert.match(lines(prompter, 'warn'), /Homebrew could not install whisper\.cpp \(whisper-cli\), ffmpeg: second line/);
  assert.match(lines(prompter, 'info'), /Try manually: brew install whisper\.cpp ffmpeg/);
  const turnOff = prompter.asked.filter(([tag, message]) => tag === 'yesNo' && /Turn voice transcription off/.test(message));
  assert.equal(turnOff.length, 1);
});

test('declining the Homebrew install leaves voice off with the manual command', async () => {
  let called = false;
  const prompter = mockPrompter([['with Homebrew now?', false]]);
  const result = await ensureVoicePackages({
    prompter,
    find: (name) => (name === 'brew' ? '/opt/homebrew/bin/brew' : ''),
    installImpl: async () => {
      called = true;
      return { status: 0 };
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'declined');
  assert.equal(result.turnOff, true);
  assert.equal(called, false);
  assert.match(lines(prompter, 'info'), /Install them later: brew install whisper\.cpp ffmpeg/);
});

test('without Homebrew the wizard explains how to install it and turns voice off', async () => {
  const prompter = mockPrompter();
  const result = await ensureVoicePackages({
    prompter,
    find: () => '',
    exists: () => false,
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'no-brew');
  assert.equal(result.turnOff, true);
  assert.match(result.manual, /brew install whisper\.cpp ffmpeg/);
  assert.match(lines(prompter, 'info'), /https:\/\/brew\.sh/);
  assert.match(lines(prompter, 'info'), /brew install whisper\.cpp ffmpeg/);
});
