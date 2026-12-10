import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  addBacklog,
  addToSection,
  approveBacklog,
  moveTasks,
  removeFromSection,
  replaceTask,
  approvedAt,
  beginTask,
  completeApproved,
  completeRunning,
  finishTask,
  formatTask,
  FULL_MARK,
  needsSummary,
  nextApproved,
  queueCounts,
  queueSnapshot,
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
  assert.match(after.blocks.done.entries.at(-1).text, /merged as `abc123`/);
  assert.ok(after.blocks.done.entries.some((e) => /old thing/.test(e.text)), 'older Done entries stay');
});

test('marking an approved task done moves only that task and keeps its brief', () => {
  const full = storeTask('Set the Stripe env', 'Set the Stripe env on the VPS.\n\nThen restart the service.');
  const withFull = addToSection(QUEUE, 'approved', [full]).text;
  const result = completeApproved(withFull, 3, 'Done 2026-12-09: marked done from chat.');
  assert.equal(result.ok, true);
  const after = readQueue(result.text);
  assert.equal(after.blocks.approved.entries.length, 2);
  assert.match(after.blocks.approved.entries[0].text, /First/);
  assert.match(after.blocks.approved.entries[1].text, /Second/);
  assert.equal(after.blocks.inProgress.entries.length, 0);
  const recorded = after.blocks.done.entries.at(-1).text;
  assert.match(recorded.split('\n')[0], /Set the Stripe env/);
  assert.match(recorded.split('\n')[0], /marked done from chat/);
  assert.match(taskParts(recorded).full, /Then restart the service/);
  assert.ok(after.blocks.done.entries.some((e) => /old thing/.test(e.text)), 'older Done entries stay');

  assert.equal(completeApproved(QUEUE, 9, 'Done.').ok, false);
  assert.match(completeApproved(QUEUE, 9, 'Done.').error, /no approved task 9/);
});

test('marking an in-progress task done clears that slot and leaves approved', () => {
  const started = beginTask(QUEUE, { text: '**First.** alpha' }, 'Started today.');
  const result = completeRunning(started.text, 1, 'Done 2026-12-09: marked done from chat.');
  assert.equal(result.ok, true);
  const after = readQueue(result.text);
  assert.equal(after.blocks.inProgress.entries.length, 0);
  assert.match(result.text, /Nothing in progress\./);
  assert.match(after.blocks.approved.entries[0].text, /Second/);
  assert.match(after.blocks.done.entries.at(-1).text, /First/);
  assert.match(after.blocks.done.entries.at(-1).text, /marked done from chat/);
  assert.equal(completeRunning(started.text, 2, 'Done.').ok, false);
  assert.match(completeRunning(started.text, 2, 'Done.').error, /no in-progress task 2/);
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
  const approvedEntry = readQueue(approved.text).blocks.approved.entries.at(-1);
  assert.equal(approvedEntry.text, backlog);
  assert.match(
    approved.text,
    /### Approved for Execution\n\n1\. \*\*First\.\*\* alpha\n\n2\. \*\*Second\.\*\* beta\n\n3\. .+\n   <!-- gatelane:full -->/,
  );

  const started = beginTask(approved.text, approvedEntry, 'Started 2026-12-08 on `agent/license`.');
  const running = readQueue(started.text).blocks.inProgress.entries[0].text;
  assert.match(running.split('\n')[0], /Started 2026-12-08 on `agent\/license`/);
  assert.match(taskParts(running).full, /Then restart the service/);
  assert.doesNotMatch(taskParts(running).full, /Started 2026-12-08/);
  assert.match(started.text, /### In Progress\n\n1\. .+\n   <!-- gatelane:full -->/);
  assert.equal(readQueue(started.text).blocks.approved.entries.some((entry) => entry.text === backlog), false);

  const finished = finishTask(started.text, { text: running }, 'Done: merged `agent/license`.');
  const done = readQueue(finished.text).blocks.done.entries.at(-1).text;
  assert.match(done.split('\n')[0], /Done: merged `agent\/license`/);
  assert.match(taskParts(done).full, /Then restart the service/);
  assert.doesNotMatch(taskParts(done).full, /merged `agent\/license`/);
  assert.match(finished.text, /### Done\n\n- old thing\n\n- .+\n   <!-- gatelane:full -->/);
  assert.equal(readQueue(finished.text).blocks.inProgress.entries.length, 0);
  assert.ok(readQueue(finished.text).blocks.done.entries.some((entry) => /old thing/.test(entry.text)));
});

test('tasks go to the bottom of the named section, in the order given', () => {
  const approved = addToSection(QUEUE, 'approved', ['Workflow for managed bridge.', 'Workflow for full 1-time setup.']);
  const after = readQueue(approved.text);
  assert.deepEqual(
    after.blocks.approved.entries.slice(-2).map((entry) => entry.text),
    ['Workflow for managed bridge.', 'Workflow for full 1-time setup.'],
  );
  assert.match(after.blocks.approved.entries[0].text, /First/, 'the older approved task keeps its place');
  assert.equal(after.blocks.backlog.entries.length, 2);

  const running = addToSection(QUEUE, 'inProgress', ['watch the deploy']);
  assert.match(readQueue(running.text).blocks.inProgress.entries[0].text, /watch the deploy/);
  assert.doesNotMatch(running.text, /Nothing in progress/);

  const done = addToSection(QUEUE, 'done', ['note the cutoff']);
  assert.match(readQueue(done.text).blocks.done.entries[0].text, /old thing/);
  assert.match(readQueue(done.text).blocks.done.entries.at(-1).text, /note the cutoff/);
});

test('a task whose brief has numbered steps stays one entry', () => {
  const task = 'Fix the login form.\n1. Reject an empty email.\n2. Show the error under the field.';
  const written = addBacklog(QUEUE, task);
  const again = addBacklog(written.text, 'a later task');
  const entries = readQueue(again.text).blocks.backlog.entries;
  assert.match(entries.at(-2).text, /Reject an empty email/);
  assert.match(entries.at(-2).text, /Show the error under the field/);
  assert.equal(entries.at(-1).text, 'a later task');
});

test('adding to the backlog appends without disturbing the order', () => {
  const result = addBacklog(QUEUE, '**New.** gamma');
  const after = readQueue(result.text);
  assert.equal(after.blocks.backlog.entries.length, 3);
  assert.match(after.blocks.backlog.entries[2].text, /gamma/);
});

test('approving takes backlog items to the bottom of approved, in the order asked for', () => {
  const result = approveBacklog(QUEUE, [2, 1]);
  assert.equal(result.ok, true);
  const after = readQueue(result.text);
  assert.deepEqual(
    after.blocks.approved.entries.slice(-2).map((e) => e.text),
    ['later two', 'later one'],
  );
  assert.match(after.blocks.approved.entries[0].text, /First/, 'already approved work is not jumped');
  assert.equal(after.blocks.backlog.entries.length, 0, 'the moved items leave the backlog');
  assert.ok(result.text.includes('### Backlog\n\n###') || result.text.includes('### Backlog\n'), 'the heading stays');
});

test('clearing a section drops every item, and a number drops only that one', () => {
  const cleared = removeFromSection(QUEUE, 'backlog');
  assert.equal(cleared.ok, true);
  assert.equal(cleared.removed, 2);
  assert.equal(readQueue(cleared.text).blocks.backlog.entries.length, 0);
  assert.equal(readQueue(cleared.text).blocks.approved.entries.length, 2);
  const one = removeFromSection(QUEUE, 'approved', [2]);
  assert.equal(one.removed, 1);
  assert.match(readQueue(one.text).blocks.approved.entries[0].text, /First/);
  assert.equal(removeFromSection(QUEUE, 'backlog', [9]).ok, false);
});

test('any item can move to any section, including back out of done', () => {
  const parked = moveTasks(QUEUE, 'backlog', 'approved', [2], { at: 1 });
  assert.equal(parked.ok, true);
  const parkedQueue = readQueue(parked.text);
  assert.match(parkedQueue.blocks.approved.entries[0].text, /later two/);
  assert.match(parkedQueue.blocks.approved.entries[1].text, /First/);
  assert.equal(parkedQueue.blocks.backlog.entries.length, 1);

  const back = moveTasks(QUEUE, 'done', 'backlog', [1]);
  assert.equal(back.ok, true);
  const restored = readQueue(back.text);
  assert.equal(restored.blocks.done.entries.length, 0);
  assert.match(restored.blocks.backlog.entries.at(-1).text, /old thing/);

  const order = moveTasks(QUEUE, 'approved', 'approved', [2, 1]);
  const ordered = readQueue(order.text);
  assert.match(ordered.blocks.approved.entries[0].text, /Second/);
  assert.match(ordered.blocks.approved.entries[1].text, /First/);
});

test('an item can be rewritten in place', () => {
  const result = replaceTask(QUEUE, 'backlog', 1, 'a rewritten backlog item');
  assert.equal(result.ok, true);
  const after = readQueue(result.text);
  assert.equal(after.blocks.backlog.entries[0].text, 'a rewritten backlog item');
  assert.match(after.blocks.backlog.entries[1].text, /later two/);
  assert.equal(replaceTask(QUEUE, 'backlog', 9, 'nope').ok, false);
});

test('approving numbers that do not exist changes nothing', () => {
  const result = approveBacklog(QUEUE, [7]);
  assert.equal(result.ok, false);
  assert.equal(result.text, QUEUE);
});

test('a finished task is written under the older ones and still reads as recent', () => {
  const started = beginTask(QUEUE, { text: '**First.** alpha' }, 'Started today.');
  const finished = finishTask(started.text, { text: '**First.** alpha' }, 'Done today.');
  const entries = readQueue(finished.text).blocks.done.entries;
  assert.equal(entries[0].text, 'old thing', 'the older record keeps its place');
  assert.match(entries.at(-1).text, /Done today/);
  const snapshot = queueSnapshot(finished.text);
  assert.match(snapshot, /Done recently:\n1\. \*\*First\.\*\* alpha Started today\. Done today\./);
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
