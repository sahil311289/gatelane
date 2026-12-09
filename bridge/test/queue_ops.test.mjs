import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  addBacklog,
  approveBacklog,
  approvedAt,
  beginTask,
  finishTask,
  formatTask,
  FULL_MARK,
  needsSummary,
  nextApproved,
  queueCounts,
  readQueue,
  storeTask,
  taskParts,
  tidyTask,
} from '../src/queue.mjs';

const QUEUE = [
  '# Tasks',
  '',
  '### Approved for Execution',
  '',
  '1. **First.** alpha',
  '2. **Second.** beta',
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
].join('\n');

test('the four blocks are read, and a missing one is named', () => {
  const parsed = readQueue(QUEUE);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.blocks.approved.entries.length, 2);
  assert.equal(parsed.blocks.inProgress.entries.length, 0, 'the placeholder is not a task');
  assert.equal(parsed.blocks.backlog.entries.length, 2);

  const broken = readQueue('# Tasks\n### Approved for Execution\n1. x\n');
  assert.equal(broken.ok, false);
  assert.deepEqual(broken.missing.sort(), ['backlog', 'done', 'inProgress']);
});

test('the next approved task is the head of the list', () => {
  assert.equal(nextApproved(QUEUE).number, 1);
  assert.match(nextApproved(QUEUE).entry.text, /First/);
  assert.equal(approvedAt(QUEUE, 2).entry.text, '**Second.** beta');
  assert.equal(approvedAt(QUEUE, 9).ok, false);
  assert.match(nextApproved('### Approved for Execution\n### In Progress\n### Done\n### Backlog\n').error, /nothing approved/);
});

test('starting a task moves it and notes it, leaving the rest alone', () => {
  const result = beginTask(QUEUE, { text: '**First.** alpha' }, 'Started 2026-12-07 on `agent/first`.');
  assert.equal(result.ok, true);
  const after = readQueue(result.text);
  assert.equal(after.blocks.approved.entries.length, 1);
  assert.match(after.blocks.inProgress.entries[0].text, /Started 2026-12-07/);
  assert.ok(result.text.includes('### Backlog\n\n1. later one'), 'the backlog is untouched');
});

test('finishing a task records it in Done and clears In Progress', () => {
  const started = beginTask(QUEUE, { text: '**First.** alpha' }, 'Started today.');
  const finished = finishTask(started.text, { text: '**First.** alpha' }, 'Done: merged as `abc123`.');
  const after = readQueue(finished.text);
  assert.equal(after.blocks.inProgress.entries.length, 0);
  assert.match(finished.text, /Nothing in progress\./);
  assert.match(after.blocks.done.entries[0].text, /merged as `abc123`/);
  assert.ok(after.blocks.done.entries.some((e) => /old thing/.test(e.text)), 'older Done entries stay');
});

test('a stored title stays one line and the full text stays under it', () => {
  const full = 'add a line to README.md saying hello and then explain the export flow in enough words that this is not a title';
  const stored = storeTask('Add a greeting', full);
  assert.match(stored, new RegExp(`^Add a greeting\\n${FULL_MARK}\\n`));
  const parts = taskParts(stored);
  assert.equal(parts.summarized, true);
  assert.equal(parts.short, 'Add a greeting');
  assert.equal(parts.full, full);
  const parsed = readQueue(addBacklog(QUEUE, stored).text);
  assert.equal(parsed.blocks.backlog.entries.at(-1).text, stored);
  assert.equal(needsSummary(stored), false);
  assert.equal(needsSummary('**Add export.** csv please'), false);
  assert.equal(needsSummary(full), true);
});

test('a pasted task is stored as a title and a brief', () => {
  const raw = 'this to approved task:\n“Add these three to\u00a0/etc/gatelane/license.env on the VPS.\n\nThen restart the service.”';
  const stored = storeTask('', raw);
  const parts = taskParts(stored);
  assert.equal(parts.summarized, true);
  assert.equal(parts.short.includes('\n'), false);
  assert.doesNotMatch(parts.short, /approved/i);
  assert.doesNotMatch(stored, /\u00a0/);
  assert.doesNotMatch(stored, /[“”]/);
  assert.match(parts.full, /Then restart the service/);
  assert.equal(formatTask(raw), parts.full);
  const written = addBacklog(QUEUE, stored).text;
  assert.match(written, /\n   <!-- gatelane:full -->/);
  assert.equal(readQueue(written).blocks.backlog.entries.at(-1).text, stored);
});

test('a blank line inside a task stays part of that task', () => {
  const task = 'Set the three Stripe values.\n\nThen restart the service.\n\nDo not commit the secrets.';
  const written = addBacklog(QUEUE, task);
  const stored = readQueue(written.text).blocks.backlog.entries.at(-1).text;
  const parts = taskParts(stored);
  assert.equal(parts.summarized, true);
  assert.match(parts.full, /Then restart the service/);
  assert.match(parts.full, /Do not commit the secrets/);
  assert.match(written.text, /\n   <!-- gatelane:full -->/);
  const again = addBacklog(written.text, 'a later task');
  const entries = readQueue(again.text).blocks.backlog.entries;
  assert.equal(entries.at(-2).text, stored);
  assert.equal(entries.at(-1).text, 'a later task');
});

test('approve, start, and ship keep the brief under every section', () => {
  const raw = '“Add these three to\u00a0/etc/gatelane/license.env.\n\nThen restart the service.”';
  const added = addBacklog(QUEUE, raw);
  const backlog = readQueue(added.text).blocks.backlog.entries.at(-1).text;
  assert.equal(backlog, tidyTask(raw));
  assert.match(taskParts(backlog).full, /Then restart the service/);
  assert.doesNotMatch(backlog, /\u00a0|[“”]/);
  assert.match(added.text, /### Backlog\n\n1\. later one\n\n2\. later two\n\n3\. .+\n   <!-- gatelane:full -->/);

  const approved = approveBacklog(added.text, [3]);
  const approvedEntry = readQueue(approved.text).blocks.approved.entries[0];
  assert.equal(approvedEntry.text, backlog);
  assert.match(approved.text, /### Approved for Execution\n\n1\. .+\n   <!-- gatelane:full -->/);

  const started = beginTask(approved.text, approvedEntry, 'Started 2026-12-08 on `agent/license`.');
  const running = readQueue(started.text).blocks.inProgress.entries[0].text;
  assert.match(running.split('\n')[0], /Started 2026-12-08 on `agent\/license`/);
  assert.match(taskParts(running).full, /Then restart the service/);
  assert.doesNotMatch(taskParts(running).full, /Started 2026-12-08/);
  assert.match(started.text, /### In Progress\n\n1\. .+\n   <!-- gatelane:full -->/);
  assert.equal(readQueue(started.text).blocks.approved.entries.some((entry) => entry.text === backlog), false);

  const finished = finishTask(started.text, { text: running }, 'Done: merged `agent/license`.');
  const done = readQueue(finished.text).blocks.done.entries[0].text;
  assert.match(done.split('\n')[0], /Done: merged `agent\/license`/);
  assert.match(taskParts(done).full, /Then restart the service/);
  assert.doesNotMatch(taskParts(done).full, /merged `agent\/license`/);
  assert.match(finished.text, /### Done\n\n- .+\n   <!-- gatelane:full -->/);
  assert.equal(readQueue(finished.text).blocks.inProgress.entries.length, 0);
  assert.ok(readQueue(finished.text).blocks.done.entries.some((entry) => /old thing/.test(entry.text)));
});

test('adding to the backlog appends without disturbing the order', () => {
  const result = addBacklog(QUEUE, '**New.** gamma');
  const after = readQueue(result.text);
  assert.equal(after.blocks.backlog.entries.length, 3);
  assert.match(after.blocks.backlog.entries[2].text, /gamma/);
});

test('approving takes backlog items in the order asked for', () => {
  const result = approveBacklog(QUEUE, [2, 1]);
  assert.equal(result.ok, true);
  const after = readQueue(result.text);
  assert.deepEqual(
    after.blocks.approved.entries.slice(0, 2).map((e) => e.text),
    ['later two', 'later one'],
  );
  assert.equal(after.blocks.backlog.entries.length, 0, 'the moved items leave the backlog');
  assert.ok(result.text.includes('### Backlog\n\n###') || result.text.includes('### Backlog\n'), 'the heading stays');
});

test('approving numbers that do not exist changes nothing', () => {
  const result = approveBacklog(QUEUE, [7]);
  assert.equal(result.ok, false);
  assert.equal(result.text, QUEUE);
});

test('counts ignore the In Progress placeholder', () => {
  assert.deepEqual(queueCounts(QUEUE), { ok: true, approved: 2, inProgress: 0, done: 1, backlog: 2 });
  const started = beginTask(QUEUE, { text: '**First.** alpha' }, 'Started.');
  assert.equal(queueCounts(started.text).inProgress, 1);
});

test('a broken queue is refused by every edit', () => {
  const broken = '# nothing here\n';
  for (const fn of [
    () => beginTask(broken, { text: 'x' }, 'note'),
    () => finishTask(broken, { text: 'x' }, 'record'),
    () => addBacklog(broken, 'x'),
    () => approveBacklog(broken, [1]),
  ]) {
    const result = fn();
    assert.equal(result.ok, false);
    assert.match(result.error, /queue is missing/);
  }
});
