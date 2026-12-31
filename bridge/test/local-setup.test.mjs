import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ensureLocalModel, pullPlan, startOllamaCompose } from '../src/local-setup.mjs';
import { engineFor } from '../src/local.mjs';

function mockPrompter() {
  const log = { info: [], ok: [], warn: [] };
  return {
    log,
    info: (m) => log.info.push(m),
    ok: (m) => log.ok.push(m),
    warn: (m) => log.warn.push(m),
  };
}

test('pullPlan names the download command for each engine', () => {
  const ollama = engineFor('ollama');
  const magnitude = engineFor('magnitude');
  assert.deepEqual(
    pullPlan({ engine: ollama, model: 'qwen2.5-coder:7b', binPath: '/usr/local/bin/ollama', baseUrl: 'http://localhost:11434' }).args,
    ['pull', 'qwen2.5-coder:7b'],
  );
  assert.equal(
    pullPlan({ engine: ollama, model: 'qwen2.5-coder:7b', binPath: '/usr/local/bin/ollama', baseUrl: 'http://localhost:11434' }).env.OLLAMA_HOST,
    'http://localhost:11434',
  );
  assert.deepEqual(
    pullPlan({ engine: ollama, model: 'qwen2.5-coder:7b', dockerPath: '/usr/bin/docker' }).args,
    ['exec', 'gatelane-ollama', 'ollama', 'pull', 'qwen2.5-coder:7b'],
  );
  assert.deepEqual(
    pullPlan({ engine: magnitude, model: 'qwen3-coder-30b', binPath: '/opt/magnitude' }).args,
    ['models', 'pull', 'qwen3-coder-30b'],
  );
  assert.equal(pullPlan({ engine: ollama, model: 'x' }), null, 'no binary and no docker means nothing to run');
});

test('ensureLocalModel downloads a missing model and checks the server lists it', async () => {
  const prompter = mockPrompter();
  const calls = [];
  const result = await ensureLocalModel({
    engine: engineFor('ollama'),
    model: 'qwen2.5-coder:7b',
    present: false,
    baseUrl: 'http://localhost:11434',
    prompter,
    findCommand: (name) => (name === 'ollama' ? '/usr/local/bin/ollama' : ''),
    runCommand: (command, args, opts) => {
      calls.push({ command, args, env: opts.env });
      return { status: 0, stdout: '', stderr: '' };
    },
    checkLocal: async () => ({ ok: true, models: ['qwen2.5-coder:7b'] }),
  });
  assert.equal(result.ok, true);
  assert.equal(result.pulled, true);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, ['pull', 'qwen2.5-coder:7b']);
  assert.match(prompter.log.ok.join('\n'), /Local model ready: qwen2\.5-coder:7b/);
});

test('ensureLocalModel does nothing when the model is already listed', async () => {
  const prompter = mockPrompter();
  let ran = false;
  const result = await ensureLocalModel({
    engine: engineFor('ollama'),
    model: 'qwen2.5-coder:7b',
    present: true,
    prompter,
    runCommand: () => {
      ran = true;
      return { status: 0 };
    },
  });
  assert.equal(result.present, true);
  assert.equal(ran, false);
});

test('ensureLocalModel reports a failed download and how to do it by hand', async () => {
  const prompter = mockPrompter();
  const result = await ensureLocalModel({
    engine: engineFor('magnitude'),
    model: 'qwen3-coder-30b',
    prompter,
    findCommand: () => '/opt/magnitude',
    runCommand: () => ({ status: 1, stderr: 'disk full\nmore' }),
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'failed');
  assert.match(prompter.log.warn.join('\n'), /Could not download qwen3-coder-30b: disk full/);
  assert.match(prompter.log.info.join('\n'), /magnitude models pull qwen3-coder-30b/);
});

test('startOllamaCompose runs docker compose in the stack folder', () => {
  const calls = [];
  const result = startOllamaCompose({
    dockerPath: '/usr/bin/docker',
    stackDir: '/tmp/gatelane/stack',
    runCommand: (command, args, opts) => {
      calls.push({ command, args, cwd: opts.cwd });
      return { status: 0, stdout: '', stderr: '' };
    },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(calls[0], {
    command: '/usr/bin/docker',
    args: ['compose', 'up', '-d'],
    cwd: '/tmp/gatelane/stack',
  });
});