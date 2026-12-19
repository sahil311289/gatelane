import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  agentBackend,
  agentCommand,
  buildHermesArgs,
  extractHermesUsage,
  hermesEnv,
  hermesReasoning,
  hermesSessionName,
  hermesSpeech,
  parseHermesUsage,
} from '../src/hermes.mjs';
import { runCline } from '../src/cline.mjs';
import { readRules, runOneOff } from '../src/runs.mjs';

test('the agent backend defaults to cline and switches on AGENT_CLI=hermes', () => {
  assert.equal(agentBackend({}), 'cline');
  assert.equal(agentBackend({ AGENT_CLI: 'cline' }), 'cline');
  assert.equal(agentBackend({ AGENT_CLI: 'hermes' }), 'hermes');
  assert.equal(agentBackend({ AGENT_CLI: ' Hermes ' }), 'hermes');
  assert.equal(agentCommand({}), 'cline');
  assert.equal(agentCommand({ AGENT_CLI: 'hermes' }), 'hermes');
  assert.equal(agentCommand({ AGENT_CLI: 'hermes', HERMES_COMMAND: '/opt/hermes' }), '/opt/hermes');
});

test('hermes args run one-shot with usage file and a named chat session', () => {
  const task = buildHermesArgs({
    prompt: 'do it',
    model: 'deepseek/deepseek-v4.1-flash-1214',
    provider: 'openrouter',
    thinking: 'high',
    usageFile: '/tmp/u.json',
  });
  assert.deepEqual(task, [
    '--provider', 'openrouter',
    '--model', 'deepseek/deepseek-v4.1-flash-1214',
    '--reasoning', 'high',
    '--usage-file', '/tmp/u.json',
    '--yolo',
    '-z', 'do it',
  ]);

  const chat = buildHermesArgs({
    prompt: 'why?',
    model: 'm',
    provider: 'openrouter',
    thinking: 'low',
    system: 'Be brief.',
    sessionName: 'gatelane-abc',
  });
  assert.equal(chat[0], 'chat');
  assert.equal(chat[chat.indexOf('--continue') + 1], 'gatelane-abc');
  assert.ok(chat.includes('--create-if-missing'));
  assert.ok(chat.includes('--oneshot'));
  assert.ok(chat.includes('-Q'));
  assert.equal(chat[chat.indexOf('-q') + 1], 'Be brief.\n\nwhy?');
  assert.ok(!chat.includes('--model'), 'Hermes refuses model overrides with a named session');
  assert.ok(!chat.includes('--provider'));
  assert.ok(!chat.includes('--reasoning'));
});

test('hermes reasoning uses the same levels the bridge saves', () => {
  assert.equal(hermesReasoning({}), 'high');
  assert.equal(hermesReasoning({ REASONING_EFFORT: 'xhigh' }), 'xhigh');
  assert.equal(hermesReasoning({ REASONING_EFFORT: 'none' }), 'none');
});

test('hermes speech drops a session_id trailer and keeps the answer', () => {
  assert.equal(hermesSpeech('Done.\n\nsession_id: local-123\n'), 'Done.');
  assert.equal(hermesSpeech('only text'), 'only text');
  assert.match(hermesSessionName({ TELEGRAM_BOT_TOKEN: '123:abc' }, '42'), /^gatelane-[0-9a-f]{12}$/);
  assert.notEqual(
    hermesSessionName({ TELEGRAM_BOT_TOKEN: '123:abc' }, '42'),
    hermesSessionName({ TELEGRAM_BOT_TOKEN: '123:abc' }, '43'),
  );
  const env = hermesEnv({ OPENROUTER_API_KEY: 'sk-or-x' }, { PATH: '/bin' });
  assert.equal(env.OPENROUTER_API_KEY, 'sk-or-x');
  assert.equal(env.PATH, '/bin');
});

test('hermes usage JSON maps to the bridge counters and is removed after reading', async () => {
  const parsed = parseHermesUsage({
    input_tokens: 11712,
    output_tokens: 2,
    reasoning_tokens: 5,
    estimated_cost_usd: 0.000368,
    api_calls: 1,
  });
  assert.deepEqual(parsed, {
    ok: true,
    inputTokens: 11712,
    outputTokens: 2,
    reasoningTokens: 5,
    peakInputTokens: 11712,
    cost: 0.000368,
    calls: 1,
  });
  assert.equal(parseHermesUsage('not json').ok, false);

  const dir = await mkdtemp(join(tmpdir(), 'gatelane-hermes-'));
  const file = join(dir, 'usage.json');
  await writeFile(file, JSON.stringify({ input_tokens: 10, output_tokens: 4, api_calls: 1 }));
  const usage = await extractHermesUsage(file);
  assert.equal(usage.ok, true);
  assert.equal(usage.outputTokens, 4);
  await assert.rejects(readFile(file, 'utf8'), 'the usage file is cleaned up');
});

test('a hermes run keeps its answer on stdout and its diagnostics off it', async () => {
  const result = await runCline({
    command: process.execPath,
    args: ['-e', "console.log('answer'); console.error('noise'); console.error('session_id: x')"],
    mergeStderr: false,
    label: 'hermes',
    timeoutMs: 10_000,
  });
  assert.equal(result.ok, true);
  assert.equal(result.output.trim(), 'answer');
});

test('hermes loads AGENTS.md next to .clinerules', async () => {
  const repo = await mkdtemp(join(tmpdir(), 'gatelane-rules-'));
  await mkdir(join(repo, '.git'));
  await writeFile(join(repo, '.clinerules'), 'Never commit to main.');
  await writeFile(join(repo, 'AGENTS.md'), 'Run the tests first.');
  const hermesRules = await readRules({ AGENT_CLI: 'hermes', AGENT_REPO: repo, AGENT_REPOS: repo }, {});
  assert.match(hermesRules, /Never commit to main\./);
  assert.match(hermesRules, /Run the tests first\./);
  const clineRules = await readRules({ AGENT_REPO: repo, AGENT_REPOS: repo }, {});
  assert.match(clineRules, /Never commit to main\./);
  assert.doesNotMatch(clineRules, /Run the tests first\./);
});

test('a hermes chat turn runs the hermes chat command, not the Cline hub', async () => {
  const repo = await mkdtemp(join(tmpdir(), 'gatelane-hermes-chat-'));
  await mkdir(join(repo, '.git'));
  const state = {};
  const seen = [];
  const ctx = {
    values: {
      AGENT_CLI: 'hermes',
      AGENT_REPO: repo,
      TELEGRAM_CHAT_ID: '42',
      OPENROUTER_CODING_MODEL: 'deepseek/deepseek-v4.1-flash-1214',
      REASONING_EFFORT: 'high',
    },
    state,
    telegram: null,
    log: () => {},
    runCline: async (payload) => {
      seen.push(payload);
      return { ok: true, output: 'Hermes says hi\n\nsession_id: local-1\n', exitCode: 0 };
    },
  };
  const result = await runOneOff({ ctx, text: 'hello there' });
  const reply = await result.follow();
  assert.equal(reply, 'Hermes says hi');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].command, 'hermes');
  assert.equal(seen[0].mergeStderr, false);
  assert.equal(seen[0].args[0], 'chat');
  assert.ok(seen[0].args.includes('--continue'));
  assert.ok(seen[0].args.includes('--create-if-missing'));
  assert.match(seen[0].args.at(-1), /hello there/);
});
