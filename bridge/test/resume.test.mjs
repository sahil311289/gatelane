import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createBridge, installShutdown } from '../src/bridge.mjs';
import { resumePrompt, runOneOff, unfinishedOnRestart } from '../src/runs.mjs';
import { readState, saveState } from '../src/state.mjs';

const EMPTY = [
  '# Tasks',
  '',
  '### Approved for Execution',
  '',
  '### In Progress',
  '',
  'Nothing in progress.',
  '',
  '### Done',
  '',
  '### Backlog',
  '',
].join('\n');

const OPEN = [
  '# Tasks',
  '',
  '### Approved for Execution',
  '',
  '### In Progress',
  '',
  '1. Finish the export',
  '   <!-- gatelane:full -->',
  '   Add the csv button.',
  '',
  '### Done',
  '',
  '### Backlog',
  '',
].join('\n');

function fileCtx(text, extra = {}) {
  return {
    values: { TELEGRAM_CHAT_ID: '4242', AGENT_REPO: '/work', QUEUE_REPO: '/queue', QUEUE_FILE: 'QUEUE.md' },
    state: {},
    read: async () => text,
    ...extra,
  };
}

test('the resume prompt names the open task and the request that was cut off', () => {
  const prompt = resumePrompt({
    tasks: ['Finish the export\n<!-- gatelane:full -->\nAdd the csv button.'],
    lastRequest: 'fix the login',
    queueFile: '/queue/QUEUE.md',
  });
  assert.match(prompt, /Look at the current unfinished task and resume it/);
  assert.match(prompt, /The queue file is \/queue\/QUEUE\.md/);
  assert.match(prompt, /In progress: Finish the export/);
  assert.match(prompt, /The last request was: fix the login/);
  assert.match(prompt, /waiting for the user/);
});

test('an empty in-progress section is not an unfinished task', async () => {
  assert.equal(await unfinishedOnRestart(fileCtx(EMPTY)), null);
});

test('a resume prompt left in active state is not resumed again', async () => {
  const ctx = fileCtx(EMPTY, {
    state: {
      active: {
        chatId: '4242',
        kind: 'chat',
        text: 'The bridge restarted. Look at the current unfinished task and resume it.\n\nIn progress: Finish the export',
      },
    },
  });
  assert.equal(await unfinishedOnRestart(ctx), null);
});

test('an in-progress task is handed back on restart', async () => {
  const pending = await unfinishedOnRestart(fileCtx(OPEN));
  assert.equal(pending.tasks.length, 1);
  assert.match(resumePrompt(pending), /In progress: Finish the export/);
  assert.equal(pending.chatId, '4242');
});

test('a turn that was still running is resumed when the queue is idle', async () => {
  const pending = await unfinishedOnRestart(fileCtx(EMPTY, {
    state: { active: { chatId: '4242', kind: 'chat', text: 'fix the login' } },
  }));
  assert.deepEqual(pending.tasks, []);
  assert.match(resumePrompt(pending), /The last request was: fix the login/);
});

test('github in-progress issues are the unfinished tasks', async () => {
  const pending = await unfinishedOnRestart({
    values: { TELEGRAM_CHAT_ID: '9', TASK_SOURCE: 'github' },
    state: {},
    source: {
      name: 'github',
      async list({ status }) {
        assert.equal(status, 'inProgress');
        return { ok: true, tasks: [{ title: 'Ship the export' }, { title: 'Fix login' }] };
      },
    },
  });
  const prompt = resumePrompt(pending);
  assert.match(prompt, /1\. Ship the export/);
  assert.match(prompt, /2\. Fix login/);
});

test('jira resumes an interrupted turn and does not treat the approved search as in progress', async () => {
  let listed = false;
  const ctx = {
    values: { TELEGRAM_CHAT_ID: '9', TASK_SOURCE: 'jira' },
    state: {},
    source: {
      name: 'jira',
      async list() {
        listed = true;
        return { ok: true, tasks: [{ title: 'Approved only' }] };
      },
    },
  };
  assert.equal(await unfinishedOnRestart(ctx), null);
  ctx.state.active = { chatId: '9', kind: 'chat', text: 'keep going' };
  const pending = await unfinishedOnRestart(ctx);
  assert.equal(listed, false);
  assert.match(resumePrompt(pending), /The last request was: keep going/);
  assert.doesNotMatch(resumePrompt(pending), /Approved only/);
});

test('a chat turn is unfinished until it finishes, and a shutdown keeps it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-resume-'));
  const values = { TELEGRAM_CHAT_ID: '7', AGENT_REPO: dir, QUEUE_REPO: dir, QUEUE_FILE: 'QUEUE.md' };
  let during = null;
  const ctx = {
    values,
    state: {},
    runCline: async () => {
      during = await readState(values);
      return { ok: true, output: 'done' };
    },
  };
  assert.equal(await (await runOneOff({ ctx, text: 'fix the login' })).follow(), 'done');
  assert.equal(during.active.text, 'fix the login');
  assert.equal(during.active.kind, 'chat');
  assert.equal(ctx.state.active, null);
  assert.equal((await readState(values)).active, null);

  const cut = {
    values,
    state: {},
    runCline: async () => {
      cut.state.stopping = true;
      return { ok: true, output: 'cut' };
    },
  };
  await (await runOneOff({ ctx: cut, text: 'fix the login' })).follow();
  assert.equal(cut.state.active.text, 'fix the login');
  assert.equal((await readState(values)).active.text, 'fix the login');

  const long = `Long turn: ${'abcdefghij'.repeat(5000)}: end`;
  const longCut = {
    values,
    state: {},
    runCline: async () => {
      longCut.state.stopping = true;
      return { ok: true, output: 'cut' };
    },
  };
  await (await runOneOff({ ctx: longCut, text: long })).follow();
  assert.equal(longCut.state.active.text, long);
  assert.equal((await readState(values)).active.text, long, 'a long unfinished turn survives whole');
});

test('the same unfinished work is not resumed again inside the cooldown', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-resume-cooldown-'));
  await writeFile(join(dir, 'QUEUE.md'), OPEN);
  const prompts = [];
  const logs = [];
  let polls = 0;
  const telegram = {
    async send() {
      return { ok: true };
    },
    async updates() {
      polls += 1;
      return { ok: true, updates: [], offset: 0 };
    },
  };
  const values = { TELEGRAM_CHAT_ID: '4242', AGENT_REPO: dir, QUEUE_REPO: dir, QUEUE_FILE: 'QUEUE.md', RESUME_COOLDOWN_MINUTES: '180' };
  const first = createBridge({ values, telegram, llm: null, git: null, source: null, log: (line) => logs.push(line) });
  first.ctx.startTurn = async ({ text }) => {
    prompts.push(text);
    return { follow: async () => 'Resumed.' };
  };
  await first.run({ shouldStop: () => polls >= 1 });
  assert.equal(prompts.length, 1);
  assert.ok(first.state.lastResume?.fingerprint, 'the resume fingerprint was saved');

  const second = createBridge({ values, telegram, llm: null, git: null, source: null, log: (line) => logs.push(line) });
  second.ctx.startTurn = async ({ text }) => {
    prompts.push(text);
    return { follow: async () => 'Resumed again.' };
  };
  await second.run({ shouldStop: () => polls >= 2 });
  assert.equal(prompts.length, 1, 'the second start skipped the same unfinished work');
  assert.ok(logs.some((line) => /skipping resume/.test(line)));
});

test('a restart asks the model to resume, and an idle queue does not', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-resume-bridge-'));
  await writeFile(join(dir, 'QUEUE.md'), OPEN);
  const prompts = [];
  const sent = [];
  let polls = 0;
  const telegram = {
    async send(text) {
      sent.push(text);
      return { ok: true };
    },
    async updates() {
      polls += 1;
      return { ok: true, updates: [], offset: 0 };
    },
  };
  const bridge = createBridge({
    values: { TELEGRAM_CHAT_ID: '4242', AGENT_REPO: dir, QUEUE_REPO: dir, QUEUE_FILE: 'QUEUE.md' },
    telegram,
    llm: null,
    git: null,
    source: null,
    log: () => {},
  });
  bridge.ctx.startTurn = async ({ text }) => {
    prompts.push(text);
    return { follow: async () => 'Resumed the export.' };
  };
  await bridge.run({ shouldStop: () => polls >= 1 });
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /Look at the current unfinished task and resume it/);
  assert.match(prompts[0], /In progress: Finish the export/);
  assert.ok(sent.some((m) => m.startsWith('Back up. Looking at the unfinished task.')));
  assert.ok(sent.some((m) => m.startsWith('Resumed the export.')));

  const idleDir = await mkdtemp(join(tmpdir(), 'gatelane-resume-idle-'));
  await writeFile(join(idleDir, 'QUEUE.md'), EMPTY);
  const idleSent = [];
  let idlePolls = 0;
  let started = 0;
  const idle = createBridge({
    values: { TELEGRAM_CHAT_ID: '4242', AGENT_REPO: idleDir, QUEUE_REPO: idleDir, QUEUE_FILE: 'QUEUE.md' },
    telegram: {
      async send(text) {
        idleSent.push(text);
        return { ok: true };
      },
      async updates() {
        idlePolls += 1;
        return { ok: true, updates: [], offset: 0 };
      },
    },
    llm: null,
    git: null,
    source: null,
    log: () => {},
  });
  idle.ctx.startTurn = async () => {
    started += 1;
    return { reply: 'should not run' };
  };
  await idle.run({ shouldStop: () => idlePolls >= 1 });
  assert.equal(started, 0);
  assert.deepEqual(idleSent, []);
});

test('a saved turn with an idle queue is resumed on the next start', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-resume-active-'));
  await writeFile(join(dir, 'QUEUE.md'), EMPTY);
  const values = { TELEGRAM_CHAT_ID: '4242', AGENT_REPO: dir, QUEUE_REPO: dir, QUEUE_FILE: 'QUEUE.md' };
  await saveState(values, {
    active: { chatId: '4242', kind: 'chat', text: 'fix the login' },
    progress: { kind: 'chat', chatId: '4242', bubbleId: 88, stepCount: 2, step: 'Step 2: running npm test', startedAt: 123 },
  });
  const prompts = [];
  const resumedProgress = [];
  let polls = 0;
  const bridge = createBridge({
    values,
    telegram: {
      async send() { return { ok: true }; },
      async updates() {
        polls += 1;
        return { ok: true, updates: [], offset: 0 };
      },
    },
    llm: null,
    git: null,
    source: null,
    log: () => {},
  });
  bridge.ctx.startTurn = async ({ text, progress }) => {
    prompts.push(text);
    resumedProgress.push(progress);
    return { reply: '' };
  };
  await bridge.run({ shouldStop: () => polls >= 1 });
  assert.match(prompts[0], /The last request was: fix the login/);
  assert.match(prompts[0], /Where it stopped: Step 2: running npm test/);
  assert.equal(resumedProgress[0].bubbleId, 88);
  assert.equal(resumedProgress[0].stepCount, 2);
});

test('a clean restart resumes unfinished work even inside the resume cooldown', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-resume-clean-'));
  await writeFile(join(dir, 'QUEUE.md'), EMPTY);
  const values = { TELEGRAM_CHAT_ID: '4242', AGENT_REPO: dir, QUEUE_REPO: dir, QUEUE_FILE: 'QUEUE.md', RESUME_COOLDOWN_MINUTES: '180' };
  const active = { chatId: '4242', kind: 'chat', text: 'deploy the ios build' };
  await saveState(values, {
    active,
    progress: { kind: 'chat', chatId: '4242', bubbleId: 88, stepCount: 4, step: 'Step 4: running flutter build ios', startedAt: 123 },
    lastResume: { fingerprint: '4242|deploy the ios build|', at: Date.now() - 60_000 },
    cleanStop: true,
  });
  const prompts = [];
  let polls = 0;
  const bridge = createBridge({
    values,
    telegram: {
      async send() { return { ok: true }; },
      async updates() {
        polls += 1;
        return { ok: true, updates: [], offset: 0 };
      },
    },
    llm: null,
    git: null,
    source: null,
    log: () => {},
  });
  bridge.ctx.startTurn = async ({ text }) => {
    prompts.push(text);
    return { reply: '' };
  };
  await bridge.run({ shouldStop: () => polls >= 1 });
  assert.equal(prompts.length, 1, 'a deliberate restart did not skip the long task');
  assert.match(prompts[0], /The last request was: deploy the ios build/);
  assert.match(prompts[0], /Where it stopped: Step 4: running flutter build ios/);
  assert.equal((await readState(values)).cleanStop, false, 'the clean-stop flag is used once');
});

test('a restart edits the old progress bubble with its title and continuing step number', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-resume-progress-'));
  const values = {
    AGENT_CLI: 'hermes',
    TELEGRAM_CHAT_ID: '42',
    AGENT_REPO: dir,
    QUEUE_REPO: dir,
    QUEUE_FILE: 'QUEUE.md',
    KEEP_GOING_NUDGES: '0',
  };
  const sent = [];
  const edits = [];
  const telegram = {
    async send(text) {
      sent.push(text);
      return { ok: true, result: { message_id: 900 } };
    },
    async edit(id, text) {
      edits.push({ id, text });
      return { ok: true };
    },
    async typing() { return { ok: true }; },
    async react() { return { ok: true }; },
  };
  const events = [
    JSON.stringify({ type: 'system', subtype: 'init' }),
    JSON.stringify({ type: 'tool_use', name: 'read_file', input: { path: 'src/export.js' } }),
    JSON.stringify({ type: 'text', text: 'Done.' }),
    JSON.stringify({ type: 'result', text: 'Done.', tokens: { input: 100, output: 5 } }),
  ].join('\n');
  const ctx = {
    values,
    state: { active: { chatId: '42', kind: 'task', text: 'Add CSV export' } },
    telegram,
    log: () => {},
    runCline: async (payload) => {
      payload.onOutput(`${events}\n`);
      await new Promise((resolve) => setTimeout(resolve, 1300));
      return { ok: true, output: events, exitCode: 0 };
    },
  };
  const saved = {
    kind: 'task',
    chatId: '42',
    bubbleId: 77,
    title: 'Add CSV export',
    stepCount: 3,
    step: 'Step 3: editing src/export.js',
    text: '',
    startedAt: Date.now() - 120_000,
  };
  const reply = await (await runOneOff({
    ctx,
    text: 'The bridge restarted. Look at the current unfinished task and resume it.',
    resuming: true,
    progress: saved,
  })).follow();
  assert.equal(reply, '');
  assert.ok(edits.length > 0, 'the existing bubble was edited');
  assert.ok(edits.every((item) => item.id === 77), 'no new progress bubble was sent');
  assert.ok(edits.some((item) => /Working on: Add CSV export · 2m/.test(item.text)), 'title and clock continue');
  assert.ok(edits.some((item) => /Step 4: reading src\/export\.js/.test(item.text)), 'step count continues');
  assert.ok(!sent.some((text) => /tool_use/.test(text)), 'no raw stream JSON in the chat');
  assert.equal(ctx.state.progress, null, 'the progress record is cleared when the turn finishes');
});

test('a shutdown writes the unfinished turn and leaves it there', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-resume-stop-'));
  const telegram = { sent: [], async send(text) { this.sent.push(text); return { ok: true }; } };
  const state = {
    running: 'a task',
    active: { chatId: '4242', kind: 'chat', text: 'fix the login' },
    childKill() { this.killed = true; },
  };
  const stop = installShutdown({
    bridge: { values: { QUEUE_REPO: dir, AGENT_REPO: dir }, state },
    telegram,
    exit: () => {},
    log: () => {},
  });
  await stop('SIGTERM');
  assert.equal(state.stopping, true);
  assert.equal(state.cleanStop, true);
  assert.equal(state.killed, true);
  const saved = await readState({ QUEUE_REPO: dir });
  assert.equal(saved.active.text, 'fix the login');
  assert.equal(saved.cleanStop, true);
});
