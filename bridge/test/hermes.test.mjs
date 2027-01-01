import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  agentBackend,
  agentCommand,
  bridgeHermesHome,
  bridgeProfileName,
  buildHermesArgs,
  extractHermesUsage,
  hermesBaseUrl,
  hermesEnv,
  hermesReasoning,
  hermesSessionName,
  hermesSpeech,
  parseHermesStream,
  parseHermesUsage,
} from '../src/hermes.mjs';
import { runCline } from '../src/cline.mjs';
import { createBridge } from '../src/bridge.mjs';
import { readCostUsage } from '../src/usage.mjs';
import { readRules, runOneOff, runStart, sessionSignature, toolActivity } from '../src/runs.mjs';

test('the agent backend defaults to hermes and switches on AGENT_CLI=cline', () => {
  assert.equal(agentBackend({}), 'hermes');
  assert.equal(agentBackend({ AGENT_CLI: 'hermes' }), 'hermes');
  assert.equal(agentBackend({ AGENT_CLI: ' Hermes ' }), 'hermes');
  assert.equal(agentBackend({ AGENT_CLI: 'cline' }), 'cline');
  assert.equal(agentCommand({}), 'hermes');
  assert.equal(agentCommand({ AGENT_CLI: 'cline' }), 'cline');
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
    '--usage-file', '/tmp/u.json',
    'chat',
    '--provider', 'openrouter',
    '--model', 'deepseek/deepseek-v4.1-flash-1214',
    '--reasoning', 'high',
    '--ignore-rules',
    '--yolo',
    '--oneshot',
    '-Q',
    '--format', 'stream-json',
    '-q', 'do it',
  ]);

  const chat = buildHermesArgs({
    prompt: 'why?',
    model: 'm',
    provider: 'openrouter',
    thinking: 'low',
    system: 'Be brief.',
    sessionName: 'gatelane-abc',
    usageFile: '/tmp/chat-u.json',
  });
  assert.deepEqual(chat.slice(0, 3), ['--usage-file', '/tmp/chat-u.json', 'chat']);
  assert.equal(chat[chat.indexOf('--continue') + 1], 'gatelane-abc');
  assert.ok(chat.includes('--create-if-missing'));
  assert.ok(chat.includes('--oneshot'));
  assert.ok(chat.includes('-Q'));
  assert.ok(chat.includes('--ignore-rules'), 'the prompt already carries the rules');
  assert.equal(chat[chat.indexOf('--format') + 1], 'stream-json');
  assert.equal(chat[chat.indexOf('-q') + 1], 'Be brief.\n\nwhy?');
  assert.equal(chat[chat.indexOf('--model') + 1], 'm', 'the bridge model travels with the chat session');
  assert.equal(chat[chat.indexOf('--provider') + 1], 'openrouter');
  assert.equal(chat[chat.indexOf('--reasoning') + 1], 'low');

  const local = buildHermesArgs({
    prompt: 'why?',
    model: 'qwen2.5-coder:7b',
    provider: 'custom',
    baseUrl: 'http://127.0.0.1:11434/v1',
    sessionName: 'gatelane-local',
  });
  assert.equal(local[local.indexOf('--provider') + 1], 'custom');
  assert.equal(local[local.indexOf('--model') + 1], 'qwen2.5-coder:7b');
  assert.equal(local[local.indexOf('--base-url') + 1], 'http://127.0.0.1:11434/v1');
});

test('hermes stream-json yields the answer, tool activity and token usage', () => {
  const output = [
    JSON.stringify({ type: 'system', subtype: 'init' }),
    JSON.stringify({ type: 'tool_use', name: 'terminal', input: { command: 'ls' } }),
    JSON.stringify({ type: 'text', text: 'Done.' }),
    JSON.stringify({ type: 'result', text: 'All done.', tokens: { input: 12000, output: 30 } }),
  ].join('\n');
  const parsed = parseHermesStream(output);
  assert.equal(parsed.stream, true);
  assert.equal(parsed.speech, 'All done.');
  assert.equal(parsed.sawTool, true);
  assert.deepEqual(parsed.tools, ['terminal']);
  assert.equal(parsed.usage.ok, true);
  assert.equal(parsed.usage.inputTokens, 12000);
  assert.equal(parsed.usage.outputTokens, 30);
  assert.equal(parsed.usage.peakInputTokens, 12000);
  assert.equal(parseHermesStream('plain answer').speech, 'plain answer');
});

test('hermes reasoning uses the same levels the bridge saves', () => {
  assert.equal(hermesReasoning({}), 'high');
  assert.equal(hermesReasoning({ REASONING_EFFORT: 'xhigh' }), 'xhigh');
  assert.equal(hermesReasoning({ REASONING_EFFORT: 'none' }), 'none');
});

test('tool activity becomes one short readable progress line', () => {
  assert.equal(toolActivity('terminal', { command: 'npm test -- --runInBand' }), 'running npm test -- --runInBand');
  assert.equal(toolActivity('read_file', { path: 'bridge/src/runs.mjs' }), 'reading bridge/src/runs.mjs');
  assert.match(toolActivity('terminal', { command: 'x'.repeat(200) }), /^running x{50,}…$/);
  assert.equal(toolActivity('search_files', { pattern: 'profile|progress' }), 'searching for "profile|progress"');
  assert.equal(toolActivity('delegate_task', {}), 'delegating a subtask');
  assert.equal(toolActivity('some_custom_tool', {}), 'some custom tool');
});

test('a long hermes chat posts periodic status messages so the chat notifies the user', async () => {
  const repo = await mkdtemp(join(tmpdir(), 'gatelane-hermes-heartbeat-'));
  await mkdir(join(repo, '.git'));
  const sends = [];
  const edits = [];
  const telegram = {
    async send(text, opts = {}) {
      sends.push({ text, replyTo: Number(opts.replyTo) || 0 });
      return { ok: true, result: { message_id: 40 + sends.length } };
    },
    async edit(id, text) {
      edits.push({ id, text });
      return { ok: true };
    },
    async typing() { return { ok: true }; },
    async react() { return { ok: true }; },
  };
  const tool = JSON.stringify({ type: 'tool_use', name: 'read_file', input: { path: 'src/app.js' } });
  const done = streamOutput({ text: 'Done.', tools: ['read_file'] });
  const ctx = {
    values: {
      AGENT_CLI: 'hermes',
      TELEGRAM_CHAT_ID: '42',
      AGENT_REPO: repo,
      OPENROUTER_CODING_MODEL: 'deepseek/deepseek-v4.1-flash-1214',
      KEEP_GOING_NUDGES: '0',
      HEARTBEAT_MINUTES: '0.002',
    },
    state: {},
    telegram,
    log: () => {},
    liveTiming: { startMs: 20, tickMs: 50, editMs: 0 },
    runCline: async (payload) => {
      payload.onOutput(`{"type":"system","subtype":"init"}\n${tool}\n`);
      await new Promise((resolve) => setTimeout(resolve, 320));
      payload.onOutput(done);
      return { ok: true, exitCode: 0, output: done };
    },
  };
  await (await runOneOff({ ctx, text: 'work on the calendar add' })).follow();
  const heartbeat = sends.find((s) => /Still working: work on the calendar add/.test(s.text));
  assert.ok(heartbeat, 'a separate status message was posted while the turn was still working');
  assert.match(heartbeat.text, /Step 1: reading src\/app\.js/);
  assert.ok(edits.some((e) => /^Done\./.test(e.text)), 'the final answer still arrives');
  assert.ok(edits.length > 0, 'the live bubble kept updating too');
});

test('hermes chat shows a readable tool step in its live bubble, never the raw json', async () => {
  const repo = await mkdtemp(join(tmpdir(), 'gatelane-hermes-live-'));
  await mkdir(join(repo, '.git'));
  const sent = [];
  const edits = [];
  const telegram = {
    async send(text) {
      sent.push(text);
      return { ok: true, result: { message_id: 9 } };
    },
    async edit(id, text) {
      edits.push({ id, text });
      return { ok: true };
    },
    async typing() {
      return { ok: true };
    },
    async react() {
      return { ok: true };
    },
  };
  const events = [
    JSON.stringify({ type: 'system', subtype: 'init' }),
    JSON.stringify({ type: 'tool_use', name: 'read_file', input: { path: 'bridge/src/runs.mjs' } }),
    JSON.stringify({ type: 'text', text: 'Done.' }),
    JSON.stringify({ type: 'result', text: 'Done.', tokens: { input: 1200, output: 12 } }),
  ].join('\n');
  const ctx = {
    values: {
      AGENT_CLI: 'hermes',
      AGENT_REPO: repo,
      TELEGRAM_CHAT_ID: '42',
      OPENROUTER_CODING_MODEL: 'deepseek/deepseek-v4.1-flash-1214',
      KEEP_GOING_NUDGES: '0',
    },
    state: {},
    telegram,
    log: () => {},
    runCline: async (payload) => {
      payload.onOutput(`${events.split('\n').slice(0, 2).join('\n')}\n`);
      await new Promise((resolve) => setTimeout(resolve, 420));
      payload.onOutput(`${events.split('\n').slice(2).join('\n')}\n`);
      await new Promise((resolve) => setTimeout(resolve, 120));
      return { ok: true, output: events, exitCode: 0 };
    },
  };
  const reply = await (await runOneOff({ ctx, text: 'look at it' })).follow();
  assert.equal(reply, '');
  assert.match(sent[0], /Step 1: reading bridge\/src\/runs\.mjs/);
  assert.doesNotMatch(sent.join('\n'), /"type":"tool_use"/);
  assert.match(edits.at(-1).text, /^Done\./);
});

test('hermes pins the cloud base url so a stale global config cannot hijack it', () => {
  assert.equal(hermesBaseUrl({}, 'openrouter'), 'https://openrouter.ai/api/v1');
  assert.equal(hermesBaseUrl({ LOCAL_LLM_BASE_URL: 'http://127.0.0.1:11434/v1' }, 'custom'), 'http://127.0.0.1:11434/v1');
  assert.equal(hermesBaseUrl({}, 'custom'), '');
  assert.equal(hermesBaseUrl({}, 'something-else'), '');
  assert.match(sessionSignature({}), /\|v6$/);
});

test('hermes speech drops a session_id trailer and keeps the answer', () => {
  assert.equal(hermesSpeech('Done.\n\nsession_id: local-123\n'), 'Done.');
  assert.equal(hermesSpeech('only text'), 'only text');
  assert.equal(hermesSpeech('Done.\nSession: local-123\n'), 'Done.');
  const cutOff = [
    JSON.stringify({ type: 'system', subtype: 'init' }),
    JSON.stringify({ type: 'tool_use', name: 'terminal', input: { command: 'ls' } }),
    JSON.stringify({ type: 'tool_result', name: 'terminal', output: '{"output":"x"}', is_error: false }),
    JSON.stringify({ type: 'tool_use', name: 'terminal', input: { command: 'pwd' } }),
    'Session: local-123',
  ].join('\n');
  const parsed = parseHermesStream(cutOff);
  assert.equal(parsed.stream, true);
  assert.equal(parsed.speech, '', 'a cut-off stream never leaks tool events as chat');
  assert.deepEqual(parsed.tools, ['terminal', 'terminal']);
  assert.equal(hermesSpeech(cutOff), '');
  assert.equal(
    hermesSpeech('Plain answer.\n{"type":"tool_result"\nsession_id: local-1'),
    'Plain answer.',
  );
  assert.match(hermesSessionName({ TELEGRAM_BOT_TOKEN: '123:abc' }, '42'), /^gatelane-[0-9a-f]{12}$/);
  assert.notEqual(
    hermesSessionName({ TELEGRAM_BOT_TOKEN: '123:abc' }, '42'),
    hermesSessionName({ TELEGRAM_BOT_TOKEN: '123:abc' }, '43'),
  );
  const env = hermesEnv({ OPENROUTER_API_KEY: 'sk-or-x' }, { PATH: '/bin' });
  assert.equal(env.OPENROUTER_API_KEY, 'sk-or-x');
  assert.equal(env.PATH, '/bin');
  assert.equal(env.HERMES_HOME, undefined);
});

test('every bridge runs Hermes in its own profile so its crons report back to it', () => {
  const values = { TELEGRAM_BOT_TOKEN: '777:bot', OPENROUTER_API_KEY: 'sk-or-x' };
  const name = bridgeProfileName(values);
  const env = hermesEnv(values, { PATH: '/bin', HOME: '/tmp/home' });
  assert.equal(env.HERMES_HOME, join('/tmp/home', '.hermes', 'profiles', name));
  assert.equal(env.HERMES_HOME, bridgeHermesHome(values, '/tmp/home'));
  assert.match(env.HERMES_HOME, /gatelane-[0-9a-f]{12}$/);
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
  const clineRules = await readRules({ AGENT_CLI: 'cline', AGENT_REPO: repo, AGENT_REPOS: repo }, {});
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
      const file = payload.args[payload.args.indexOf('--usage-file') + 1];
      if (file) {
        await writeFile(
          file,
          JSON.stringify({ input_tokens: 12000, output_tokens: 200, reasoning_tokens: 10, estimated_cost_usd: 0.0016, api_calls: 1 }),
        );
      }
      return { ok: true, output: 'Hermes says hi\n\nsession_id: local-1\n', exitCode: 0 };
    },
  };
  const result = await runOneOff({ ctx, text: 'hello there' });
  const reply = await result.follow();
  assert.equal(reply, 'Hermes says hi');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].command, 'hermes');
  assert.equal(seen[0].mergeStderr, false);
  assert.equal(seen[0].args[0], '--usage-file');
  assert.equal(seen[0].args[2], 'chat');
  assert.ok(seen[0].args.includes('--continue'));
  assert.ok(seen[0].args.includes('--create-if-missing'));
  assert.equal(seen[0].args[seen[0].args.indexOf('--provider') + 1], 'openrouter');
  assert.equal(seen[0].args[seen[0].args.indexOf('--model') + 1], 'deepseek/deepseek-v4.1-flash-1214');
  assert.equal(seen[0].args[seen[0].args.indexOf('--reasoning') + 1], 'high');
  assert.equal(seen[0].args[seen[0].args.indexOf('--base-url') + 1], 'https://openrouter.ai/api/v1');
  assert.match(seen[0].args.at(-1), /hello there/);
  const cost = await readCostUsage({ QUEUE_REPO: repo });
  assert.equal(cost.inputTokens, 12000);
  assert.equal(cost.outputTokens, 200);
  assert.equal(cost.reasoningTokens, 10);
  assert.equal(cost.cost, 0.0016);
  assert.equal(cost.calls, 1);
});

function streamOutput({ text = 'Done.', input = 1000, output = 10, tools = [] } = {}) {
  return [
    JSON.stringify({ type: 'system', subtype: 'init' }),
    ...tools.map((name) => JSON.stringify({ type: 'tool_use', name })),
    JSON.stringify({ type: 'text', text }),
    JSON.stringify({ type: 'result', text, tokens: { input, output } }),
  ].join('\n');
}

const LONG_RULES = [
  '# Rules',
  '',
  ...Array.from(
    { length: 60 },
    (_, i) => `- **Rule ${i}:** Do the thing number ${i}. EXPLANATION_MARKER ${'this sentence is the detail behind the rule and costs tokens every turn. '.repeat(2)}`,
  ),
].join('\n');

async function hermesTaskWorkspace(task = 'Add a health endpoint') {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-hermes-task-'));
  await writeFile(
    join(dir, 'QUEUE.md'),
    [
      '# Tasks',
      '',
      '### Approved for Execution',
      '',
      `1. ${task}`,
      '',
      '### In Progress',
      '',
      '_Empty._',
      '',
      '### Done',
      '',
      '### Backlog',
      '',
    ].join('\n'),
  );
  await writeFile(join(dir, '.clinerules'), LONG_RULES);
  await writeFile(join(dir, 'AGENTS.md'), `# Agent rules\n${LONG_RULES}`);
  return dir;
}

function hermesTaskCtx(dir, { values = {}, ran = [], state = {} } = {}) {
  return {
    values: {
      AGENT_CLI: 'hermes',
      HERMES_COMMAND: 'hermes',
      QUEUE_REPO: dir,
      QUEUE_FILE: 'QUEUE.md',
      AGENT_REPO: dir,
      GATE_COMMAND: 'true',
      BRANCH_PREFIX: 'agent/',
      MODEL_ORDER: 'openrouter',
      OPENROUTER_CODING_MODEL: 'deepseek/deepseek-v4.1-flash-1214',
      ...values,
    },
    state,
    log: () => {},
    syncRepos: async () => ({ repos: [] }),
    git: null,
    runCline: async ({ args }) => {
      ran.push(args);
      return { ok: true, output: 'did the work', exitCode: 0 };
    },
    runGate: async () => ({ ok: true, output: 'ok' }),
  };
}

test('hermes tasks use the token-savings prompt and pass --ignore-rules', async () => {
  const leanDir = await hermesTaskWorkspace();
  const leanRan = [];
  await runStart({ ctx: hermesTaskCtx(leanDir, { values: { TOKEN_SAVINGS: 'on' }, ran: leanRan }), target: 'next' });
  const args = leanRan[0];
  assert.ok(args.includes('--ignore-rules'), 'Hermes must not load AGENTS.md a second time');
  assert.equal(args[0], '--usage-file');
  assert.equal(args[2], 'chat');
  assert.equal(args[args.indexOf('--format') + 1], 'stream-json');
  assert.ok(args.includes('--oneshot'));
  const prompt = args.at(-1);
  assert.doesNotMatch(prompt, /EXPLANATION_MARKER/, 'the rulebook is sent as a digest');
  assert.match(prompt, /toolrun\.mjs --script/, 'the batched tool runner is offered');
  assert.equal(args.includes('-q'), true);
  assert.ok((await readFile(join(leanDir, '.gatelane', 'ledger.json'), 'utf8')).includes('Add a health endpoint'));

  const fullDir = await hermesTaskWorkspace();
  const fullRan = [];
  await runStart({ ctx: hermesTaskCtx(fullDir, { values: { TOKEN_SAVINGS: 'off' }, ran: fullRan }), target: 'next' });
  assert.match(fullRan[0].at(-1), /EXPLANATION_MARKER/, 'savings off: the whole rulebook');
  await assert.rejects(readFile(join(fullDir, '.gatelane', 'ledger.json'), 'utf8'));
});

test('hermes chat records usage and rotates after SESSION_MAX_TURNS with a compact handoff', async () => {
  const repo = await mkdtemp(join(tmpdir(), 'gatelane-hermes-rotate-'));
  await mkdir(join(repo, '.git'));
  const state = {};
  const seen = [];
  let call = 0;
  const ctx = {
    values: {
      AGENT_CLI: 'hermes',
      AGENT_REPO: repo,
      TELEGRAM_CHAT_ID: '42',
      OPENROUTER_CODING_MODEL: 'deepseek/deepseek-v4.1-flash-1214',
      SESSION_MAX_TURNS: '1',
      SESSION_MAX_INPUT_TOKENS: '100000',
      KEEP_GOING_NUDGES: '0',
      TOKEN_SAVINGS: 'on',
    },
    state,
    telegram: null,
    log: () => {},
    runCline: async (payload) => {
      seen.push(payload);
      call += 1;
      return {
        ok: true,
        exitCode: 0,
        output: streamOutput({
          text: call === 1 ? 'First answer.' : 'Second answer.',
          input: call === 1 ? 5000 : 6000,
          output: 20,
          tools: ['terminal'],
        }),
      };
    },
  };
  const first = await (await runOneOff({ ctx, text: 'first question' })).follow();
  assert.equal(first, 'First answer.');
  assert.equal(state.sessionTurns['42'], 1);
  assert.equal(state.sessionUsage['42'].maxInputTokens, 5000, 'stream tokens are recorded for /usage');

  const second = await (await runOneOff({ ctx, text: 'second question' })).follow();
  assert.equal(second, 'Second answer.');
  const nameOf = (payload) => payload.args[payload.args.indexOf('--continue') + 1];
  assert.notEqual(nameOf(seen[0]), nameOf(seen[1]), 'a fresh Hermes session starts at the turn cap');
  assert.match(seen[1].args.at(-1), /fresh session/);
  assert.match(seen[1].args.at(-1), /first question/, 'the compact handoff carries the recent chat');
  assert.match(seen[1].args.at(-1), /second question/);
  assert.equal(state.sessionTurns['42'], 1, 'the fresh session starts at turn one');
  assert.equal(state.sessionUsage['42'].maxInputTokens, 6000);
});

test('a long hermes turn that rotates mid-work keeps its task and next steps', async () => {
  const repo = await mkdtemp(join(tmpdir(), 'gatelane-hermes-keepstate-'));
  await mkdir(join(repo, '.git'));
  const state = {};
  const seen = [];
  let call = 0;
  const plan = `Started the iOS archive build with Swift Package Manager enabled. ${'Background build detail. '.repeat(40)}NEXT: upload the IPA, build the Android app bundle, upload it to Play, then commit the version bump.`;
  const ctx = {
    values: {
      AGENT_CLI: 'hermes',
      AGENT_REPO: repo,
      TELEGRAM_CHAT_ID: '42',
      OPENROUTER_CODING_MODEL: 'deepseek/deepseek-v4.1-flash-1214',
      SESSION_MAX_INPUT_TOKENS: '100000',
      KEEP_GOING_NUDGES: 'unlimited',
      TOKEN_SAVINGS: 'on',
    },
    state,
    telegram: null,
    log: () => {},
    runCline: async (payload) => {
      seen.push(payload);
      call += 1;
      return {
        ok: true,
        exitCode: 0,
        output: streamOutput({
          text: call === 1 ? plan : 'All done.\nWAITING ON YOU',
          input: call === 1 ? 150000 : 2000,
          output: 40,
          tools: call === 1 ? ['terminal'] : [],
        }),
      };
    },
  };
  const reply = await (await runOneOff({ ctx, text: 'deploy the ios build' })).follow();
  assert.equal(seen.length, 2, 'the turn was nudged once and rotated for the second call');
  assert.equal(reply, 'All done.');
  const nameOf = (payload) => payload.args[payload.args.indexOf('--continue') + 1];
  assert.notEqual(nameOf(seen[0]), nameOf(seen[1]), 'the second call used a fresh session');
  const freshPrompt = seen[1].args.at(-1);
  assert.match(freshPrompt, /fresh session/);
  assert.match(freshPrompt, /Current task: deploy the ios build/, 'the original task survives the rotation');
  assert.match(freshPrompt, /NEXT: upload the IPA/, 'the plan and next steps survive the rotation');
  assert.equal(state.chat.length, 2, 'the long turn stays one exchange instead of crowding the handoff');
  assert.equal(state.chat[0].text, 'deploy the ios build');
});

test('a hermes chat cut off mid-turn reports stopped instead of dumping its tool trace', async () => {
  const repo = await mkdtemp(join(tmpdir(), 'gatelane-hermes-cutoff-'));
  await mkdir(join(repo, '.git'));
  const state = {};
  const rawTrace = [
    JSON.stringify({ type: 'system', subtype: 'init' }),
    JSON.stringify({ type: 'tool_use', name: 'terminal', input: { command: 'sleep 600' } }),
    JSON.stringify({ type: 'tool_result', name: 'terminal', output: '{"output":"still running"}', is_error: false }),
    'Session: local-123',
  ].join('\n');
  const seen = [];
  const ctx = {
    values: { AGENT_CLI: 'hermes', AGENT_REPO: repo, TELEGRAM_CHAT_ID: '42', CHAT_TIMEOUT_MINUTES: '10' },
    state,
    telegram: null,
    log: () => {},
    runCline: async (payload) => {
      seen.push(payload);
      return { ok: false, timedOut: true, exitCode: null, error: 'stopped after 10 min', output: rawTrace };
    },
  };
  const reply = await (await runOneOff({ ctx, text: 'what is running?' })).follow();
  assert.match(reply, /Stopped after 10 min before answering/);
  assert.doesNotMatch(reply, /tool_use|tool_result/);
  assert.doesNotMatch(state.chat.at(-1).text, /tool_use|tool_result/);
  const nameOf = (payload) => payload.args[payload.args.indexOf('--continue') + 1];
  assert.notEqual(state.hermesSessions['42'].name, nameOf(seen[0]), 'the cut-off session is rotated so its tool trace is not resent');
});

test('a hermes chat refused by a lost turn starts a fresh session and retries', async () => {
  const repo = await mkdtemp(join(tmpdir(), 'gatelane-hermes-lostturn-'));
  await mkdir(join(repo, '.git'));
  const state = {};
  const seen = [];
  const refused = 'Your message was not sent. To continue, run `hermes sessions discard gatelane-x --yes`, or resume this session in an interactive chat and /discard the paused turn there; then send it again.';
  const ctx = {
    values: { AGENT_CLI: 'hermes', AGENT_REPO: repo, TELEGRAM_CHAT_ID: '42' },
    state,
    telegram: null,
    log: () => {},
    runCline: async (payload) => {
      seen.push(payload);
      if (seen.length === 1) {
        return {
          ok: false,
          exitCode: 3,
          error: 'hermes exited 3',
          output: [
            JSON.stringify({ type: 'result', failed: true, error: refused, exit_code: 3 }),
            refused,
          ].join('\n'),
        };
      }
      return { ok: true, exitCode: 0, output: streamOutput({ text: 'Answer after the fresh session.' }) };
    },
  };
  const reply = await (await runOneOff({ ctx, text: 'why is the bot not responding?' })).follow();
  assert.equal(reply, 'Answer after the fresh session.');
  assert.equal(seen.length, 2, 'the refused message was sent again on a new session');
  const nameOf = (payload) => payload.args[payload.args.indexOf('--continue') + 1];
  assert.notEqual(nameOf(seen[0]), nameOf(seen[1]), 'the stuck session is replaced');
  assert.match(seen[1].args.at(-1), /why is the bot not responding\?/);
});

test('a hermes exit 3 with no refusal text still starts a fresh session and retries', async () => {
  const repo = await mkdtemp(join(tmpdir(), 'gatelane-hermes-exit3-'));
  await mkdir(join(repo, '.git'));
  const state = {};
  const seen = [];
  const ctx = {
    values: { AGENT_CLI: 'hermes', AGENT_REPO: repo, TELEGRAM_CHAT_ID: '42' },
    state,
    telegram: null,
    log: () => {},
    runCline: async (payload) => {
      seen.push(payload);
      if (seen.length === 1) return { ok: false, exitCode: 3, error: 'hermes exited 3', output: '' };
      return { ok: true, exitCode: 0, output: streamOutput({ text: 'Recovered without the error text.' }) };
    },
  };
  const reply = await (await runOneOff({ ctx, text: 'are you there?' })).follow();
  assert.equal(reply, 'Recovered without the error text.');
  assert.equal(seen.length, 2, 'the message was retried on a new session');
  const nameOf = (payload) => payload.args[payload.args.indexOf('--continue') + 1];
  assert.notEqual(nameOf(seen[0]), nameOf(seen[1]), 'the stuck session is replaced');
});

test('hermes keeps a turn going on the same session when it stopped with work left', async () => {
  const repo = await mkdtemp(join(tmpdir(), 'gatelane-hermes-keepgoing-'));
  await mkdir(join(repo, '.git'));
  const state = {};
  const seen = [];
  let call = 0;
  const ctx = {
    values: {
      AGENT_CLI: 'hermes',
      AGENT_REPO: repo,
      TELEGRAM_CHAT_ID: '42',
      OPENROUTER_CODING_MODEL: 'deepseek/deepseek-v4.1-flash-1214',
      KEEP_GOING_NUDGES: 'unlimited',
    },
    state,
    telegram: null,
    log: () => {},
    runCline: async (payload) => {
      seen.push(payload);
      call += 1;
      return {
        ok: true,
        exitCode: 0,
        output: streamOutput({
          text: call === 1 ? 'Did the edit.' : 'All finished.',
          input: 4000,
          output: 10,
          tools: call === 1 ? ['terminal'] : [],
        }),
      };
    },
  };
  const reply = await (await runOneOff({ ctx, text: 'fix the thing' })).follow();
  assert.equal(seen.length, 2, 'the bridge nudged once on the same Hermes session');
  const nameOf = (payload) => payload.args[payload.args.indexOf('--continue') + 1];
  assert.equal(nameOf(seen[0]), nameOf(seen[1]));
  assert.match(seen[1].args.at(-1), /Keep going:/);
  assert.match(reply, /All finished\./);
  assert.doesNotMatch(reply, /Stopped without asking/);
});

test('hermes stops when its reply asks for the user, and hides the marker', async () => {
  const repo = await mkdtemp(join(tmpdir(), 'gatelane-hermes-waiting-'));
  await mkdir(join(repo, '.git'));
  const state = {};
  const seen = [];
  const ctx = {
    values: {
      AGENT_CLI: 'hermes',
      AGENT_REPO: repo,
      TELEGRAM_CHAT_ID: '42',
      OPENROUTER_CODING_MODEL: 'deepseek/deepseek-v4.1-flash-1214',
      KEEP_GOING_NUDGES: 'unlimited',
    },
    state,
    telegram: null,
    log: () => {},
    runCline: async (payload) => {
      seen.push(payload);
      return {
        ok: true,
        exitCode: 0,
        output: streamOutput({
          text: `Which branch should I merge into?\nWAITING ON YOU`,
          input: 4000,
          output: 10,
          tools: ['terminal'],
        }),
      };
    },
  };
  const reply = await (await runOneOff({ ctx, text: 'ship the fix' })).follow();
  assert.equal(seen.length, 1, 'the waiting marker ends the turn instead of nudging');
  assert.equal(reply.trim(), 'Which branch should I merge into?');
  assert.doesNotMatch(reply, /WAITING ON YOU/);
});

test('a new chat message while hermes works moves the live status under the newest message', async () => {
  const repo = await mkdtemp(join(tmpdir(), 'gatelane-hermes-retarget-'));
  await mkdir(join(repo, '.git'));
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const sends = [];
  const edits = [];
  let nextId = 500;
  const telegram = {
    async send(text, opts = {}) {
      const id = (nextId += 1);
      sends.push({ id, text, replyTo: Number(opts.replyTo) || 0 });
      return { ok: true, result: { message_id: id } };
    },
    async edit(id, text) {
      edits.push({ id, text });
      return { ok: true };
    },
    async typing() { return { ok: true }; },
    async react() { return { ok: true }; },
  };
  const bridge = createBridge({
    values: {
      AGENT_CLI: 'hermes',
      TELEGRAM_CHAT_ID: '4242',
      AGENT_REPO: repo,
      QUEUE_REPO: repo,
      QUEUE_FILE: 'QUEUE.md',
      KEEP_GOING_NUDGES: '0',
      OPENROUTER_CODING_MODEL: 'deepseek/deepseek-v4.1-flash-1214',
    },
    telegram,
    llm: null,
    git: null,
    source: null,
    log: () => {},
  });
  const head = JSON.stringify({ type: 'system', subtype: 'init' });
  const tool = JSON.stringify({ type: 'tool_use', name: 'read_file', input: { path: 'src/app.js' } });
  const done = [
    JSON.stringify({ type: 'text', text: 'All done.' }),
    JSON.stringify({ type: 'result', text: 'All done.', tokens: { input: 100, output: 5 } }),
  ].join('\n');
  let calls = 0;
  bridge.ctx.runCline = async (payload) => {
    calls += 1;
    payload.onOutput(`${head}\n${tool}\n`);
    await gate;
    payload.onOutput(`${done}\n`);
    return { ok: true, exitCode: 0, output: `${head}\n${tool}\n${done}` };
  };
  const update = (id, text) => ({
    update_id: id,
    message: { message_id: id, chat: { id: 4242, type: 'private' }, text },
  });
  await bridge.dispatchUpdate(update(201, 'do the thing'));
  for (let i = 0; i < 100 && !sends.some((s) => s.replyTo === 201); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const first = sends.find((s) => s.replyTo === 201);
  assert.ok(first, 'the first status bubble is under the first message');
  await bridge.dispatchUpdate(update(202, 'and also this'));
  for (let i = 0; i < 100 && !sends.some((s) => s.replyTo === 202); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const fresh = sends.find((s) => s.replyTo === 202 && /Working|Step/.test(s.text));
  assert.ok(fresh, 'a fresh status bubble is posted under the newest message');
  assert.ok(edits.some((e) => e.id === first.id && /newest message/.test(e.text)));
  release();
  for (let i = 0; i < 100 && !edits.some((e) => e.id === fresh.id && /All done\./.test(e.text)); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(edits.some((e) => e.id === fresh.id && /All done\./.test(e.text)), 'the answer lands in the newest bubble');
  assert.equal(
    edits.some((e) => e.id === first.id && /All done\./.test(e.text)),
    false,
    'the old bubble stops updating once the status moved',
  );
  assert.ok(calls >= 1);
});

test('a new message while a task runs moves the task progress bubble under the newest message', async () => {
  const dir = await hermesTaskWorkspace('Add CSV export');
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const sends = [];
  const edits = [];
  let nextId = 700;
  const telegram = {
    async send(text, opts = {}) {
      const id = (nextId += 1);
      sends.push({ id, text, replyTo: Number(opts.replyTo) || 0 });
      return { ok: true, result: { message_id: id } };
    },
    async edit(id, text) {
      edits.push({ id, text });
      return { ok: true };
    },
  };
  const tool = JSON.stringify({ type: 'tool_use', name: 'terminal', input: { command: 'npm test' } });
  const ctx = hermesTaskCtx(dir);
  ctx.replyTo = 301;
  ctx.telegram = telegram;
  ctx.runCline = async (payload) => {
    payload.onOutput(`${tool}\n`);
    await gate;
    return { ok: true, exitCode: 0, output: streamOutput({ text: 'Done.', tools: ['terminal'] }) };
  };
  const running = runStart({ ctx, target: 'next' });
  for (let i = 0; i < 100 && !sends.some((s) => s.replyTo === 301); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const first = sends.find((s) => s.replyTo === 301);
  assert.ok(first, 'the task progress bubble is threaded under the start message');
  assert.match(first.text, /Working on: Add CSV export/);
  await ctx.activeProgress.retarget(302);
  const fresh = sends.find((s) => s.replyTo === 302 && /Working on: Add CSV export/.test(s.text));
  assert.ok(fresh, 'a fresh progress bubble is posted under the newest message');
  assert.ok(edits.some((e) => e.id === first.id && /newest message/.test(e.text)));
  release();
  const reply = await running;
  assert.match(reply, /Finished: Add CSV export/);
  assert.equal(ctx.taskBubble, fresh.id, 'the final reply replaces the newest progress bubble');
  assert.equal(ctx.activeProgress, null, 'updates stop once the task is complete');
});

test('a locally transcribed voice note reaches the hermes chat', async () => {
  const repo = await mkdtemp(join(tmpdir(), 'gatelane-hermes-voice-'));
  const sent = [];
  const seen = [];
  const bridge = createBridge({
    values: {
      AGENT_CLI: 'hermes',
      TELEGRAM_CHAT_ID: '4242',
      AGENT_REPO: repo,
      QUEUE_REPO: repo,
      QUEUE_FILE: 'QUEUE.md',
      KEEP_GOING_NUDGES: '0',
    },
    telegram: {
      async send(text) {
        sent.push(text);
        return { ok: true, result: { message_id: 11 } };
      },
      async edit() {
        return { ok: true };
      },
      async typing() {
        return { ok: true };
      },
      async downloadFile() {
        return { ok: true, content: Buffer.from('fake-ogg'), filename: 'voice.ogg' };
      },
    },
    llm: null,
    git: null,
    source: null,
    log: () => {},
    transcribe: async () => ({ ok: true, text: 'what is in the readme file?' }),
  });
  bridge.ctx.runCline = async (payload) => {
    seen.push(payload);
    return { ok: true, exitCode: 0, output: streamOutput({ text: 'The readme says hello.' }) };
  };
  await bridge.dispatchUpdate({
    update_id: 77,
    message: {
      message_id: 78,
      chat: { id: 4242, type: 'private' },
      voice: { file_id: 'v1', mime_type: 'audio/ogg' },
    },
  });
  for (let i = 0; i < 50 && !sent.length; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(seen.length, 1);
  assert.equal(seen[0].command, 'hermes');
  assert.match(seen[0].args.at(-1), /what is in the readme file/);
  assert.ok(sent.some((line) => /The readme says hello\./.test(line)));
});

test('hermes chat gets the repo rules as a digest, since --ignore-rules skips Hermes auto-load', async () => {
  const repo = await mkdtemp(join(tmpdir(), 'gatelane-hermes-chat-rules-'));
  await mkdir(join(repo, '.git'));
  await writeFile(join(repo, '.clinerules'), LONG_RULES);
  await writeFile(join(repo, 'AGENTS.md'), `# Agent rules\n${LONG_RULES}`);
  const run = async (values) => {
    const seen = [];
    const ctx = {
      values: {
        AGENT_CLI: 'hermes',
        AGENT_REPO: repo,
        TELEGRAM_CHAT_ID: '42',
        OPENROUTER_CODING_MODEL: 'deepseek/deepseek-v4.1-flash-1214',
        KEEP_GOING_NUDGES: '0',
        ...values,
      },
      state: {},
      telegram: null,
      log: () => {},
      runCline: async (payload) => {
        seen.push(payload);
        return { ok: true, exitCode: 0, output: streamOutput({ text: 'ok' }) };
      },
    };
    await (await runOneOff({ ctx, text: 'what are the rules?' })).follow();
    return seen[0].args.at(-1);
  };
  const lean = await run({ TOKEN_SAVINGS: 'on' });
  assert.match(lean, /# Project rules \(from \.clinerules\/AGENTS\.md\)/);
  assert.match(lean, /Rule 0: Do the thing number 0/);
  assert.doesNotMatch(lean, /EXPLANATION_MARKER/, 'the digest drops the rule explanations');
  assert.match(lean, /\.clinerules\/AGENTS\.md — read that file when a rule matters/);

  const full = await run({ TOKEN_SAVINGS: 'off' });
  assert.match(full, /EXPLANATION_MARKER/, 'savings off keeps the whole rulebook');
});
