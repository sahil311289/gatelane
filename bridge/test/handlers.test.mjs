import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { handleCommand, sortQueue } from '../src/handlers.mjs';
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

test('adding a long task stores a one-line title from the model', async () => {
  const calls = [];
  const { say, queueText } = await harness({
    llm: {
      chat: async ({ messages, forSort }) => {
        calls.push({ forSort, words: messages.at(-1).content.split(/\s+/).length });
        return { ok: true, text: 'Add a greeting', model: 'test' };
      },
    },
  });
  const full = 'add a line to README.md saying hello and then explain the export flow in enough words that this is not a title';
  assert.match(await say(`add+approve ${full}`), /Added and approved\.[^\n]*\nAdd a greeting/);
  const saved = await queueText();
  assert.match(saved, /Add a greeting/);
  assert.match(saved, /gatelane:full/);
  assert.match(saved, /explain the export flow/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].forSort, true);

  const short = await say('approved short');
  assert.match(short, /Add a greeting/);
  assert.doesNotMatch(short, /explain the export flow/);
  const long = await say('approved long');
  assert.match(long, /explain the export flow/);
  assert.doesNotMatch(long, /gatelane:full/);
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

test('add puts a task in the backlog, add+approve runs it next', async () => {
  const { say, queueText } = await harness();
  assert.match(await say('add tidy the readme'), /backlog/);
  assert.match(await queueText(), /tidy the readme/);

  assert.match(await say('add+approve ship the thing'), /Added and approved/);
  const after = readQueue(await queueText());
  assert.equal(after.blocks.approved.entries.length, 3);
});

test('a named section gets every item in the list', async () => {
  const { say, queueText } = await harness();
  const reply = await say('Add task to approved section:\n1. Workflow for managed bridge.\n2. Workflow for full 1-time setup.');
  assert.match(reply, /Added 2 to approved/);
  assert.match(reply, /1\. Workflow for managed bridge/);
  assert.match(reply, /2\. Workflow for full 1-time setup/);
  assert.doesNotMatch(reply, /backlog/);
  assert.doesNotMatch(reply, /task to approved section/);

  const after = readQueue(await queueText());
  assert.deepEqual(
    after.blocks.approved.entries.slice(-2).map((entry) => entry.text),
    ['Workflow for managed bridge.', 'Workflow for full 1-time setup.'],
  );
  assert.match(after.blocks.approved.entries[0].text, /Add export/, 'the older approved task keeps its place');
  assert.equal(after.blocks.backlog.entries.length, 2);

  const backlog = await say('add tasks to the backlog:\n1. First idea\n2. Second idea');
  assert.match(backlog, /Added 2 to the backlog/);
  const listed = readQueue(await queueText());
  assert.deepEqual(
    listed.blocks.backlog.entries.slice(-2).map((entry) => entry.text),
    ['First idea', 'Second idea'],
  );

  assert.match(await say('add to in progress: watch the deploy'), /Added to in progress/);
  assert.match(await say('add to done: note the cutoff'), /Added to done/);
  const placed = readQueue(await queueText());
  assert.match(placed.blocks.inProgress.entries[0].text, /watch the deploy/);
  assert.match(placed.blocks.done.entries.at(-1).text, /note the cutoff/);
});

test('starting a task moves it, runs the agent and the gate, and reports', async () => {
  const { say, queueText } = await harness();
  const reply = await say('start next');
  assert.match(reply, /Finished: \*\*Add export/);
  assert.match(reply, /Branch `agent\/add-export-csv-please`/);
  assert.doesNotMatch(reply, /agent says hi/);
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
  assert.match(await say('start banana'), /start takes a number/);
  const chat = await say('tidy up the tests');
  assert.match(chat, /agent says hi/);
  assert.doesNotMatch(chat, /Waiting/);
  assert.doesNotMatch(chat, /Done recently/);
  assert.doesNotMatch(chat, /Backlog/);
});

test('a chat prompt names the queue file and lets the agent change the repo', async () => {
  const prompts = [];
  const args = [];
  const { say } = await harness({
    runCline: async (payload) => {
      prompts.push(payload.args.at(-1));
      args.push(payload.args);
      const task = payload.args.at(-1);
      const output = /what about the login/.test(task) ? 'The login task is still waiting.' : 'I can change that here.';
      return { ok: true, exitCode: 0, output, timedOut: false };
    },
  });
  assert.match(await say('clear the backlog'), /I can change that here/);
  assert.match(await say('what about the login'), /login task is still waiting/);
  assert.match(prompts[0], /The queue file is `QUEUE\.md`/);
  assert.doesNotMatch(prompts[0], /README\.md/);
  assert.match(prompts[0], /Do what they asked/);
  assert.doesNotMatch(prompts[0], /Look it up online/);
  assert.doesNotMatch(prompts[0], /Commit only when they asked/);
  assert.doesNotMatch(prompts[0], /bottom of its section/);
  assert.match(prompts[0], /Fix login/);
  assert.doesNotMatch(prompts[0], /Before you finish, run/);
  assert.match(prompts[1], /User: clear the backlog/);
  assert.match(prompts[1], /# The task\nwhat about the login/);
  assert.equal(args[0][args[0].indexOf('--timeout') + 1], '600');
});

test('a question runs the agent without the task rulebook or the gate', async () => {
  const prompts = [];
  let ruleReads = 0;
  const { say } = await harness({
    readRules: async () => {
      ruleReads += 1;
      return 'the long task rulebook';
    },
    runCline: async (payload) => {
      prompts.push(payload.args.at(-1));
      return { ok: true, exitCode: 0, output: 'It was waiting on the test suite.', timedOut: false };
    },
  });
  const reply = await say('why is it taking so long?');
  assert.match(reply, /waiting on the test suite/);
  assert.equal(ruleReads, 0);
  assert.match(prompts[0], /Do what they asked/);
  assert.doesNotMatch(prompts[0], /unless they asked for tests/);
  assert.doesNotMatch(prompts[0], /the long task rulebook/);
  assert.doesNotMatch(prompts[0], /Before you finish, run/);
  assert.match(prompts[0], /# Queue right now/);
  assert.doesNotMatch(reply, /Waiting:/);
  assert.doesNotMatch(reply, /Done recently:/);
  assert.doesNotMatch(reply, /approved 2 · in progress 0 · done 0 · backlog 2/);
});

test('the model talks without a keyword and starts work only when it says so', async () => {
  let agentRuns = 0;
  const { say, queueText } = await harness({
    llm: {
      async chat({ messages }) {
        const said = messages.at(-1).content.split('The user says:').pop();
        if (/Work on 2/.test(said)) {
          return {
            ok: true,
            text: '{"reply":"Starting the login task. The export stays approved behind it.","actions":[{"op":"start","number":2}]}',
            model: 'test',
          };
        }
        return { ok: true, text: '{"reply":"The login task is still waiting. Nothing else is running.","actions":[]}', model: 'test' };
      },
    },
    runCline: async () => {
      agentRuns += 1;
      return { ok: true, exitCode: 0, output: 'fixed the login', timedOut: false };
    },
  });
  const talk = await say('what about the login');
  assert.match(talk, /still waiting/);
  assert.equal(agentRuns, 0);
  const started = await say('Work on 2');
  assert.match(started, /Starting the login task/);
  assert.match(started, /Finished/);
  assert.equal(agentRuns, 1);
  const after = readQueue(await queueText());
  assert.match(after.blocks.inProgress.entries[0].text, /Fix login/);
});

const WITH_RUNNING = [
  '# Tasks',
  '',
  '### Approved for Execution',
  '',
  '1. **Work on the managed bridge.** the workflow',
  '',
  '### In Progress',
  '',
  '1. **Enable all 3 bridges.** for yourself',
  '   Started 2026-12-09 on `agent/enable-all-3-bridges`.',
  '',
  '### Done',
  '',
  '### Backlog',
  '',
].join('\n');

test('the model can mark the in-progress task done without touching approved', async () => {
  let agentRuns = 0;
  const { say, queueText } = await harness({
    queue: WITH_RUNNING,
    llm: {
      async chat() {
        return {
          ok: true,
          text: '{"reply":"Closing the in-progress bridge task. The managed-bridge task stays approved.","actions":[{"op":"done","section":"inProgress","numbers":[1]}]}',
          model: 'test',
        };
      },
    },
    runCline: async () => {
      agentRuns += 1;
      return { ok: true, exitCode: 0, output: 'should not run', timedOut: false };
    },
  });
  const reply = await say('Mark 1 in progress as done');
  assert.match(reply, /Marked in-progress task 1 done/);
  assert.doesNotMatch(reply, /Waiting:/);
  assert.equal(agentRuns, 0);
  const after = readQueue(await queueText());
  assert.equal(after.blocks.inProgress.entries.length, 0);
  assert.match(after.blocks.approved.entries[0].text, /managed bridge/);
  assert.match(after.blocks.done.entries.at(-1).text, /Enable all 3 bridges/);
});

test('a done action aimed at approved is retargeted when the reply is closing the in-progress task', async () => {
  const { say, queueText } = await harness({
    queue: WITH_RUNNING,
    llm: {
      async chat() {
        return {
          ok: true,
          text: '{"reply":"Marking the in-progress task done. The approved tasks stay waiting.","actions":[{"op":"done","numbers":[1]}]}',
          model: 'test',
        };
      },
    },
  });
  const reply = await say('Mark 1 in progress as done');
  assert.match(reply, /Marked in-progress task 1 done/);
  assert.doesNotMatch(reply, /Marked approved task/);
  const after = readQueue(await queueText());
  assert.equal(after.blocks.inProgress.entries.length, 0);
  assert.match(after.blocks.approved.entries[0].text, /managed bridge/);
});

test('the model can move a done item back and rewrite another item', async () => {
  let agentRuns = 0;
  const { say, queueText } = await harness({
    queue: [
      '# Tasks',
      '',
      '### Approved for Execution',
      '',
      '1. **Add export.** csv please',
      '',
      '### In Progress',
      '',
      'Nothing in progress.',
      '',
      '### Done',
      '',
      '- old thing',
      '',
      '### Backlog',
      '',
      '1. later one',
      '2. later two',
      '',
    ].join('\n'),
    llm: {
      async chat() {
        return {
          ok: true,
          text: '{"reply":"Putting the finished item back on the approved list and rewriting the first backlog line.","actions":[{"op":"move","from":"done","to":"approved","numbers":[1]},{"op":"edit","section":"backlog","number":1,"task":"a rewritten backlog item"}]}',
          model: 'test',
        };
      },
    },
    runCline: async () => {
      agentRuns += 1;
      return { ok: true, exitCode: 0, output: 'should not run', timedOut: false };
    },
  });
  const reply = await say('put the done item back on approved and rewrite backlog 1');
  assert.match(reply, /Moved 1 from done to approved/);
  assert.match(reply, /Rewrote backlog task 1/);
  assert.equal(agentRuns, 0);
  const after = readQueue(await queueText());
  assert.match(after.blocks.approved.entries.at(-1).text, /old thing/);
  assert.equal(after.blocks.done.entries.length, 0);
  assert.equal(after.blocks.backlog.entries[0].text, 'a rewritten backlog item');
});

test('the model can mark a backlog item done', async () => {
  const { say, queueText } = await harness({
    llm: {
      async chat() {
        return {
          ok: true,
          text: '{"reply":"Closing the first backlog item.","actions":[{"op":"done","section":"backlog","numbers":[1]}]}',
          model: 'test',
        };
      },
    },
  });
  const reply = await say('mark backlog 1 done');
  assert.match(reply, /Marked backlog task 1 done/);
  const after = readQueue(await queueText());
  assert.match(after.blocks.backlog.entries[0].text, /later two/);
  assert.match(after.blocks.done.entries.at(-1).text, /later one/);
});

test('an explicit section is what gets changed', async () => {
  const { say, queueText } = await harness({
    queue: WITH_RUNNING,
    llm: {
      async chat() {
        return {
          ok: true,
          text: '{"reply":"Marking the in-progress task done.","actions":[{"op":"done","section":"approved","numbers":[1]}]}',
          model: 'test',
        };
      },
    },
  });
  const reply = await say('close the approved one');
  assert.match(reply, /Marked approved task 1 done/);
  const after = readQueue(await queueText());
  assert.match(after.blocks.inProgress.entries[0].text, /Enable all 3 bridges/);
  assert.equal(after.blocks.approved.entries.length, 0);
});

test('an empty model reply is asked again before a coding run starts', async () => {
  let calls = 0;
  let agentRuns = 0;
  const { say } = await harness({
    llm: {
      async chat() {
        calls += 1;
        if (calls === 1) return { ok: true, text: '', model: 'test' };
        return { ok: true, text: '{"reply":"The export is still waiting.","actions":[]}', model: 'test' };
      },
    },
    runCline: async () => {
      agentRuns += 1;
      return { ok: true, exitCode: 0, output: 'should not run', timedOut: false };
    },
  });
  const reply = await say('why is the export still waiting');
  assert.match(reply, /still waiting/);
  assert.equal(calls, 2);
  assert.equal(agentRuns, 0);
});

test('clearing the backlog is a queue edit and does not start the coding agent', async () => {
  let agentRuns = 0;
  const { say, queueText } = await harness({
    llm: {
      async chat() {
        return {
          ok: true,
          text: '{"reply":"Removing both backlog items.","actions":[{"op":"clear","section":"backlog"},{"op":"code","task":"edit the queue file"}]}',
          model: 'test',
        };
      },
    },
    runCline: async () => {
      agentRuns += 1;
      return { ok: true, exitCode: 0, output: 'should not run', timedOut: false };
    },
  });
  const reply = await say('Remove all items from backlog.');
  assert.match(reply, /Removing both backlog items/);
  assert.match(reply, /Cleared backlog/);
  assert.equal(agentRuns, 0);
  assert.equal(readQueue(await queueText()).blocks.backlog.entries.length, 0);
  assert.equal(readQueue(await queueText()).blocks.approved.entries.length, 2);
});

test('a code action still runs the agent, and a plain answer does not', async () => {
  let agentRuns = 0;
  const { say } = await harness({
    llm: {
      async chat({ messages }) {
        const said = messages.at(-1).content.split('The user says:').pop();
        if (/fix the login/.test(said)) {
          return { ok: true, text: '{"reply":"I will change the login form.","actions":[{"op":"code","task":"fix the login form"}]}', model: 'test' };
        }
        return { ok: true, text: 'The queue is unchanged.', model: 'test' };
      },
    },
    runCline: async () => {
      agentRuns += 1;
      return { ok: true, exitCode: 0, output: 'fixed the login', timedOut: false };
    },
  });
  assert.match(await say('how is it going'), /queue is unchanged/);
  assert.equal(agentRuns, 0);
  assert.match(await say('fix the login form'), /fixed the login/);
  assert.equal(agentRuns, 1);
});

test('a second message does not start another agent while one is running', async () => {
  let release;
  const started = new Promise((resolve) => { release = resolve; });
  let agentRuns = 0;
  const { say } = await harness({
    runCline: async () => {
      agentRuns += 1;
      await started;
      return { ok: true, exitCode: 0, output: 'done the first', timedOut: false };
    },
  });
  const first = say('fix the login form');
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(await say('also look this up'), /Still on the last message/);
  release();
  assert.match(await first, /done the first/);
  assert.equal(agentRuns, 1);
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
  assert.match(await say('add a new idea'), /Created gh#99 and approved it|Created .* in the backlog/);
  assert.equal(await queueText(), before, 'the queue file was not touched');
  assert.deepEqual(
    source.calls.filter((c) => c[0] !== 'list'),
    [['backlog'], ['approve', 'gh#9'], ['create', 'a new idea', false]],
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
  const git = {
    changedFiles: () => ['a.txt'],
    ensureBranch: () => ({ ok: true }),
    commit: () => ({ ok: true }),
    push: () => ({ ok: true }),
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

  assert.match(await say('ship it'), /Shipped/);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].branch, opened[0].branch);
  assert.match(await queueText(), /pull request for/);
});
