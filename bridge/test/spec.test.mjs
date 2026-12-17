import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BOT_COMMANDS, parseCommand } from '../src/commands.mjs';
import { handleCommand } from '../src/handlers.mjs';
import { readQueue } from '../src/queue.mjs';
import {
  newestSpec,
  parseSpec,
  renderSpec,
  specGate,
  specReady,
  specSlug,
  writeSpec,
} from '../src/spec.mjs';

const QUEUE = [
  '# Tasks',
  '',
  '### Approved for Execution',
  '',
  '1. **Add export.** csv please',
  '2. **Fix login.** the form',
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

const DRAFT = [
  '# Add CSV export',
  '',
  '## Problem',
  'Users cannot get their data out of the list page.',
  '',
  '## Requirements',
  '- A CSV export button on the list page',
  '- Export only the columns shown',
  '',
  '## Open questions',
  '- Should exports be capped at 10000 rows?',
].join('\n');

const CLARIFIED = [
  '# Add CSV export',
  '',
  '## Problem',
  'Users cannot get their data out of the list page.',
  '',
  '## Requirements',
  '- A CSV export button on the list page',
  '- Export only the columns shown',
  '- Cap exports at 10000 rows',
  '',
  '## Open questions',
  '- none',
].join('\n');

const PLAN = '1. Add the button in `src/list.js`.\n2. Write the CSV in `src/csv.js`.\n3. Test it in `test/csv.test.mjs`.';
const TASKS = '- [ ] Add the export button\n- [ ] Write the CSV helper and its test';

function fakeLlm(...answers) {
  const calls = [];
  const llm = {
    chat: async (payload) => {
      calls.push(payload);
      const next = answers.shift();
      if (next === undefined) return { ok: false, error: 'no answer queued' };
      return { ok: true, text: next, model: 'fake-model' };
    },
  };
  return { calls, llm };
}

async function harness({ values = {}, llm, runCline, queue = QUEUE } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-spec-'));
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
      ...values,
    },
    state: {},
    llm,
    runCline: runCline ?? (async () => ({ ok: true, exitCode: 0, output: 'agent says hi', timedOut: false })),
    runGate: async () => ({ ok: true, output: 'ok' }),
    readRules: async () => 'never commit to main',
  };
  const say = async (text) => {
    const result = await handleCommand({ text, ctx });
    const more = typeof result?.follow === 'function' ? await result.follow() : '';
    return [result?.reply, more].filter(Boolean).join('\n\n');
  };
  const spec = async (slug) => readFile(join(dir, '.gatelane', 'specs', `${slug}.md`), 'utf8');
  const queueText = async () => readFile(join(dir, 'QUEUE.md'), 'utf8');
  return { dir, ctx, say, spec, queueText };
}

test('the five spec commands need the slash and keep a bare word for the model', () => {
  assert.deepEqual(parseCommand('/specify build an export button'), {
    kind: 'spec',
    stage: 'specify',
    text: 'build an export button',
  });
  assert.deepEqual(parseCommand('/clarify@GatelaneBot yes, cap it'), {
    kind: 'spec',
    stage: 'clarify',
    text: 'yes, cap it',
  });
  assert.deepEqual(parseCommand('/plan'), { kind: 'spec', stage: 'plan', text: '' });
  assert.deepEqual(parseCommand('/tasks keep it small'), { kind: 'spec', stage: 'tasks', text: 'keep it small' });
  assert.deepEqual(parseCommand('/implement'), { kind: 'spec', stage: 'implement', text: '' });
  assert.equal(parseCommand('plan the trip').kind, 'message');
  assert.equal(parseCommand('specify what you mean').kind, 'message');
  for (const name of ['specify', 'clarify', 'plan', 'tasks', 'implement']) {
    assert.ok(BOT_COMMANDS.some((command) => command.command === name), `${name} is in the Telegram menu`);
  }
});

test('a spec round-trips through markdown and reports its stage', () => {
  const draft = parseSpec(DRAFT);
  assert.equal(draft.title, 'Add CSV export');
  assert.deepEqual(draft.requirements, ['A CSV export button on the list page', 'Export only the columns shown']);
  assert.deepEqual(draft.openQuestions, ['Should exports be capped at 10000 rows?']);
  assert.equal(draft.stage, 'draft');
  assert.equal(specReady(draft).ok, false);
  assert.match(specReady(draft).reason, /open question/);

  const clarified = parseSpec(CLARIFIED);
  assert.deepEqual(clarified.openQuestions, []);
  assert.equal(clarified.stage, 'clarified');
  assert.equal(specReady(clarified).ok, false);
  assert.match(specReady(clarified).reason, /no plan/);

  const planned = parseSpec(renderSpec({ ...clarified, plan: PLAN }));
  assert.equal(planned.stage, 'planned');
  assert.equal(specReady(planned).ok, false);
  assert.match(specReady(planned).reason, /no task list/);

  const ready = parseSpec(renderSpec({ ...planned, tasks: [{ done: false, text: 'Add the button' }] }));
  assert.equal(ready.stage, 'tasks');
  assert.deepEqual(ready.tasks, [{ done: false, text: 'Add the button' }]);
  assert.equal(specReady(ready).ok, true);
  assert.equal(ready.plan, PLAN);
});

test('the slug is the title, and the newest spec is the one just written', async () => {
  assert.equal(specSlug('Add CSV export'), 'add-csv-export');
  assert.equal(specSlug('  Fix the  login form! '), 'fix-the-login-form');
  assert.equal(specSlug(''), 'spec');
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-spec-'));
  const values = { AGENT_REPO: dir };
  await writeSpec(values, 'first-one', parseSpec(DRAFT));
  await writeSpec(values, 'second-one', parseSpec(CLARIFIED));
  const newest = await newestSpec(values);
  assert.equal(newest.ok, true);
  assert.equal(newest.slug, 'second-one');
  // A filesystem that stamps whole seconds gives both files the same mtime, as
  // the CI runners do; the spec written last is still the newest.
  const same = new Date('2026-01-01T00:00:00Z');
  await utimes(join(dir, '.gatelane', 'specs', 'first-one.md'), same, same);
  await utimes(join(dir, '.gatelane', 'specs', 'second-one.md'), same, same);
  assert.equal((await newestSpec(values)).slug, 'second-one');
  const none = await newestSpec({ AGENT_REPO: join(dir, 'empty') });
  assert.equal(none.ok, false);
  assert.match(none.error, /No spec yet/);
});

test('the spec gate ignores plain tasks and blocks missing or unready specs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-spec-'));
  const values = { AGENT_REPO: dir };
  assert.equal((await specGate(values, 'Fix the login form')).ok, true);
  assert.equal((await specGate(values, 'Work on .gatelane/specs/nope.md')).ok, false);
  await writeSpec(values, 'draft', parseSpec(DRAFT));
  const blocked = await specGate(values, 'Implement the spec at `.gatelane/specs/draft.md`.');
  assert.equal(blocked.ok, false);
  assert.match(blocked.reason, /not ready/);
  await writeSpec(values, 'done-spec', parseSpec(renderSpec({
    ...parseSpec(CLARIFIED),
    plan: PLAN,
    tasks: [{ done: false, text: 'Add the button' }],
  })));
  assert.equal((await specGate(values, 'Implement the spec at `.gatelane/specs/done-spec.md`.')).ok, true);
});

test('the pipeline writes a spec step by step and refuses to skip a stage', async () => {
  const { llm, calls } = fakeLlm(DRAFT, CLARIFIED, PLAN, TASKS);
  const prompts = [];
  const { say, spec, queueText } = await harness({
    llm,
    runCline: async (payload) => {
      prompts.push(payload.args.join('\n'));
      return { ok: true, exitCode: 0, output: 'built the export', timedOut: false };
    },
  });

  assert.match(await say('/clarify'), /No spec yet/);
  const draft = await say('/specify add CSV export to the list page');
  assert.match(draft, /Spec written: \.gatelane\/specs\/add-csv-export\.md \(stage: draft\)/);
  assert.match(draft, /1 open question/);
  assert.match(draft, /Should exports be capped/);
  assert.match(await spec('add-csv-export'), /## Problem/);

  assert.match(await say('/plan'), /Not planning yet:.*open question/);
  assert.match(await say('/tasks'), /no plan/);
  assert.match(await say('/implement'), /Not implementing yet/);

  const clarified = await say('/clarify cap it at 10000');
  assert.match(clarified, /Spec updated: \.gatelane\/specs\/add-csv-export\.md \(stage: clarified\)/);
  assert.match(clarified, /No open questions remain/);
  assert.match(calls.at(-1).messages[1].content, /The user answered:\ncap it at 10000/);

  const planned = await say('/plan');
  assert.match(planned, /Plan written to .*\(stage: planned\)/);
  assert.match(planned, /src\/csv\.js/);

  const listed = await say('/tasks');
  assert.match(listed, /Tasks written to .*\(stage: tasks\)/);
  assert.match(listed, /1\. Add the export button/);
  assert.match(listed, /2\. Write the CSV helper/);
  assert.match(await spec('add-csv-export'), /- \[ \] Write the CSV helper/);

  const implemented = await say('/implement');
  assert.match(implemented, /Added spec task #3 and started it/);
  assert.match(implemented, /Finished/);
  assert.match(implemented, /built the export/);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /\.gatelane\/specs\/add-csv-export\.md/);

  const parsed = readQueue(await queueText());
  assert.equal(parsed.blocks.approved.entries.length, 2, 'the spec task moved out of approved when it started');
  assert.match(parsed.blocks.inProgress.entries.map((entry) => entry.text).join('\n'), /Implement spec: Add CSV export/);
});

test('a task that names a missing or unready spec does not start', async () => {
  const queue = [
    '# Tasks',
    '',
    '### Approved for Execution',
    '',
    '1. **Build export.**',
    '   <!-- gatelane:full -->',
    '   Implement the spec at `.gatelane/specs/add-csv-export.md`.',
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
  let runs = 0;
  const { say, dir } = await harness({
    queue,
    runCline: async () => {
      runs += 1;
      return { ok: true, exitCode: 0, output: 'built it', timedOut: false };
    },
  });
  const values = { AGENT_REPO: dir };
  assert.match(await say('start next'), /Not starting: the spec \.gatelane\/specs\/add-csv-export\.md is missing/);
  assert.equal(runs, 0);

  await writeSpec(values, 'add-csv-export', parseSpec(DRAFT));
  assert.match(await say('start next'), /Not starting: .*not ready: 1 open question/);
  assert.equal(runs, 0);

  await writeSpec(values, 'add-csv-export', parseSpec(renderSpec({
    ...parseSpec(CLARIFIED),
    plan: PLAN,
    tasks: [{ done: false, text: 'Add the export button' }],
  })));
  assert.match(await say('start next'), /Finished/);
  assert.equal(runs, 1);
});
