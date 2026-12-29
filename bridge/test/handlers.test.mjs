import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { handleCommand, sortQueue } from '../src/handlers.mjs';
import { writeProof } from '../src/proof.mjs';
import { readQueue } from '../src/queue.mjs';

const QUEUE = [
  '# Tasks',
  '',
  '### Approved for Execution',
  '',
  '1. **Add export.** csv please',
  '2. **Fix login.** the form',
  '   check the empty email',
  '',
  '### In Progress',
  '',
  'Nothing in progress.',
  '',
  '### Done',
  '',
  '### Backlog',
  '',
  '1. later one',
  '2. later two',
  '',
].join('\n');

async function harness({ values = {}, state = {}, llm, git, runCline, runGate, readRules, listBridges, startBridge, queue = QUEUE } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-bridge-'));
  await writeFile(join(dir, 'QUEUE.md'), queue);
  const ctx = {
    values: {
      AGENT_CLI: 'cline',
      AGENT_REPO: dir,
      QUEUE_REPO: '',
      QUEUE_FILE: 'QUEUE.md',
      GATE_COMMAND: 'npm test',
      BRANCH_PREFIX: 'agent/',
      GIT_BASE_BRANCH: 'main',
      MAX_CONCURRENT_TASKS: '1',
      REQUIRE_GATE: 'true',
      CONVENTIONAL_COMMITS: 'true',
      ...values,
    },
    state,
    llm,
    git,
    runCline: runCline ?? (async () => ({ ok: true, exitCode: 0, output: 'agent says hi', timedOut: false })),
    runGate: runGate ?? (async () => ({ ok: true, output: 'ok' })),
    readRules: readRules ?? (async () => 'never commit to main'),
    listBridges,
    startBridge,
  };
  const say = async (text) => {
    const result = await handleCommand({ text, ctx });
    const more = typeof result?.follow === 'function' ? await result.follow() : '';
    return [result?.reply, more].filter(Boolean).join('\n\n');
  };
  const queueText = async () => readFile(join(dir, 'QUEUE.md'), 'utf8');
  return { dir, ctx, say, queueText };
}

test('help and rules explain the bot', async () => {
  const { say } = await harness();
  assert.match(await say('help'), /start N/);
  const rules = await say('rules');
  assert.match(rules, /tasks at a time: 1/);
  assert.match(rules, /make wizard/);
});

test('usage shows the model, reasoning effort and session turns', async () => {
  const { say, ctx } = await harness({
    values: {
      OPENROUTER_CODING_MODEL: 'deepseek/deepseek-v4.1-flash-1214',
      REASONING_EFFORT: 'high',
      SESSION_MAX_TURNS: '40',
    },
    state: { sessions: { 42: 'sess-1' }, sessionTurns: { 42: 3 } },
  });
  ctx.chatId = '42';
  const reply = await say('usage');
  assert.match(reply, /model: deepseek\/deepseek-v4\.1-flash-1214/);
  assert.match(reply, /reasoning effort: high/);
  assert.match(reply, /session turns: 3 \/ 40/);
});

test('usage shows the Hermes chat session name and hermes as the agent', async () => {
  const { say, ctx } = await harness({
    values: { AGENT_CLI: 'hermes', OPENROUTER_CODING_MODEL: 'deepseek/deepseek-v4.1-flash-1214' },
    state: {
      hermesSessions: { 42: { name: 'gatelane-abc-1', signature: 'sig' } },
      sessionTurns: { 42: 2 },
    },
  });
  ctx.chatId = '42';
  const reply = await say('usage');
  assert.match(reply, /agent: hermes/);
  assert.match(reply, /session: gatelane-abc-1/);
});

test('new clears the chat session, its turn count and history', async () => {
  const { say, ctx } = await harness({
    state: {
      sessions: { 42: 'sess-1' },
      sessionTurns: { 42: 12 },
      sessionUsage: { 42: { totalInputTokens: 1000 } },
      chat: [{ role: 'user', text: 'old' }],
    },
  });
  ctx.chatId = '42';
  const reply = await say('new');
  assert.match(reply, /Fresh chat session/);
  assert.equal(ctx.state.sessions[42], undefined);
  assert.equal(ctx.state.sessionTurns[42], 0);
  assert.equal(ctx.state.sessionUsage[42], undefined);
  assert.deepEqual(ctx.state.chat, []);
});

test('compact schedules a rotation with a recap on the next message', async () => {
  const { say, ctx } = await harness({ state: { sessions: { 42: 'sess-1' }, sessionTurns: { 42: 12 } } });
  ctx.chatId = '42';
  const reply = await say('compact');
  assert.match(reply, /Compacting/);
  assert.equal(ctx.state.sessionSignatures[42], 'compact');
  assert.equal(ctx.state.sessionTurns[42], 0);
  const none = await harness();
  none.ctx.chatId = '42';
  assert.match(await none.say('compact'), /Nothing to compact/);
});

test('usage reports context tokens and session totals', async () => {
  const { say, ctx } = await harness({
    values: { SESSION_MAX_INPUT_TOKENS: '100000', SESSION_MAX_TURNS: '25' },
    state: {
      sessions: { 42: 'sess-1' },
      sessionUsage: {
        42: {
          lastInputTokens: 45000,
          maxInputTokens: 60000,
          totalInputTokens: 500000,
          totalOutputTokens: 12000,
          reasoningTokens: 3000,
          calls: 20,
        },
      },
    },
  });
  ctx.chatId = '42';
  const reply = await say('usage');
  assert.match(reply, /context: 45,000 input tokens now/);
  assert.match(reply, /rotates at 100,000/);
  assert.match(reply, /session total: 500,000 in \/ 12,000 out \(3,000 reasoning\) over 20 model call/);
});

test('proof returns the latest proof card', async () => {
  const { say, dir, ctx } = await harness();
  assert.match(await say('proof'), /No proof yet/);
  await writeProof({ QUEUE_REPO: dir }, 'agent/demo', '## Gatelane proof\n\nGate passed.\n');
  ctx.chatId = '42';
  assert.match(await say('proof'), /## Gatelane proof/);
  assert.match(await say('proof file'), /## Gatelane proof/);
});

test('stop answers with the words, not a wrapped object', async () => {
  const { say } = await harness();
  const reply = await say('stop');
  assert.equal(reply, 'Nothing is running.');
});

function bridgeFixture({ count = 3, running = 1, tokens = true } = {}) {
  return Array.from({ length: count }, (_, i) => ({
    id: i === 0 ? '' : `b${i}`,
    name: i === 0 ? 'main' : `b${i}`,
    envPath: `/tmp/bridge-${i}/.env`,
    token: tokens ? `123${i}:abc` : '',
    bot: tokens ? `123${i}…abc` : '',
    repo: `/work/repo-${i}`,
    queue: `/work/repo-${i}`,
    pid: i < running ? 1000 + i : 0,
    running: i < running,
  }));
}

test('bridges lists every bridge and how many may run', async () => {
  const { say } = await harness({
    values: { MAX_BRIDGES: '3' },
    listBridges: async () => bridgeFixture(),
  });
  const reply = await say('bridges');
  assert.match(reply, /3 of 3 bridges set up here; 1 answering/);
  assert.match(reply, /1\. main · running \(pid 1000\)/);
  assert.match(reply, /2\. b1 · not started · repo-1 · bot 1231…abc/);
  assert.match(reply, /enable all/);
});

test('enable 2 starts one bridge and the chat gets the words, not an object', async () => {
  const started = [];
  const { say } = await harness({
    values: { MAX_BRIDGES: '3' },
    listBridges: async () => bridgeFixture({ running: 1 }),
    startBridge: ({ id }) => {
      started.push(id);
      return { ok: true, pid: 5001, persistent: false };
    },
  });
  const reply = await say('enable 2');
  assert.deepEqual(started, ['b1']);
  assert.equal(reply, 'Bridge 2 (b1) is up (pid 5001). It will not come back after a restart.');
});

test('enable all starts every bridge the machine may run', async () => {
  const started = [];
  const { say } = await harness({
    values: { MAX_BRIDGES: '3' },
    listBridges: async () => bridgeFixture(),
    startBridge: ({ id, envFile }) => {
      started.push({ id, envFile });
      return { ok: true, pid: 2000 + started.length, persistent: true };
    },
  });
  const reply = await say('enable all 3 bridges');
  assert.deepEqual(started, [
    { id: 'b1', envFile: '/tmp/bridge-1/.env' },
    { id: 'b2', envFile: '/tmp/bridge-2/.env' },
  ]);
  assert.match(reply, /3 of 3 bridges set up here; bringing them all up/);
  assert.match(reply, /1\. main was already running \(pid 1000\)/);
  assert.match(reply, /2\. b1 is up \(pid 2001\)/);
  assert.match(reply, /3\. b2 is up \(pid 2002\)/);
  assert.match(reply, /2 started; 1 already answering/);
});

test('enable all leaves a bridge above MAX_BRIDGES down and says why', async () => {
  const started = [];
  const { say } = await harness({
    values: { MAX_BRIDGES: '3' },
    listBridges: async () => bridgeFixture({ count: 4, running: 0 }),
    startBridge: ({ id }) => {
      started.push(id);
      return { ok: true, pid: 3000, persistent: false };
    },
  });
  const reply = await say('start all bridges');
  assert.deepEqual(started, ['', 'b1', 'b2']);
  assert.match(reply, /4\. b3 was left down: this machine may run 3/);
  assert.match(reply, /It will not come back after a restart/);
});

test('enable all is quiet when every bridge is already up', async () => {
  const started = [];
  const { say } = await harness({
    values: { MAX_BRIDGES: '3' },
    listBridges: async () => bridgeFixture({ running: 3 }),
    startBridge: ({ id }) => {
      started.push(id);
      return { ok: true, pid: 1 };
    },
  });
  const reply = await say('enable all');
  assert.deepEqual(started, []);
  assert.match(reply, /Nothing had to start/);
  assert.match(reply, /3\. b2 was already running/);
});

test('enable all reports the bridge that would not start', async () => {
  const { say } = await harness({
    values: { MAX_BRIDGES: '3' },
    listBridges: async () => bridgeFixture({ running: 0 }),
    startBridge: ({ id }) => (id === 'b2'
      ? { ok: false, error: 'systemctl --user enable failed' }
      : { ok: true, pid: 4000, persistent: true }),
  });
  const reply = await say('enable all');
  assert.match(reply, /3\. b2 could not start: systemctl --user enable failed/);
  assert.match(reply, /2 started; 0 already answering/);
});

test('a sentence about the queue is handed to the model unchanged', async () => {
  const prompts = [];
  const systems = [];
  const { say, queueText, dir } = await harness({
    runCline: async (payload) => {
      prompts.push(payload.args.at(-1));
      systems.push(payload.args[payload.args.indexOf('--system') + 1]);
      return { ok: true, exitCode: 0, output: 'Put it at the top of approved.', timedOut: false };
    },
  });
  const before = await queueText();
  const said = 'Add to the top of approved list: find the next TLS event';
  const reply = await say(said);
  assert.match(reply, /top of approved/);
  assert.equal(prompts[0], said);
  assert.match(systems[0], /Do exactly what the user says/);
  assert.match(systems[0], /Any cron created in any of the bridges should survive system restarts/);
  assert.match(systems[0], /Any cron created in a bridge reports back to that same bridge/);
  assert.match(systems[0], new RegExp(dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.equal(await queueText(), before);
});

test('approved short is one line, approved long is the full queue text', async () => {
  const { say } = await harness();
  const short = await say('approved short');
  assert.match(short, /Approved \(2\)/);
  assert.match(short, /1\. \*\*Add export\.\*\* csv please/);
  assert.match(short, /2\. \*\*Fix login\.\*\* the form/);
  assert.doesNotMatch(short, /check the empty email/);
  assert.equal(await say('/approved_short'), short);
  assert.equal(await say('approved'), short);

  const long = await say('approved long');
  assert.match(long, /2\. \*\*Fix login\.\*\* the form\n   check the empty email/);
  assert.equal(await say('/approved_long'), long);
});

test('status reports the queue and the last gate', async () => {
  const { say } = await harness({ state: { lastGate: 'passed' } });
  const reply = await say('status');
  assert.match(reply, /approved 2 · in progress 0/);
  assert.match(reply, /Waiting:\n1\. \*\*Add export/);
  assert.match(reply, /2 tasks are approved and 1 can run at a time/);
  assert.match(reply, /last gate: passed/);
  assert.match(reply, /never sorted/);
});

test('approve moves backlog items to the bottom of approved, in the order given', async () => {
  const { say, queueText } = await harness();
  assert.match(await say('approve 2,1'), /Approved 2, 1/);
  const after = readQueue(await queueText());
  assert.deepEqual(
    after.blocks.approved.entries.slice(-2).map((e) => e.text),
    ['later two', 'later one'],
  );
});

test('delete removes numbered tasks from the queue without calling a model', async () => {
  let modelCalls = 0;
  const { say, queueText } = await harness({
    llm: { chat: async () => { modelCalls += 1; return { ok: true, text: 'x' }; } },
  });
  assert.match(await say('delete task 1'), /Deleted 1 task\(s\) from approved \(1\)\./);
  const afterApproved = await queueText();
  assert.doesNotMatch(afterApproved, /Add export/);
  assert.match(afterApproved, /Fix login/);
  assert.match(await say('delete backlog 2'), /Deleted 1 task\(s\) from backlog \(2\)\./);
  const afterBacklog = await queueText();
  assert.doesNotMatch(afterBacklog, /later two/);
  assert.match(afterBacklog, /later one/);
  assert.equal(modelCalls, 0, 'a queue delete never goes to the model');
  assert.match(await say('delete backlog 9'), /none of those numbers exist/);
  assert.match(await say('delete approved task 1'), /Deleted 1 task\(s\) from approved \(1\)\./);
});

test('delete from chat leaves a tracker source untouched and says so', async () => {
  const { say } = await harness({ values: { TASK_SOURCE: 'github' } });
  assert.match(await say('delete 1'), /works on the queue file; github was not changed/);
});

test('mark 1 as done moves that approved task to Done without a run', async () => {
  const { say, queueText } = await harness();
  assert.match(await say('mark 1 as done'), /Marked approved task 1 done/);
  const after = readQueue(await queueText());
  assert.equal(after.blocks.approved.entries.length, 1);
  assert.match(after.blocks.approved.entries[0].text, /Fix login/);
  assert.equal(after.blocks.inProgress.entries.length, 0);
  const recorded = after.blocks.done.entries.at(-1).text;
  assert.match(recorded, /Add export/);
  assert.match(recorded, /marked done from chat/);
  assert.doesNotMatch(recorded, /agent says hi/);

  assert.match(await say('done 9'), /no approved task 9/);
});

test('section commands list a section and add at the top or the bottom', async () => {
  const { say, queueText } = await harness();
  const backlog = await say('/backlog');
  assert.match(backlog, /Backlog \(2\)/);
  assert.match(backlog, /1\. later one/);
  assert.match(backlog, /2\. later two/);
  assert.match(await say('/inprogress'), /In progress is empty/);
  assert.match(await say('/done'), /Done is empty/);

  assert.match(await say('/approved_add watch the deploy'), /Added to the bottom of approved/);
  assert.match(await say('/approved_add_top find the next event'), /Added to the top of approved/);
  let after = readQueue(await queueText());
  assert.match(after.blocks.approved.entries[0].text, /find the next event/);
  assert.match(after.blocks.approved.entries.at(-1).text, /watch the deploy/);
  assert.equal(after.blocks.approved.entries.length, 4);

  assert.match(await say('/backlog_add_top a new idea'), /Added to the top of backlog/);
  assert.match(await say('/inprogress_add watch the deploy'), /Added to the bottom of in progress/);
  assert.match(await say('/done_add_top shipped the export'), /Added to the top of done/);
  after = readQueue(await queueText());
  assert.match(after.blocks.backlog.entries[0].text, /a new idea/);
  assert.match(after.blocks.inProgress.entries[0].text, /watch the deploy/);
  assert.match(after.blocks.done.entries[0].text, /shipped the export/);

  const shown = await say('inprogress');
  assert.match(shown, /In progress \(1\)/);
  assert.match(shown, /watch the deploy/);
  assert.match(await say('/approved_add'), /needs the task text/);
});

test('add and add+approve are sentences for the model, and the queue stays put', async () => {
  const { say, queueText } = await harness();
  const before = await queueText();
  assert.match(await say('add tidy the readme'), /agent says hi/);
  assert.match(await say('add+approve ship the thing'), /agent says hi/);
  assert.match(await say('Add task to approved section:\n1. Workflow for managed bridge.'), /agent says hi/);
  assert.equal(await queueText(), before);
});

test('starting a task moves it, runs the agent and the gate, and reports', async () => {
  const { say, queueText } = await harness();
  const reply = await say('start next');
  assert.match(reply, /Finished: \*\*Add export/);
  assert.match(reply, /Branch `agent\/add-export-csv-please`/);
  assert.match(reply, /agent says hi/, 'the model answer reaches the chat');
  assert.match(reply, /Gate passed/);
  assert.match(reply, /approved 1 · in progress 1 · done 0 · backlog 2/);

  const after = readQueue(await queueText());
  assert.equal(after.blocks.approved.entries.length, 1);
  assert.equal(after.blocks.inProgress.entries.length, 1);
});

test('a second task is refused while one is running', async () => {
  const { say } = await harness({ state: { running: '**Add export.**', openTasks: 1 } });
  assert.match(await say('start next'), /Not starting: one task at a time/);
});

test('the concurrency rule can allow two', async () => {
  const { say } = await harness({
    values: { MAX_CONCURRENT_TASKS: '2' },
    state: { running: '**Add export.**', openTasks: 1 },
  });
  const reply = await say('start next');
  assert.doesNotMatch(reply, /Not starting/);
  assert.match(reply, /Ran in parallel/);
});

test('a failed gate is reported and the task is not shipped', async () => {
  const { say } = await harness({ runGate: async () => ({ ok: false, output: '1 failing' }) });
  const reply = await say('start next');
  assert.match(reply, /Gate failed/);
  assert.match(reply, /ship it|rework/);
});

test('ship it merges, records Done and clears In Progress', async () => {
  const merged = [];
  const git = {
    ensureBranch: () => ({ ok: true, created: true }),
    commit: () => ({ ok: true }),
    push: () => ({ ok: true }),
    merge: (args) => {
      merged.push(args);
      return { ok: true };
    },
    changedFiles: () => ['a.txt'],
  };
  const { say, queueText } = await harness({ git, values: { ALLOW_DIRTY_TREE: 'true' } });
  await say('start next');
  const shipped = await say('ship it');
  assert.match(shipped, /Shipped/);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].branch, 'agent/add-export-csv-please');
  const after = readQueue(await queueText());
  assert.equal(after.blocks.inProgress.entries.length, 0);
  assert.match(after.blocks.done.entries.at(-1).text, /merged `agent\/add-export-csv-please`/);
});

test('sort now asks the sorting model and reorders the approved list', async () => {
  const asked = [];
  const llm = {
    async chat({ forSort, messages }) {
      asked.push({ forSort, messages });
      return { ok: true, text: '2,1', model: 'deepseek/deepseek-v4.1-flash-1017' };
    },
  };
  const { say, queueText } = await harness({ llm });
  const reply = await say('sort now');
  assert.match(reply, /Sorted 2 approved tasks with deepseek/);
  assert.equal(asked[0].forSort, true);
  const after = readQueue(await queueText());
  assert.match(after.blocks.approved.entries[0].text, /Fix login/);
});

test('an unknown command explains itself, and free text runs the agent', async () => {
  const { say } = await harness();
  assert.match(await say('start banana'), /agent says hi/);
  assert.match(await say('done'), /Done is empty/);
  const chat = await say('tidy up the tests');
  assert.match(chat, /agent says hi/);
  assert.doesNotMatch(chat, /Waiting/);
  assert.doesNotMatch(chat, /Done recently/);
  assert.doesNotMatch(chat, /Backlog/);
});

test('a sentence is the prompt, and the model is told to do exactly that', async () => {
  const prompts = [];
  const args = [];
  const { say, queueText } = await harness({
    readRules: async () => 'the long task rulebook',
    runCline: async (payload) => {
      prompts.push(payload.args.at(-1));
      args.push(payload.args);
      return { ok: true, exitCode: 0, output: 'Edited the login form.', timedOut: false };
    },
  });
  const before = await queueText();
  const reply = await say('why is it taking so long?');
  assert.match(reply, /Edited the login form/);
  assert.equal(prompts[0], 'why is it taking so long?');
  assert.match(args[0][args[0].indexOf('--system') + 1], /Do exactly what the user says/);
  assert.ok(args[0].includes('--act'));
  assert.ok(!args[0].includes('--timeout'), 'no time limit by default');
  assert.doesNotMatch(prompts[0], /the long task rulebook/);
  assert.doesNotMatch(prompts[0], /QUEUE\.md/);
  assert.doesNotMatch(prompts[0], /# Queue right now/);
  assert.equal(await queueText(), before);
});

test('free text does not start a queue task; start still does', async () => {
  let agentRuns = 0;
  const { say, queueText } = await harness({
    runCline: async () => {
      agentRuns += 1;
      return { ok: true, exitCode: 0, output: 'looked at the login', timedOut: false };
    },
  });
  const talk = await say('Work on 2');
  assert.match(talk, /looked at the login/);
  assert.equal(agentRuns, 1);
  assert.equal(readQueue(await queueText()).blocks.inProgress.entries.length, 0);
  const started = await say('start 2');
  assert.match(started, /Finished/);
  const after = readQueue(await queueText());
  assert.match(after.blocks.inProgress.entries.map((entry) => entry.text).join('\n'), /Fix login/);
  assert.equal(after.blocks.approved.entries.some((entry) => /Fix login/.test(entry.text)), false);
});

test('retry runs the last failed request again', async () => {
  const prompts = [];
  const { say } = await harness({
    state: { lastFailed: { chatId: '42', text: 'fix the parser' } },
    runCline: async (payload) => {
      prompts.push(payload.args.at(-1));
      return { ok: true, exitCode: 0, output: 'fixed it', timedOut: false };
    },
  });
  assert.match(await say('retry'), /fixed it/);
  assert.equal(prompts[0], 'fix the parser');
  const empty = await harness();
  assert.equal(await empty.say('retry'), 'Nothing to retry.');
});

test('a chat message during a task run is queued, not swallowed', async () => {
  const { say, ctx } = await harness({ state: { agentBusy: true, busyKind: 'task' } });
  const reply = await say('also rename the button');
  assert.match(reply, /queued that for when it finishes/);
  assert.equal(ctx.state.pendingSteer, 'also rename the button');
});

test('a second message steers the running turn and is the next prompt', async () => {
  let release;
  const started = new Promise((resolve) => { release = resolve; });
  let agentRuns = 0;
  const prompts = [];
  const { say } = await harness({
    runCline: async (payload) => {
      agentRuns += 1;
      prompts.push(payload.args.at(-1));
      if (agentRuns === 1) await started;
      return { ok: true, exitCode: 0, output: `done ${agentRuns}`, timedOut: false };
    },
  });
  const first = say('fix the login form');
  const deadline = Date.now() + 2000;
  while (agentRuns === 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(agentRuns, 1);
  assert.match(await say('also rename the button'), /Steering current task/);
  assert.equal(agentRuns, 1);
  release();
  assert.match(await first, /done 2/);
  assert.equal(prompts[0], 'fix the login form');
  assert.equal(prompts[1], 'also rename the button');
  assert.equal(agentRuns, 2);
});


function fakeSource({ tasks = [{ id: 'gh#12', number: 12, title: 'Add export', url: 'u' }], backlog = [] } = {}) {
  const backlogTasks = backlog;
  const calls = [];
  return {
    calls,
    async list({ status } = {}) {
      calls.push(['list', status]);
      return { ok: true, tasks };
    },
    async claim(task) {
      calls.push(['claim', task.id]);
      return { ok: true };
    },
    async approve(task) {
      calls.push(['approve', task.id]);
      return { ok: true };
    },
    async listBacklog() {
      calls.push(['backlog']);
      return { ok: true, tasks: backlogTasks };
    },
    async create({ title, approve }) {
      calls.push(['create', title, approve]);
      return { ok: true, task: { id: 'gh#99', title } };
    },
    async complete(task, extra) {
      calls.push(['complete', task.id, extra.gates]);
      return { ok: true };
    },
  };
}

test('with GitHub as the source, start pulls the tracker and writes it back', async () => {
  const source = fakeSource();
  const git = {
    ensureBranch: () => ({ ok: true }),
    changedFiles: () => ['a.txt'],
    commit: () => ({ ok: true }),
    push: () => ({ ok: true }),
  };
  // the harness builds ctx without a source, so add it the way bridge.mjs does
  const { say, ctx, queueText } = await harness({ values: { TASK_SOURCE: 'github', ALLOW_DIRTY_TREE: 'true' }, git });
  ctx.source = source;

  const reply = await say('start next');
  assert.match(reply, /Finished: \*\*Add export/);
  assert.deepEqual(source.calls, [
    ['list', 'approved'],
    ['claim', 'gh#12'],
    ['complete', 'gh#12', 'npm test passed'],
    ['list', 'approved'],
  ]);
  assert.equal(ctx.state.openTasks, 0, 'the run closed cleanly');
  assert.match(await queueText(), /1\. \*\*Add export\.\*\* csv please/, 'the local queue file is not rewritten');
});

test('with a tracker as the source, approve and add go to the tracker', async () => {
  const source = fakeSource({
    tasks: [{ id: 'gh#12', number: 12, title: 'Add export', url: 'u' }],
    backlog: [{ id: 'gh#9', number: 9, title: 'Older idea', url: 'u' }],
  });
  const { say, ctx, queueText } = await harness({ values: { TASK_SOURCE: 'github' } });
  ctx.source = source;
  const before = await queueText();

  assert.match(await say('approve 1'), /Approved in github: Older idea/);
  assert.match(await say('add a new idea'), /agent says hi/);
  assert.equal(await queueText(), before, 'the queue file was not touched');
  assert.deepEqual(
    source.calls.filter((c) => c[0] !== 'list'),
    [['backlog'], ['approve', 'gh#9']],
  );
});

test('with a tracker as the source, done marks the approved task complete', async () => {
  const source = fakeSource({ tasks: [{ id: 'gh#12', number: 12, title: 'Add export', url: 'u' }] });
  const { say, ctx, queueText } = await harness({ values: { TASK_SOURCE: 'github' } });
  ctx.source = source;
  const before = await queueText();

  assert.match(await say('mark 1 as done'), /Marked approved task 1 done in github: Add export/);
  assert.equal(await queueText(), before, 'the queue file was not touched');
  assert.deepEqual(source.calls, [['list', 'approved'], ['complete', 'gh#12', '']]);
  assert.match(await say('done 2'), /no approved task 2/);
});

test("with a tracker as the source, sort records a daily order and start follows it", async () => {
  const source = fakeSource({
    tasks: [
      { id: 'gh#1', number: 1, title: 'First', url: 'u' },
      { id: 'gh#2', number: 2, title: 'Second', url: 'u' },
    ],
  });
  const llm = { chat: async () => ({ ok: true, text: '2,1', model: 'deepseek/x' }) };
  const { say, ctx } = await harness({ values: { TASK_SOURCE: 'github' }, llm });
  ctx.source = source;

  assert.match(await say('sort now'), /Sorted 2 approved github tasks with deepseek/);
  assert.match(
    await sortQueue({ ctx, force: false }),
    /already sorted today/,
    'the daily run does not sort twice',
  );

  const started = await say('start next');
  assert.match(started, /Finished: \*\*Second/, 'the recorded order decides what runs next');
});

test('status reports the tracker when one is configured', async () => {
  const source = fakeSource();
  const { say, ctx } = await harness({ values: { TASK_SOURCE: 'jira' }, state: { lastGate: 'passed' } });
  ctx.source = source;
  const reply = await say('status');
  assert.match(reply, /tasks from: jira/);
  assert.match(reply, /approved there: 1/);
  assert.match(reply, /- Add export/);
  assert.match(reply, /last gate: passed/);
  assert.deepEqual(source.calls, [['list', 'approved']]);
});

// The file source keeps working exactly as before.
test('with the file as the source, the commands still edit the queue', async () => {
  const { say } = await harness();
  assert.match(await say('status'), /approved 2/);
  assert.match(await say('approve 1'), /Approved 1/);
});

test('a dirty work tree does not stop a start', async () => {
  let branched = false;
  const git = {
    changedFiles: () => [' M src/app.js', '?? notes.txt'],
    ensureBranch: () => {
      branched = true;
      return { ok: true };
    },
    commit: () => ({ ok: true }),
    push: () => ({ ok: true }),
  };
  const { say } = await harness({ git });
  const reply = await say('start next');
  assert.equal(branched, true);
  assert.match(reply, /Finished/);
  assert.doesNotMatch(reply, /Not starting/);
});

test('ALLOW_DIRTY_TREE=false still refuses to start on a dirty tree', async () => {
  const git = {
    changedFiles: () => [' M src/app.js', '?? notes.txt'],
    ensureBranch: () => {
      throw new Error('must not be reached');
    },
  };
  const { say } = await harness({ git, values: { ALLOW_DIRTY_TREE: 'false' } });
  const reply = await say('start next');
  assert.match(reply, /uncommitted changes \(src\/app\.js, notes\.txt\)/);
  assert.match(reply, /ALLOW_DIRTY_TREE unset/);
});

test('a task gates only the selected repos that changed', async () => {
  const gates = [];
  const git = {
    changesByRepo: () => [
      { cwd: '/repos/alpha', name: 'alpha', lines: [' M a.go'] },
      { cwd: '/repos/beta', name: 'beta', lines: [] },
    ],
    changedFiles: () => ['alpha:  M a.go'],
    ensureBranch: () => ({ ok: true }),
    commit: () => ({ ok: true, repos: ['alpha'] }),
    push: () => ({ ok: true }),
  };
  const { say } = await harness({
    git,
    values: {
      ALLOW_DIRTY_TREE: 'true',
      AGENT_REPOS: '/repos/alpha|/repos/beta',
      AGENT_WORKSPACE: '/repos',
      GATE_BY_REPO: JSON.stringify({ '/repos/alpha': 'go test ./...', '/repos/beta': 'npm test' }),
    },
    runGate: async (command, cwd) => {
      gates.push([command, cwd]);
      return { ok: true, output: 'ok' };
    },
  });
  const reply = await say('start next');
  assert.match(reply, /Finished/);
  assert.deepEqual(gates, [['go test ./...', '/repos/alpha']]);
  assert.match(reply, /pushed `agent\/add-export-csv-please` in alpha/);
});

test('a clean tree starts normally', async () => {
  const git = {
    changedFiles: () => [],
    ensureBranch: () => ({ ok: true }),
    commit: () => ({ ok: true }),
    push: () => ({ ok: true }),
  };
  const { say } = await harness({ git });
  assert.match(await say('start next'), /Finished/);
});

test('a commit that would carry a secret is refused, with the file named', async () => {
  const git = {
    changedFiles: () => ['?? .env'],
    ensureBranch: () => ({ ok: true }),
    commit: () => {
      throw new Error('must not commit');
    },
    push: () => ({ ok: true }),
  };
  const { say, dir } = await harness({ git, values: { EVIDENCE_DIR: '', ALLOW_DIRTY_TREE: 'true' } });
  await writeFile(join(dir, '.env'), 'OPENROUTER_API_KEY=sk-or-abcdefghijklmnopqrstuvwx');
  const cwd = process.cwd();
  process.chdir(dir);
  try {
    const reply = await say('start next');
    assert.match(reply, /not committed: .*\.env/);
  } finally {
    process.chdir(cwd);
  }
});

test('every run leaves a log file, and logs resends the newest', async () => {
  const { say, ctx } = await harness();
  await say('start next');
  const reply = await say('logs');
  assert.match(reply, /## agent output/);
  assert.match(reply, /agent says hi/);
  assert.match(ctx.values.QUEUE_REPO || 'x', /x/);
});

test('the daily task cap refuses the next start', async () => {
  const { say, ctx } = await harness({ values: { MAX_TASKS_PER_DAY: '1' } });
  assert.match(await say('start next'), /Finished/);
  const refused = await say('start next');
  assert.match(refused, /1 tasks already ran today and the limit is 1/);
  assert.ok(ctx.values.MAX_TASKS_PER_DAY);
});

test('with PR_MODE the run opens a pull request and ship merges it', async () => {
  const opened = [];
  const merged = [];
  const statuses = [];
  const git = {
    changedFiles: () => [' M a.txt'],
    ensureBranch: () => ({ ok: true }),
    commit: () => ({ ok: true }),
    push: () => ({ ok: true }),
    headSha: () => 'abc1234',
    setCommitStatus: (args) => {
      statuses.push(args);
      return { ok: true };
    },
    openPr: (args) => {
      opened.push(args);
      return { ok: true, url: 'https://github.com/me/app/pull/7' };
    },
    mergePr: (args) => {
      merged.push(args);
      return { ok: true };
    },
  };
  const { say, queueText } = await harness({
    git,
    values: { PR_MODE: 'true', ALLOW_DIRTY_TREE: 'true' },
  });

  const ran = await say('start next');
  assert.match(ran, /opened the pull request https:\/\/github\.com\/me\/app\/pull\/7/);
  assert.equal(opened.length, 1);
  assert.equal(opened[0].base, 'main');
  assert.match(opened[0].body, /## Gatelane proof/);
  assert.match(opened[0].body, /a\.txt/);
  assert.match(opened[0].body, /Gate.*passed/);
  assert.equal(statuses.length, 1);
  assert.equal(statuses[0].context, 'gatelane/gate');
  assert.equal(statuses[0].state, 'success');
  assert.equal(statuses[0].sha, 'abc1234');
  assert.match(statuses[0].description, /Gate passed/);

  assert.match(await say('ship it'), /Shipped/);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].branch, opened[0].branch);
  assert.match(await queueText(), /pull request for/);
});
