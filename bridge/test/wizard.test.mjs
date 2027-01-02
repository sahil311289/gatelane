import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';

import { runWizard as runWizardImpl, DEFAULT_MODEL } from '../../scripts/wizard.mjs';
import { bridgeProfileName } from '../src/hermes.mjs';

const RANKED_TOP = 'anthropic/claude-sonnet-4.5';

// Seat files stay in the test directory. The real home keeps the machine's free bridge.
async function runWizard(opts = {}) {
  const base = opts.envPath ? dirname(opts.envPath) : opts.home;
  const seatDir = opts.seatDir || join(base || tmpdir(), 'seat');
  await mkdir(seatDir, { recursive: true });
  return runWizardImpl({ ...opts, seatDir });
}
import { envSummary, readEnvFile, writeEnvFile } from '../src/env.mjs';

// A prompter that answers from a table keyed by a substring of the question,
// and fails loudly if the wizard asks something unexpected.
function scripted(answers) {
  const asked = [];
  // `queue` is for a question asked twice in one run (a URL that is refused and
  // then typed again): each array entry answers one asking. Everywhere else an
  // array is a real answer, such as the list chooseMany picks from.
  const answerFor = (label, { queue = false } = {}) => {
    for (const [match, value] of answers) {
      if (!label.includes(match)) continue;
      if (queue && Array.isArray(value)) return value.length > 1 ? value.shift() : value[0];
      return value;
    }
    return undefined;
  };
  const prompter = {
    asked,
    close() {},
    line() {},
    blank() {},
    step(n, total, title) {
      asked.push(`step:${title}`);
    },
    info(message) {
      if (message) asked.push(`info:${message}`);
    },
    ok() {},
    warn() {},
    fail(message) {
      asked.push(`fail:${message}`);
    },
    async ask(label, { defaultValue = '' } = {}) {
      const value = answerFor(label, { queue: true });
      return value === undefined ? defaultValue : value;
    },
    async secret(label) {
      const value = answerFor(label);
      if (value === undefined) throw new Error(`unexpected secret prompt: ${label}`);
      return value;
    },
    async chooseMany(label, options, { defaultValues = [] } = {}) {
      asked.push(`choose:${label}`);
      const value = answerFor(label);
      if (value === undefined) return defaultValues.length ? defaultValues : options.map((option) => option.value);
      if (value === 'all' || value === '*') return options.map((option) => option.value);
      const wanted = Array.isArray(value) ? value : String(value).split(',').map((part) => part.trim());
      const picked = options
        .filter((option) => wanted.includes(option.value) || wanted.includes(option.label))
        .map((option) => option.value);
      assert.ok(picked.length > 0, `${label} selection matched nothing`);
      return picked;
    },
    async choice(label, options, { defaultValue } = {}) {
      const value = answerFor(label);
      if (value === undefined) return defaultValue ?? options[0].value;
      assert.ok(options.some((o) => o.value === value), `${value} is not one of the choices`);
      return value;
    },
    async yesNo(label, { defaultValue = true } = {}) {
      const value = answerFor(label);
      return value === undefined ? defaultValue : value;
    },
    async confirm() {
      return true;
    },
  };
  return prompter;
}

// CI has no Cline install. Tests that shell out for real git still need the
// wizard's tool check to succeed, or setup stops before it writes .env.
function hostCommand(cmd, args, opts) {
  if (cmd === 'which' || cmd === 'where') {
    return { status: 0, stdout: `/usr/bin/${args[0]}\n`, stderr: '' };
  }
  return spawnSync(cmd, args, { ...opts, encoding: 'utf8' });
}

// One fake server for Telegram, OpenRouter and a local model.
function fakeFetch({ chatId = 8614315, openRouter = true, models = ['qwen2.5-coder:7b'], seen = null } = {}) {
  const top = 'anthropic/claude-sonnet-4.5';
  const ranking = {
    '@type': 'ItemList',
    name: 'Top LLMs by weekly token usage on OpenRouter',
    itemListElement: [{ '@type': 'ListItem', position: 1, name: 'Top Model', item: `https://openrouter.ai/${top}` }],
  };
  return async (url) => {
    const string = String(url);
    seen?.push(string);
    const respond = (body, status = 200) => ({
      ok: status >= 200 && status < 300,
      status,
      text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
    });
    if (string.includes('api.telegram.org') && string.includes('getMe')) {
      return respond({ ok: true, result: { username: 'gatelane_bot', first_name: 'Gatelane' } });
    }
    if (string.includes('api.telegram.org') && string.includes('getUpdates')) {
      return respond({
        ok: true,
        result: [{ update_id: 1, message: { chat: { id: chatId, type: 'private', first_name: 'Sam' } } }],
      });
    }
    if (string.includes('openrouter.ai/rankings')) {
      return respond(`<html><script type="application/ld+json">${JSON.stringify(ranking)}</script></html>`);
    }
    if (string.includes('openrouter.ai/api/v1/key')) {
      return openRouter
        ? respond({ data: { label: 'mine', is_free_tier: false } })
        : respond({ error: { message: 'bad key' } }, 401);
    }
    if (string.includes('openrouter.ai/api/v1/models')) {
      return respond({ data: [{ id: top }] });
    }
    if (string.includes('/models')) {
      return respond({ data: models.map((id) => ({ id })) });
    }
    if (string.includes('/v1/free')) {
      return respond({ ok: true, free: true, allowedExtra: 0, maxBridges: 1, blocked: false });
    }
    return respond({}, 404);
  };
}

async function gitRepo(files = { 'go.mod': 'module demo' }) {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-target-'));
  await mkdir(join(dir, '.git'), { recursive: true });
  for (const [name, body] of Object.entries(files)) {
    await writeFile(join(dir, name), body);
  }
  return dir;
}

test('the wizard writes a complete .env for a fresh setup', async () => {
  const repo = await gitRepo();
  const home = await mkdtemp(join(tmpdir(), 'gatelane-home-'));
  const envPath = join(home, '.env');
  const prompter = scripted([
    ['Token', '123456789:AAHsecret'],
    ['Path to the work repo', repo],
    ['Where should the queue file live?', 'same'],
    ['What should I do?', 'create'],
    ['Where should the thinking happen', 'openrouter'],
    ['OpenRouter API key', 'sk-or-testkey'],
    ['Optional budget in USD for this key', '20'],
  ]);

  const result = await runWizard({
    prompter,
    fetchImpl: fakeFetch(),
    envPath,
    runCommand: () => ({ status: 0, stdout: '/usr/bin/tool\n' }),
  });

  assert.equal(result.written, true);
  const { values } = await readEnvFile(envPath);
  assert.equal(values.TELEGRAM_BOT_TOKEN, '123456789:AAHsecret');
  assert.equal(values.TELEGRAM_CHAT_ID, '8614315', 'chat id comes from the first message');
  assert.equal(values.AGENT_REPO, repo);
  assert.equal(values.GATE_COMMAND, 'go test ./...', 'gate detected from go.mod');
  assert.equal(values.QUEUE_FILE, 'QUEUE.md');
  assert.equal(values.MODEL_ORDER, 'openrouter');
  assert.equal(values.OPENROUTER_CODING_MODEL, RANKED_TOP, 'the #1 ranked model writes the code by default');
  assert.equal(values.OPENROUTER_SORT_MODEL, RANKED_TOP, 'the #1 ranked model sorts the queue by default');
  assert.equal(values.OPENROUTER_KEY_LIMIT, '20');
  const told = prompter.asked.filter((line) => line.startsWith('info:')).join('\n');
  assert.match(told, /Cost tier: Medium/);
  assert.match(told, /Price \(cheapest\)/);
  assert.match(told, /Allowed service tiers: default, flex, priority/);
  assert.match(told, /Default model: anthropic\/claude-sonnet-4\.5 \(OpenRouter's #1 model by weekly tokens\)/);
  assert.equal(values.TASK_TIMEOUT_MINUTES, '0', 'no time limit by default');
  assert.equal((await stat(envPath)).mode & 0o777, 0o600);

  const queue = await readFile(join(repo, 'QUEUE.md'), 'utf8');
  for (const heading of ['Approved for Execution', 'In Progress', 'Done', 'Backlog']) {
    assert.ok(queue.includes(heading), `template is missing ${heading}`);
  }
  const harness = join(repo, '.gatelane', 'harness');
  assert.equal(result.harnessDir, harness);
  for (const rel of ['systemprompt.md', 'guardrails.md', 'tool_descriptions/tool_guidance.md', 'skills/README.md']) {
    assert.equal((await stat(join(harness, rel))).isFile(), true, `wizard creates ${rel}`);
  }
});

test('the wizard installs missing voice tools with Homebrew when voice is chosen', async () => {
  const repo = await gitRepo();
  const home = await mkdtemp(join(tmpdir(), 'gatelane-home-'));
  const envPath = join(home, '.env');
  let voiceInstalled = false;
  const brewCalls = [];
  const runCommand = (cmd, args, opts = {}) => {
    if (cmd === 'which' || cmd === 'where') {
      const name = args[0];
      if (name === 'whisper-cli' || name === 'ffmpeg') {
        return voiceInstalled
          ? { status: 0, stdout: `/opt/homebrew/bin/${name}\n`, stderr: '' }
          : { status: 1, stdout: '', stderr: '' };
      }
      return { status: 0, stdout: `/opt/homebrew/bin/${name}\n`, stderr: '' };
    }
    if (String(cmd).endsWith('brew')) {
      brewCalls.push([cmd, args]);
      voiceInstalled = true;
      return { status: 0, stdout: '', stderr: '' };
    }
    return spawnSync(cmd, args, { ...opts, encoding: 'utf8' });
  };
  const prompter = scripted([
    ['Token', '123456789:AAHsecret'],
    ['Path to the work repo', repo],
    ['Where should the queue file live?', 'same'],
    ['What should I do?', 'create'],
    ['Where should the thinking happen', 'openrouter'],
    ['OpenRouter API key', 'sk-or-testkey'],
    ['Transcribe voice notes locally', true],
  ]);
  const result = await runWizard({
    prompter,
    fetchImpl: fakeFetch(),
    envPath,
    runCommand,
  });
  assert.equal(result.written, true);
  assert.equal(brewCalls.length, 1, 'the missing formulas were installed once');
  assert.deepEqual(brewCalls[0][1], ['install', 'whisper.cpp', 'ffmpeg']);
  const { values } = await readEnvFile(envPath);
  assert.equal(values.VOICE_TRANSCRIBE, 'true');
  assert.equal(values.VOICE_MODEL, 'base.en');
  const infos = prompter.asked.filter((line) => line.startsWith('info:')).join('\n');
  assert.match(infos, /Running brew install whisper\.cpp ffmpeg/);
});

test('the wizard saves voice off if Homebrew cannot install the voice tools', async () => {
  const repo = await gitRepo();
  const home = await mkdtemp(join(tmpdir(), 'gatelane-home-'));
  const envPath = join(home, '.env');
  const brewCalls = [];
  const runCommand = (cmd, args, opts = {}) => {
    if (cmd === 'which' || cmd === 'where') {
      const name = args[0];
      if (name === 'whisper-cli' || name === 'ffmpeg') return { status: 1, stdout: '', stderr: '' };
      return { status: 0, stdout: `/opt/homebrew/bin/${name}\n`, stderr: '' };
    }
    if (String(cmd).endsWith('brew')) {
      brewCalls.push([cmd, args]);
      return { status: 1, stdout: '', stderr: 'Error: no bottle available\n' };
    }
    return spawnSync(cmd, args, { ...opts, encoding: 'utf8' });
  };
  const prompter = scripted([
    ['Token', '123456789:AAHsecret'],
    ['Path to the work repo', repo],
    ['Where should the queue file live?', 'same'],
    ['What should I do?', 'create'],
    ['Where should the thinking happen', 'openrouter'],
    ['OpenRouter API key', 'sk-or-testkey'],
    ['Transcribe voice notes locally', true],
  ]);
  const result = await runWizard({
    prompter,
    fetchImpl: fakeFetch(),
    envPath,
    runCommand,
  });
  assert.equal(result.written, true);
  assert.equal(brewCalls.length, 1);
  const { values } = await readEnvFile(envPath);
  assert.equal(values.VOICE_TRANSCRIBE, 'false', 'voice is not left enabled without its tools');
  const infos = prompter.asked.filter((line) => line.startsWith('info:')).join('\n');
  assert.match(infos, /Voice transcription turned off for now/);
  assert.match(infos, /Try manually: brew install whisper\.cpp ffmpeg/);
});

test('the wizard downloads a missing local model and the Whisper model during setup', async () => {
  const repo = await gitRepo();
  const home = await mkdtemp(join(tmpdir(), 'gatelane-home-'));
  const envPath = join(home, '.env');
  const pullCalls = [];
  let pulled = false;
  const base = fakeFetch({ models: ['other-model'] });
  const voiceModels = [];
  const prompter = scripted([
    ['Token', '123:abc'],
    ['Path to the work repo', repo],
    ['Where should the queue file live?', 'same'],
    ['Where should the thinking happen', 'local'],
    ['Which local engine?', 'ollama'],
    ['Which local model?', '__custom__'],
    ['Model id', 'qwen2.5-coder:7b'],
  ]);
  const runCommand = (cmd, args) => {
    if (cmd === 'which' || cmd === 'where') {
      return { status: 0, stdout: `/usr/bin/${args[0]}\n`, stderr: '' };
    }
    if (cmd === 'hermes') return { status: 0, stdout: '', stderr: '' };
    pullCalls.push([cmd, args]);
    pulled = true;
    return { status: 0, stdout: '', stderr: '' };
  };
  const fetchImpl = async (url) => {
    if (pulled && String(url).includes('/models')) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ data: [{ id: 'other-model' }, { id: 'qwen2.5-coder:7b' }] }),
      };
    }
    return base(url);
  };
  const result = await runWizard({
    prompter,
    fetchImpl,
    envPath,
    home,
    runCommand,
    ensureVoiceModelImpl: async (args) => {
      voiceModels.push(args.values.VOICE_MODEL);
      return { ok: true, path: '/tmp/whisper.bin', cached: false };
    },
  });
  assert.equal(result.written, true);
  assert.deepEqual(pullCalls[0], ['/usr/bin/ollama', ['pull', 'qwen2.5-coder:7b']]);
  assert.deepEqual(voiceModels, ['base.en'], 'the Whisper model is prepared during setup');
  const infos = prompter.asked.filter((line) => line.startsWith('info:')).join('\n');
  assert.match(infos, /Downloading qwen2\.5-coder:7b/);
  const { values } = await readEnvFile(envPath);
  assert.equal(values.LOCAL_LLM_MODEL, 'qwen2.5-coder:7b');
});

test('the wizard offers to start Ollama with Docker when nothing answers', async () => {
  const repo = await gitRepo();
  const home = await mkdtemp(join(tmpdir(), 'gatelane-home-'));
  const envPath = join(home, '.env');
  const calls = [];
  let up = false;
  const base = fakeFetch();
  const prompter = scripted([
    ['Token', '123:abc'],
    ['Path to the work repo', repo],
    ['Where should the queue file live?', 'same'],
    ['Where should the thinking happen', 'local'],
    ['Which local engine?', 'ollama'],
    ['Local model server URL', 'http://localhost:11434'],
    ['Start Ollama with Docker now', true],
  ]);
  const result = await runWizard({
    prompter,
    fetchImpl: async (url) => {
      if (String(url).includes('11434') && !String(url).includes('/models')) return base(url);
      if (String(url).includes('11434') && !up) throw new Error('connect ECONNREFUSED');
      return base(url);
    },
    envPath,
    home,
    engineWaitMs: 100,
    sleep: async () => {},
    ensureVoiceModelImpl: async () => ({ ok: true, path: '/tmp/whisper.bin', cached: true }),
    runCommand: (cmd, args, opts) => {
      if (cmd === 'which' || cmd === 'where') {
        // No native ollama, but Docker is available.
        if (args[0] === 'ollama') return { status: 1, stdout: '', stderr: '' };
        return { status: 0, stdout: `/usr/bin/${args[0]}\n`, stderr: '' };
      }
      calls.push({ cmd, args, cwd: opts?.cwd });
      if (args[0] === 'compose') up = true;
      return { status: 0, stdout: '', stderr: '' };
    },
  });
  assert.equal(result.written, true);
  assert.ok(calls.some((call) => call.args[0] === 'compose' && call.cwd?.endsWith('stack')), 'docker compose up runs in stack/');
  assert.equal((await readEnvFile(envPath)).values.LOCAL_LLM_MODEL, 'qwen2.5-coder:7b');
});

test('a rerun keeps every answer and asks for no secret again', async () => {
  const repo = await gitRepo({ 'package.json': '{"scripts":{"test":"node --test"}}' });
  const home = await mkdtemp(join(tmpdir(), 'gatelane-home-'));
  const envPath = join(home, '.env');
  await writeEnvFile(
    envPath,
    {
      TELEGRAM_BOT_TOKEN: '123:kept',
      TELEGRAM_CHAT_ID: '99',
      AGENT_REPO: repo,
      QUEUE_FILE: 'README.md',
      GATE_COMMAND: 'npm test',
      OPENROUTER_API_KEY: 'sk-or-kept',
      OPENROUTER_CODING_MODEL: 'openai/gpt-5',
      OPENROUTER_SORT_MODEL: 'openai/gpt-5',
      MODEL_ORDER: 'openrouter',
      TASK_TIMEOUT_MINUTES: '30',
    },
    [],
  );
  await writeFile(
    join(repo, 'README.md'),
    '### Approved for Execution\n1. a\n### In Progress\nNothing in progress.\n### Done\n### Backlog\n',
  );

  const prompter = scripted([]);
  const result = await runWizard({
    prompter,
    fetchImpl: fakeFetch({ openRouter: false }),
    envPath,
    runCommand: () => ({ status: 0, stdout: '/usr/bin/tool\n' }),
  });

  assert.equal(result.written, true);
  const { values } = await readEnvFile(envPath);
  assert.equal(values.TELEGRAM_BOT_TOKEN, '123:kept');
  assert.equal(values.TELEGRAM_CHAT_ID, '99');
  assert.equal(values.OPENROUTER_CODING_MODEL, 'openai/gpt-5');
  assert.equal(values.TASK_TIMEOUT_MINUTES, '30');
  assert.equal(values.QUEUE_FILE, 'README.md');
  assert.ok(!prompter.asked.some((a) => a.startsWith('fail:')), prompter.asked.join(', '));
});

test('a path that is not a git repo is refused and the wizard can stop', async () => {
  const plain = await mkdtemp(join(tmpdir(), 'gatelane-plain-'));
  const home = await mkdtemp(join(tmpdir(), 'gatelane-home-'));
  const prompter = scripted([
    ['Token', '123:abc'],
    ['Path to the work repo', plain],
    ['Try another path', false],
  ]);
  const result = await runWizard({
    prompter,
    fetchImpl: fakeFetch(),
    envPath: join(home, '.env'),
    runCommand: () => ({ status: 0, stdout: '/usr/bin/tool\n' }),
  });
  assert.equal(result.written, false);
  assert.equal(result.reason, 'no-repo');
  assert.ok(prompter.asked.some((a) => a.includes('not a git repo')));
});

test('the local model path is validated against the running server', async () => {
  const repo = await gitRepo();
  const home = await mkdtemp(join(tmpdir(), 'gatelane-home-'));
  const envPath = join(home, '.env');
  const prompter = scripted([
    ['Token', '123:abc'],
    ['Path to the work repo', repo],
    ['Where should the queue file live?', 'same'],
    ['Where should the queue file live?', 'same'],
    ['Where should the thinking happen', 'local'],
    ['Local model server URL', 'http://localhost:11434'],
  ]);
  const result = await runWizard({
    prompter,
    fetchImpl: fakeFetch(),
    envPath,
    runCommand: () => ({ status: 0, stdout: '/usr/bin/tool\n' }),
  });
  assert.equal(result.written, true);
  const { values } = await readEnvFile(envPath);
  assert.equal(values.MODEL_ORDER, 'local');
  assert.equal(values.LOCAL_LLM_BASE_URL, 'http://localhost:11434');
  assert.equal(values.LOCAL_LLM_MODEL, 'qwen2.5-coder:7b', 'picked from the server list');
  assert.equal(values.OPENROUTER_API_KEY, undefined, 'no cloud key is asked for');
});

test('the wizard asks for a daily soft limit and a hard limit', async () => {
  const repo = await gitRepo();
  const home = await mkdtemp(join(tmpdir(), 'gatelane-home-'));
  const envPath = join(home, '.env');
  const prompter = scripted([
    ['Token', '123:abc'],
    ['Path to the work repo', repo],
    ['Where should the queue file live?', 'same'],
    ['Where should the thinking happen', 'local'],
    ['Local model server URL', 'http://localhost:11434'],
    ['Daily spend soft limit in USD (0 = no limit)', '3'],
    ['Daily spend hard limit in USD (0 = no limit)', '7'],
  ]);
  const result = await runWizard({
    prompter,
    fetchImpl: fakeFetch(),
    envPath,
    runCommand: () => ({ status: 0, stdout: '/usr/bin/tool\n' }),
  });
  assert.equal(result.written, true);
  const { values } = await readEnvFile(envPath);
  assert.equal(values.DAILY_SOFT_USD, '3', 'the soft limit is saved');
  assert.equal(values.DAILY_HARD_USD, '7', 'the hard limit is saved');
  const summary = envSummary(values).map(([key, value]) => `${key}: ${value}`).join('\n');
  assert.match(summary, /Daily spend: slow down at \$3\.00 · stop at \$7\.00/);
});

test('the spend limits default to slow down at 2 and stop at 5', async () => {
  const repo = await gitRepo();
  const home = await mkdtemp(join(tmpdir(), 'gatelane-home-'));
  const envPath = join(home, '.env');
  const prompter = scripted([
    ['Token', '123:abc'],
    ['Path to the work repo', repo],
    ['Where should the queue file live?', 'same'],
    ['Where should the thinking happen', 'local'],
    ['Local model server URL', 'http://localhost:11434'],
  ]);
  const result = await runWizard({
    prompter,
    fetchImpl: fakeFetch(),
    envPath,
    runCommand: () => ({ status: 0, stdout: '/usr/bin/tool\n' }),
  });
  assert.equal(result.written, true);
  const { values } = await readEnvFile(envPath);
  assert.equal(values.DAILY_SOFT_USD, '2');
  assert.equal(values.DAILY_HARD_USD, '5');
});

test('a key is echoed as its first and last four characters, never whole', async () => {
  const repo = await gitRepo();
  const home = await mkdtemp(join(tmpdir(), 'gatelane-home-'));
  const envPath = join(home, '.env');
  const token = '123456789:AAHsecret-token-value-wxyz';
  const prompter = scripted([
    ['Token', token],
    ['Path to the work repo', repo],
    ['Where should the queue file live?', 'same'],
    ['Where should the thinking happen', 'openrouter'],
    ['OpenRouter API key', 'sk-or-v1-abcdefghijklmnop'],
  ]);
  const result = await runWizard({
    prompter,
    fetchImpl: fakeFetch(),
    envPath,
    runCommand: () => ({ status: 0, stdout: '/usr/bin/tool\n' }),
  });
  assert.equal(result.written, true);
  const infos = prompter.asked.filter((line) => line.startsWith('info:'));
  assert.ok(
    infos.includes(`info:Bot token ${token.slice(0, 4)}…${token.slice(-4)}`),
    'the bot token is shown as its first and last four characters',
  );
  assert.ok(infos.includes('info:OpenRouter key sk-o…mnop'));
  assert.ok(!prompter.asked.some((line) => line.includes(token)), 'the whole token is never printed');
  assert.ok(
    !prompter.asked.some((line) => line.includes('sk-or-v1-abcdefghijklmnop')),
    'the whole OpenRouter key is never printed',
  );
});

test('Magnitude is saved with its own base URL and the model its server lists', async () => {
  const repo = await gitRepo();
  const home = await mkdtemp(join(tmpdir(), 'gatelane-home-'));
  const envPath = join(home, '.env');
  const seen = [];
  const prompter = scripted([
    ['Token', '123:abc'],
    ['Path to the work repo', repo],
    ['Where should the queue file live?', 'same'],
    ['Where should the thinking happen', 'local'],
    ['Which local engine?', 'magnitude'],
  ]);
  const result = await runWizard({
    prompter,
    fetchImpl: fakeFetch({ models: ['qwen3-coder-30b'], seen }),
    envPath,
    runCommand: () => ({ status: 0, stdout: '/usr/bin/tool\n' }),
  });
  assert.equal(result.written, true);
  const { values } = await readEnvFile(envPath);
  assert.equal(values.MODEL_ORDER, 'local');
  assert.equal(
    values.LOCAL_LLM_BASE_URL,
    'http://127.0.0.1:10100/inference',
    'the engine default, not the bare host or the app root',
  );
  assert.equal(values.LOCAL_LLM_MODEL, 'qwen3-coder-30b', 'picked from the server list');
  assert.ok(
    seen.includes('http://127.0.0.1:10100/inference/v1/models'),
    'the check goes to the path Magnitude serves',
  );
});

test('a bare Magnitude host is sent back with the /inference base', async () => {
  const repo = await gitRepo();
  const home = await mkdtemp(join(tmpdir(), 'gatelane-home-'));
  const envPath = join(home, '.env');
  const seen = [];
  const fallback = fakeFetch({ models: ['qwen3-coder-30b'], seen });
  const prompter = scripted([
    ['Token', '123:abc'],
    ['Path to the work repo', repo],
    ['Where should the queue file live?', 'same'],
    ['Where should the thinking happen', 'local'],
    ['Which local engine?', 'magnitude'],
    // The mistake: the app root, which answers 404. The retry takes the base.
    ['Local model server URL', ['http://127.0.0.1:10100', 'http://127.0.0.1:10100/inference']],
    ['Try that URL again?', true],
  ]);
  const result = await runWizard({
    prompter,
    fetchImpl: async (url) => {
      const string = String(url);
      seen.push(string);
      if (string.includes('10100/v1/models')) {
        return { ok: false, status: 404, text: async () => 'not found' };
      }
      return fallback(url);
    },
    envPath,
    runCommand: () => ({ status: 0, stdout: '/usr/bin/tool\n' }),
  });
  assert.equal(result.written, true);
  const { values } = await readEnvFile(envPath);
  assert.equal(values.LOCAL_LLM_BASE_URL, 'http://127.0.0.1:10100/inference');
  assert.equal(values.LOCAL_LLM_MODEL, 'qwen3-coder-30b');
  assert.ok(
    prompter.asked.includes('info:That server keeps its API at http://127.0.0.1:10100/inference — use that base URL.'),
    'the wizard says which base to use instead of a bare 404',
  );
});

test('the wizard starts Magnitude and waits until it answers', async () => {
  const repo = await gitRepo();
  const home = await mkdtemp(join(tmpdir(), 'gatelane-home-'));
  const envPath = join(home, '.env');
  const installs = [];
  let installed = false;
  const started = [];
  const fallback = fakeFetch({ models: ['qwen3-coder-30b'] });
  const prompter = scripted([
    ['Token', '123:abc'],
    ['Path to the work repo', repo],
    ['Where should the queue file live?', 'same'],
    ['Where should the thinking happen', 'local'],
    ['Which local engine?', 'magnitude'],
    ['Start Magnitude now and keep it running after a restart?', true],
  ]);
  const result = await runWizard({
    prompter,
    fetchImpl: async (url) => {
      const string = String(url);
      if (string.includes('/inference/v1/models')) {
        if (!installed) throw new Error('connect ECONNREFUSED 127.0.0.1:10100');
        started.push(string);
        return fallback(url);
      }
      return fallback(url);
    },
    engineWaitMs: 200,
    serviceHome: home,
    installEngineService: async (args) => {
      installs.push(args);
      installed = true;
      return { ok: true, label: 'dev.gatelane.local.magnitude', path: '/Users/sam/Library/LaunchAgents/dev.gatelane.local.magnitude.plist' };
    },
    sleep: async () => {},
    envPath,
    runCommand: () => ({ status: 0, stdout: '/usr/bin/tool\n' }),
  });
  assert.equal(result.written, true);
  assert.equal(installs.length, 1, 'the engine was started once');
  assert.equal(installs[0].engine.value, 'magnitude');
  assert.ok(installs[0].binPath, 'the binary is looked up on PATH, not guessed');
  assert.ok(started.some((url) => url === 'http://127.0.0.1:10100/inference/v1/models'), 'it waited for the real model list');
  const { values } = await readEnvFile(envPath);
  assert.equal(values.LOCAL_LLM_BASE_URL, 'http://127.0.0.1:10100/inference');
  assert.equal(values.LOCAL_LLM_MODEL, 'qwen3-coder-30b', 'the model came from the server it just started');
});

test('a server that answers but is not the engine is left alone', async () => {
  const repo = await gitRepo();
  const home = await mkdtemp(join(tmpdir(), 'gatelane-home-'));
  const envPath = join(home, '.env');
  const installs = [];
  const prompter = scripted([
    ['Token', '123:abc'],
    ['Path to the work repo', repo],
    ['Where should the queue file live?', 'same'],
    ['Where should the thinking happen', 'local'],
    ['Which local engine?', 'magnitude'],
    ['Try that URL again?', false],
    ['Model id', 'qwen3-coder-30b'],
  ]);
  const result = await runWizard({
    prompter,
    fetchImpl: async (url) => {
      const string = String(url);
      if (string.includes('/models')) return { ok: false, status: 404, text: async () => 'not found' };
      return fakeFetch()(url);
    },
    engineWaitMs: 0,
    serviceHome: home,
    installEngineService: async (args) => {
      installs.push(args);
      return { ok: true, label: 'x' };
    },
    sleep: async () => {},
    envPath,
    runCommand: () => ({ status: 0, stdout: '/usr/bin/tool\n' }),
  });
  assert.equal(result.written, true);
  assert.deepEqual(installs, [], 'nothing is installed over a stranger on that port');
});

test('the queue can live in its own repo, away from the code', async () => {
  const workRepo = await gitRepo();
  const queueRepo = await gitRepo({ 'notes.md': 'queue goes here' });
  const home = await mkdtemp(join(tmpdir(), 'gatelane-home-'));
  const envPath = join(home, '.env');
  const prompter = scripted([
    ['Token', '123:abc'],
    ['Path to the work repo', workRepo],
    ['Where should the queue file live?', 'separate'],
    ['Queue repo (path or owner/repo)', queueRepo],
    ['What should I do?', 'create'],
    ['Where should the thinking happen', 'local'],
    ['Local model server URL', 'http://localhost:11434'],
  ]);

  const result = await runWizard({
    prompter,
    fetchImpl: fakeFetch(),
    envPath,
    runCommand: () => ({ status: 0, stdout: '/usr/bin/tool\n' }),
  });

  assert.equal(result.written, true);
  const { values } = await readEnvFile(envPath);
  assert.equal(values.AGENT_REPO, workRepo);
  assert.equal(values.QUEUE_REPO, queueRepo, 'the queue repo is saved on its own');
  assert.equal(values.QUEUE_FILE, 'QUEUE.md');
  assert.equal(values.QUEUE_PUSH, 'true', 'a queue that already has origin is pushed');

  const queue = await readFile(join(queueRepo, 'QUEUE.md'), 'utf8');
  assert.ok(queue.includes('Approved for Execution'));
  assert.equal(
    (await stat(join(queueRepo, '.gatelane', 'harness', 'guardrails.md'))).isFile(),
    true,
    'the harness is created beside the queue',
  );
  await assert.rejects(
    readFile(join(workRepo, '.gatelane', 'harness', 'systemprompt.md'), 'utf8'),
    'the work repo does not get a second harness',
  );
  await assert.rejects(readFile(join(workRepo, 'QUEUE.md'), 'utf8'), 'the work repo stays untouched');
});

test('the queue repo defaults to a folder next to the work repo', async () => {
  const workRepo = await gitRepo();
  const home = await mkdtemp(join(tmpdir(), 'gatelane-home-'));
  const envPath = join(home, '.env');
  const prompter = scripted([
    ['Token', '123:abc'],
    ['Path to the work repo', workRepo],
    ['Where should the queue file live?', 'separate'],
    ['Where should the thinking happen', 'local'],
    ['Local model server URL', 'http://localhost:11434'],
  ]);

  const result = await runWizard({
    prompter,
    fetchImpl: fakeFetch(),
    envPath,
    runCommand: () => ({ status: 0, stdout: '/usr/bin/tool\n' }),
  });

  assert.equal(result.written, true);
  const { values } = await readEnvFile(envPath);
  const recommended = `${workRepo}-queue`;
  assert.equal(values.QUEUE_REPO, recommended, 'the default is the sibling folder');
  assert.equal(values.QUEUE_FILE, 'QUEUE.md');
  assert.equal(values.QUEUE_PUSH, 'true');
  assert.equal((await stat(recommended)).isDirectory(), true, 'the folder was created');
  const queue = await readFile(join(recommended, 'QUEUE.md'), 'utf8');
  assert.ok(queue.includes('Approved for Execution'));
});

test('a separate queue can stay on this machine', async () => {
  const workRepo = await gitRepo();
  const parent = await mkdtemp(join(tmpdir(), 'gatelane-queue-local-'));
  const queueRepo = join(parent, 'app-queue');
  const envPath = join(parent, '.env');
  const gh = [];
  const prompter = scripted([
    ['Token', '123:abc'],
    ['Path to the work repo', workRepo],
    ['Where should the queue file live?', 'separate'],
    ['Queue repo (path or owner/repo)', queueRepo],
    ['Where should queue commits go?', 'local'],
    ['Where should the thinking happen', 'local'],
    ['Local model server URL', 'http://localhost:11434'],
  ]);
  const result = await runWizard({
    prompter,
    fetchImpl: fakeFetch(),
    envPath,
    runCommand: (cmd, args, opts) => {
      if (cmd === 'gh') {
        gh.push(args);
        return { status: 1, stdout: '', stderr: 'not signed in' };
      }
      return hostCommand(cmd, args, opts);
    },
  });
  assert.equal(result.written, true);
  const { values } = await readEnvFile(envPath);
  assert.equal(values.QUEUE_PUSH, 'false');
  assert.equal(values.QUEUE_REPO, queueRepo);
  assert.deepEqual(gh.map((args) => args[0]), ['auth']);
  assert.throws(() => execFileSync('git', ['-C', queueRepo, 'remote', 'get-url', 'origin'], { encoding: 'utf8' }));
});

test('pushing a new queue creates a private GitHub repo and sets origin', async () => {
  const workRepo = await gitRepo();
  const parent = await mkdtemp(join(tmpdir(), 'gatelane-queue-remote-'));
  const queueRepo = join(parent, 'app-queue');
  const bare = join(parent, 'origin.git');
  const envPath = join(parent, '.env');
  const gh = [];
  const prompter = scripted([
    ['Token', '123:abc'],
    ['Path to the work repo', workRepo],
    ['Where should the queue file live?', 'separate'],
    ['Queue repo (path or owner/repo)', queueRepo],
    ['Where should queue commits go?', 'origin'],
    ['Where should the thinking happen', 'local'],
    ['Local model server URL', 'http://localhost:11434'],
  ]);
  const result = await runWizard({
    prompter,
    fetchImpl: fakeFetch(),
    envPath,
    runCommand: (cmd, args, opts) => {
      if (cmd === 'gh') {
        gh.push(args);
        if (args[0] === 'auth') return { status: 1, stdout: '', stderr: 'not signed in' };
        if (args[0] === 'repo' && args[1] === 'create') {
          execFileSync('git', ['init', '--bare', '-q', '-b', 'main', bare]);
          const source = args[args.indexOf('--source') + 1];
          const remote = args[args.indexOf('--remote') + 1];
          execFileSync('git', ['-C', source, 'remote', 'add', remote, bare]);
          return { status: 0, stdout: '', stderr: '' };
        }
        return { status: 1, stdout: '', stderr: 'unexpected gh' };
      }
      return hostCommand(cmd, args, opts);
    },
  });
  assert.equal(result.written, true);
  const { values } = await readEnvFile(envPath);
  assert.equal(values.QUEUE_PUSH, 'true');
  assert.equal(values.QUEUE_REPO, queueRepo);
  const create = gh.find((args) => args[1] === 'create');
  assert.ok(create.includes('--private'));
  assert.ok(create.includes(queueRepo));
  assert.equal(execFileSync('git', ['-C', queueRepo, 'remote', 'get-url', 'origin'], { encoding: 'utf8' }).trim(), bare);
});

test('a GitHub slug is refused for the work repo, and a local path is taken', async () => {
  const repo = await gitRepo();
  const home = await mkdtemp(join(tmpdir(), 'gatelane-home-'));
  const envPath = join(home, '.env');
  let attempt = 0;
  const prompter = scripted([
    ['Token', '123:abc'],
    ['Where should the queue file live?', 'same'],
    ['Where should the thinking happen', 'local'],
    ['Local model server URL', 'http://localhost:11434'],
  ]);
  const ask = prompter.ask.bind(prompter);
  prompter.ask = async (label, options) => {
    if (label.startsWith('Path to the work repo')) {
      attempt += 1;
      return attempt === 1 ? 'someone/some-repo' : repo;
    }
    return ask(label, options);
  };

  const result = await runWizard({
    prompter,
    fetchImpl: fakeFetch(),
    envPath,
    runCommand: () => ({ status: 0, stdout: '/usr/bin/tool\n' }),
  });

  assert.equal(result.written, true);
  const { values } = await readEnvFile(envPath);
  assert.equal(values.AGENT_REPO, repo, 'the local path wins, nothing was cloned');
  assert.ok(
    prompter.asked.some((line) => /must already be on this machine/.test(line)),
    'the GitHub answer was refused with a reason',
  );
});

test('a relative path to a checkout is saved as that checkout', async () => {
  const repo = await gitRepo({ 'go.mod': 'module demo' });
  const home = await mkdtemp(join(tmpdir(), 'gatelane-home-'));
  const envPath = join(home, '.env');
  const prompter = scripted([
    ['Token', '123:abc'],
    ['Path to the work repo', `./${basename(repo)}`],
    ['Where should the queue file live?', 'same'],
    ['What should I do?', 'create'],
    ['Where should the thinking happen', 'local'],
    ['Local model server URL', 'http://localhost:11434'],
  ]);

  const result = await runWizard({
    prompter,
    fetchImpl: fakeFetch(),
    envPath,
    cwd: dirname(repo),
    runCommand: () => ({ status: 0, stdout: '/usr/bin/tool\n' }),
  });

  assert.equal(result.written, true);
  const { values } = await readEnvFile(envPath);
  assert.equal(values.AGENT_REPO, repo);
  assert.equal(values.AGENT_REPOS, undefined);
});

test('a folder of GitHub repos can be picked by name, and every pick is saved', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'gatelane-org-'));
  const alpha = await githubCheckout(parent, 'alpha', 'acme/alpha');
  const beta = await githubCheckout(parent, 'beta', 'acme/beta');
  await githubCheckout(parent, 'not-github', 'gitlab.com/acme/other', 'https://gitlab.com/acme/other.git');
  await mkdir(join(parent, 'notes'));
  const home = await mkdtemp(join(tmpdir(), 'gatelane-home-'));
  const envPath = join(home, '.env');
  const prompter = scripted([
    ['Token', '123:abc'],
    ['Path to the work repo', parent],
    ['GitHub repos in this folder', [alpha, beta]],
    ['Where should the queue file live?', 'same'],
    ['What should I do?', 'create'],
    ['Where should the thinking happen', 'local'],
    ['Local model server URL', 'http://localhost:11434'],
  ]);

  const result = await runWizard({
    prompter,
    fetchImpl: fakeFetch(),
    envPath,
    runCommand: () => ({ status: 0, stdout: '/usr/bin/tool\n' }),
  });

  assert.equal(result.written, true, prompter.asked.join('\n'));
  const { values } = await readEnvFile(envPath);
  assert.equal(values.AGENT_WORKSPACE, parent);
  assert.equal(values.AGENT_REPO, alpha);
  assert.equal(values.AGENT_REPOS, `${alpha}|${beta}`);
  const gates = JSON.parse(values.GATE_BY_REPO);
  assert.equal(gates[alpha], 'true');
  assert.equal(gates[beta], 'true');
  assert.ok(!values.AGENT_REPOS.includes('not-github'));
});

async function githubCheckout(parent, folder, slug, url = `https://github.com/${slug}.git`) {
  const path = join(parent, folder);
  await mkdir(join(path, '.git'), { recursive: true });
  await writeFile(join(path, '.git', 'config'), `[remote "origin"]\n\turl = ${url}\n`);
  return path;
}

test('the wizard can pick Hermes, sets it up and saves AGENT_CLI=hermes', async () => {
  const repo = await gitRepo();
  const home = await mkdtemp(join(tmpdir(), 'gatelane-home-'));
  const envPath = join(home, '.env');
  const hermesCalls = [];
  const installed = [];
  const runCommand = (cmd, args, opts = {}) => {
    if (cmd === 'which' || cmd === 'where') {
      const name = args[0];
      installed.push(name);
      return { status: 0, stdout: `/Users/sam/.local/bin/${name}\n`, stderr: '' };
    }
    if (String(cmd).includes('hermes')) {
      hermesCalls.push([cmd, ...args]);
      return { status: 0, stdout: '', stderr: '' };
    }
    if (cmd === 'launchctl') {
      return { status: args[0] === 'list' ? 1 : 0, stdout: '', stderr: '' };
    }
    return spawnSync(cmd, args, { ...opts, encoding: 'utf8' });
  };
  const prompter = scripted([
    ['Which agent CLI should Gatelane run?', 'hermes'],
    ['Token', '123456789:AAHsecret'],
    ['Path to the work repo', repo],
    ['Where should the queue file live?', 'same'],
    ['What should I do?', 'create'],
    ['Where should the thinking happen', 'openrouter'],
    ['OpenRouter API key', 'sk-or-secret-key-123456'],
  ]);
  const result = await runWizard({
    prompter,
    fetchImpl: fakeFetch(),
    envPath,
    home,
    runCommand,
  });
  assert.equal(result.written, true, prompter.asked.join('\n'));
  const { values } = await readEnvFile(envPath);
  assert.equal(values.AGENT_CLI, 'hermes');
  assert.equal(values.HERMES_COMMAND, 'hermes');
  assert.equal(values.CLINE_COMMAND, undefined);
  assert.ok(installed.includes('hermes'), 'the wizard looks for the hermes binary');
  assert.ok(!installed.includes('cline'), 'the wizard does not require cline when Hermes is picked');
  const profileName = bridgeProfileName({ TELEGRAM_BOT_TOKEN: '123456789:AAHsecret' });
  assert.deepEqual(hermesCalls, [
    ['hermes', 'computer-use', 'status'],
    ['hermes', 'computer-use', 'permissions', 'status', '--json'],
    ['hermes', 'config', 'set', 'model.provider', 'openrouter'],
    ['hermes', 'config', 'set', 'model.default', RANKED_TOP],
    ['hermes', 'profile', 'create', profileName, '--clone', '--no-alias'],
    ['hermes', '--profile', profileName, 'gateway', 'install', '--start-now', '--start-on-login'],
    ['hermes', '--profile', profileName, 'cron', 'create', '15m', '--name', 'Gatelane guardrail watchdog', '--no-agent', '--script', 'gatelane-watchdog.sh', '--no-wrap-response', '--deliver', 'telegram:8614315'],
    ['hermes', '--profile', profileName, 'tools', 'enable', 'computer_use', '--platform', 'cli'],
    ['hermes', 'tools', 'enable', 'computer_use', '--platform', 'cli'],
  ]);
  const infos = prompter.asked.join('\n');
  assert.match(infos, /passes OPENROUTER_API_KEY from \.env to Hermes/);
});

test('the wizard offers to index with CodeGraph and wires the Cline MCP server', async () => {
  const repo = await gitRepo();
  const home = await mkdtemp(join(tmpdir(), 'gatelane-home-'));
  const envPath = join(home, '.env');
  const calls = [];
  const runCommand = (cmd, args, opts = {}) => {
    calls.push({ cmd, args, opts });
    if (cmd === 'which' || cmd === 'where') {
      return { status: 0, stdout: `/usr/bin/${args[0]}\n`, stderr: '' };
    }
    return { status: 0, stdout: '', stderr: '' };
  };
  const prompter = scripted([
    ['Which agent CLI should Gatelane run?', 'cline'],
    ['Token', '123456789:AAHsecret'],
    ['Path to the work repo', repo],
    ['Where should the queue file live?', 'same'],
    ['What should I do?', 'create'],
    ['Where should the thinking happen', 'openrouter'],
    ['OpenRouter API key', '***'],
    ['Optional budget in USD for this key', ''],
    ['Build a local code-graph index', true],
  ]);
  const result = await runWizard({
    prompter,
    fetchImpl: fakeFetch(),
    envPath,
    home,
    configEnv: {},
    runCommand,
  });

  assert.equal(result.written, true, prompter.asked.join('\n'));
  const init = calls.find((call) => call.cmd === 'codegraph' && call.args[0] === 'init');
  assert.ok(init, 'codegraph init ran for the work repo');
  assert.deepEqual(init.args, ['init', '-y', '--local-only']);
  assert.equal(init.opts.cwd, repo);
  assert.equal(init.opts.env.CODEGRAPH_TELEMETRY, '0');
  assert.deepEqual(result.codeGraph.indexed, [repo]);

  const settingsPath = join(home, '.cline', 'data', 'settings', 'cline_mcp_settings.json');
  const settings = JSON.parse(await readFile(settingsPath, 'utf8'));
  assert.equal(settings.mcpServers.codegraph.command, 'codegraph');
  assert.deepEqual(settings.mcpServers.codegraph.args, ['serve', '--mcp', '--no-telemetry']);
  assert.deepEqual(settings.mcpServers.codegraph.autoApprove, ['codegraph_explore']);
});

test('the wizard wires the CodeGraph MCP server into Hermes when Hermes is picked', async () => {
  const repo = await gitRepo();
  const home = await mkdtemp(join(tmpdir(), 'gatelane-home-'));
  const envPath = join(home, '.env');
  const calls = [];
  const runCommand = (cmd, args, opts = {}) => {
    calls.push({ cmd, args, opts });
    if (cmd === 'which' || cmd === 'where') {
      return { status: 0, stdout: `/usr/bin/${args[0]}\n`, stderr: '' };
    }
    return { status: 0, stdout: '', stderr: '' };
  };
  const prompter = scripted([
    ['Which agent CLI should Gatelane run?', 'hermes'],
    ['Token', '123456789:AAHsecret'],
    ['Path to the work repo', repo],
    ['Where should the queue file live?', 'same'],
    ['What should I do?', 'create'],
    ['Where should the thinking happen', 'openrouter'],
    ['OpenRouter API key', 'sk-or-test-key'],
    ['Optional budget in USD for this key', ''],
    ['Build a local code-graph index', true],
  ]);
  const result = await runWizard({
    prompter,
    fetchImpl: fakeFetch(),
    envPath,
    home,
    configEnv: {},
    runCommand,
  });

  assert.equal(result.written, true, prompter.asked.join('\n'));
  assert.deepEqual(result.codeGraph.indexed, [repo]);
  const mcp = calls.find((call) => call.cmd === 'hermes' && call.args[0] === 'mcp');
  assert.ok(mcp, 'hermes mcp add ran');
  assert.deepEqual(mcp.args, [
    'mcp', 'add', 'codegraph', '--command', 'codegraph', '--args', 'serve', '--mcp', '--no-telemetry',
  ]);
  assert.equal(mcp.opts.input, 'y\n');
  await assert.rejects(readFile(join(home, '.cline', 'data', 'settings', 'cline_mcp_settings.json'), 'utf8'), {
    code: 'ENOENT',
  });
});

test('declining the CodeGraph offer leaves the repo and Cline settings untouched', async () => {
  const repo = await gitRepo();
  const home = await mkdtemp(join(tmpdir(), 'gatelane-home-'));
  const envPath = join(home, '.env');
  const calls = [];
  const runCommand = (cmd, args, opts = {}) => {
    calls.push({ cmd, args, opts });
    if (cmd === 'which' || cmd === 'where') {
      return { status: 0, stdout: `/usr/bin/${args[0]}\n`, stderr: '' };
    }
    return { status: 0, stdout: '', stderr: '' };
  };
  const prompter = scripted([
    ['Token', '123456789:AAHsecret'],
    ['Path to the work repo', repo],
    ['Where should the queue file live?', 'same'],
    ['What should I do?', 'create'],
    ['Where should the thinking happen', 'openrouter'],
    ['OpenRouter API key', 'sk-or-test-key'],
    ['Optional budget in USD for this key', ''],
  ]);
  const result = await runWizard({
    prompter,
    fetchImpl: fakeFetch(),
    envPath,
    home,
    configEnv: {},
    runCommand,
  });

  assert.equal(result.written, true, prompter.asked.join('\n'));
  assert.equal(result.codeGraph.asked, true);
  assert.deepEqual(result.codeGraph.indexed, []);
  assert.ok(!calls.some((call) => call.cmd === 'codegraph'), 'no indexing runs when declined');
  await assert.rejects(readFile(join(home, '.cline', 'data', 'settings', 'cline_mcp_settings.json'), 'utf8'), {
    code: 'ENOENT',
  });
});

test('the wizard installs CUADriver and enables Computer Use when chosen', async () => {
  const repo = await gitRepo();
  const home = await mkdtemp(join(tmpdir(), 'gatelane-home-'));
  const envPath = join(home, '.env');
  const calls = [];
  let cuaInstalled = false;
  const runCommand = (cmd, args) => {
    calls.push({ cmd, args });
    if (cmd === 'which' || cmd === 'where') {
      return { status: 0, stdout: `/usr/bin/${args[0]}\n`, stderr: '' };
    }
    if (cmd === 'hermes' && args[0] === 'computer-use' && args[1] === 'status') {
      return cuaInstalled
        ? { status: 0, stdout: 'cua-driver: installed at /opt/cua-driver (0.52.0)\n', stderr: '' }
        : { status: 1, stdout: 'cua-driver: not installed\n', stderr: '' };
    }
    if (cmd === 'hermes' && args[0] === 'computer-use' && args[1] === 'install') {
      cuaInstalled = true;
      return { status: 0, stdout: 'installed\n', stderr: '' };
    }
    if (cmd === 'hermes' && args[0] === 'computer-use' && args[1] === 'permissions') {
      return {
        status: 0,
        stdout: JSON.stringify({ installed: true, ready: true, accessibility: true, screen_recording: true }),
        stderr: '',
      };
    }
    return { status: 0, stdout: 'Enabled: computer_use\n', stderr: '' };
  };
  const prompter = scripted([
    ['Token', '123456789:AAHsecret'],
    ['Path to the work repo', repo],
    ['Where should the queue file live?', 'same'],
    ['What should I do?', 'create'],
    ['Where should the thinking happen', 'openrouter'],
    ['OpenRouter API key', '***'],
    ['Optional budget in USD for this key', ''],
    ['Give the agent control of this computer', true],
  ]);
  const result = await runWizard({
    prompter,
    fetchImpl: fakeFetch(),
    envPath,
    home,
    configEnv: {},
    runCommand,
  });

  assert.equal(result.written, true, prompter.asked.join('\n'));
  const { values } = await readEnvFile(envPath);
  assert.equal(values.COMPUTER_USE, 'true');
  assert.ok(
    calls.some((call) => call.cmd === 'hermes' && call.args[0] === 'computer-use' && call.args[1] === 'install'),
    'CUADriver was installed through Hermes',
  );
  const enables = calls.filter((call) => call.args.includes('tools') && call.args.includes('computer_use'));
  assert.equal(enables.length, 2, 'enabled for the default profile and the bridge profile');
  assert.ok(enables.some((call) => call.args[0] === '--profile'), 'one call targets the bridge profile');
});
