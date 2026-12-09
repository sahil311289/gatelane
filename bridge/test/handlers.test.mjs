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

async function harness({ values = {}, state = {}, llm, git, runCline, runGate } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-bridge-'));
  await writeFile(join(dir, 'QUEUE.md'), QUEUE);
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
    readRules: async () => 'never commit to main',
  };
  const say = async (text) => (await handleCommand({ text, ctx })).reply;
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
  assert.match(reply, /last gate: passed/);
  assert.match(reply, /never sorted/);
});

test('approve moves backlog items in the order given and writes the file', async () => {
  const { say, queueText } = await harness();
  assert.match(await say('approve 2,1'), /Approved 2, 1/);
  const after = readQueue(await queueText());
  assert.deepEqual(
    after.blocks.approved.entries.slice(0, 2).map((e) => e.text),
    ['later two', 'later one'],
  );
});

test('add puts a task in the backlog, add+approve runs it next', async () => {
  const { say, queueText } = await harness();
  assert.match(await say('add tidy the readme'), /backlog/);
  assert.match(await queueText(), /tidy the readme/);

  assert.match(await say('add+approve ship the thing'), /Added and approved/);
  const after = readQueue(await queueText());
  assert.equal(after.blocks.approved.entries.length, 3);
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
  assert.match(after.blocks.done.entries[0].text, /merged `agent\/add-export-csv-please`/);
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
  assert.match(await say('tidy up the tests'), /Done\./);
});

// The one-off prompt used to name README.md whatever QUEUE_FILE said, so the
// agent was pointed at the project's own README instead of the queue.
test('a one-off instruction names the queue file that is actually configured', async () => {
  const prompts = [];
  const { say } = await harness({
    runCline: async ({ args }) => {
      prompts.push(args.at(-1));
      return { ok: true, exitCode: 0, output: 'nothing to do', timedOut: false };
    },
  });
  assert.match(await say('clear the backlog'), /Done\./);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /The queue file is `QUEUE\.md`/);
  assert.doesNotMatch(prompts[0], /README\.md/);
  assert.match(prompts[0], /# The task\nclear the backlog/);
  assert.match(prompts[0], /Do not change the task queue/);
});

// A fake tracker: enough for the bridge to pull, claim and complete.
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

test('a dirty work tree stops a start before the agent touches anything', async () => {
  const git = {
    changedFiles: () => [' M src/app.js', '?? notes.txt'],
    ensureBranch: () => {
      throw new Error('must not be reached');
    },
  };
  const { say } = await harness({ git });
  const reply = await say('start next');
  assert.match(reply, /uncommitted changes \(src\/app\.js, notes\.txt\)/);
  assert.match(reply, /ALLOW_DIRTY_TREE=true/);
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
