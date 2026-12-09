import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  dueForSort,
  lastSortedAt,
  parseOrderAnswer,
  parseSortTime,
  readApproved,
  reorderApproved,
  stampOf,
} from '../src/sort.mjs';

const QUEUE = [
  '# Tasks',
  '',
  '### Approved for Execution',
  '1. **First.** Do the first thing.',
  '2. **Second.** Do the second thing.',
  '3. **Third.** Do the third thing.',
  '### In Progress',
  '',
  'Nothing in progress.',
  '### Done',
  '### Backlog',
  '1. later',
].join('\n');

test('the sort time is HH:MM or it is refused', () => {
  assert.deepEqual(parseSortTime('6:05'), { ok: true, hour: 6, minute: 5, text: '06:05' });
  assert.equal(parseSortTime('24:00').ok, false);
  assert.equal(parseSortTime('soon').ok, false);
  assert.equal(parseSortTime('', '07:30').text, '07:30');
});

test('the sort runs once a day, after its time', () => {
  const morning = new Date('2026-12-07T05:00:00');
  assert.equal(dueForSort({ now: morning, sortTime: '06:00' }).due, false, 'too early');

  const atSix = new Date('2026-12-07T06:01:00');
  assert.equal(dueForSort({ now: atSix, sortTime: '06:00' }).due, true);

  assert.equal(
    dueForSort({ now: atSix, sortTime: '06:00', lastSortStamp: '2026-12-07T06:00:11' }).due,
    false,
    'already done today',
  );
  assert.equal(
    dueForSort({ now: atSix, sortTime: '06:00', lastSortStamp: '2026-12-06T06:00:11' }).due,
    true,
    'yesterday does not count',
  );
});

test('the stamp is read back from the queue', () => {
  const sorted = reorderApproved(QUEUE, [2, 0, 1], { stamp: new Date('2026-12-07T06:00:11') });
  assert.equal(lastSortedAt(sorted.text), '2026-12-07T06:00:11');
  assert.equal(lastSortedAt(QUEUE), '');
  assert.equal(stampOf(new Date('2026-12-07T23:59:00')), '2026-12-07');
});

test('entries are read with their text intact', () => {
  const { ok, entries } = readApproved(QUEUE);
  assert.equal(ok, true);
  assert.equal(entries.length, 3);
  assert.equal(entries[1].text, '**Second.** Do the second thing.');
});

test('a new order renumbers the approved list and leaves the rest alone', () => {
  const result = reorderApproved(QUEUE, [2, 1, 0], { stamp: new Date('2026-12-07T06:00:00') });
  assert.equal(result.ok, true);
  const lines = result.text.split('\n');
  const approved = lines.slice(lines.indexOf('### Approved for Execution') + 1, lines.indexOf('### In Progress'));
  assert.deepEqual(
    approved.filter((l) => /^\d+\.\s/.test(l)),
    [
      '1. **Third.** Do the third thing.',
      '2. **Second.** Do the second thing.',
      '3. **First.** Do the first thing.',
    ],
  );
  assert.ok(result.text.includes('### Backlog\n1. later'), 'the backlog is untouched');
  assert.ok(result.text.includes('Nothing in progress.'), 'in progress is untouched');
});

test('a partial or nonsense answer never loses a task', () => {
  const partial = reorderApproved(QUEUE, [2], { stamp: new Date('2026-12-07T06:00:00') });
  const texts = readApproved(partial.text).entries.map((e) => e.text);
  assert.equal(texts.length, 3);
  assert.match(texts[0], /Third/);
  assert.deepEqual(
    texts.slice(1).sort(),
    ['**First.** Do the first thing.', '**Second.** Do the second thing.'],
  );

  const junk = reorderApproved(QUEUE, [99, -1, 0], { stamp: new Date('2026-12-07T06:00:00') });
  assert.equal(readApproved(junk.text).entries.length, 3);
});

test('fewer than two tasks is not a sort', () => {
  const single = '### Approved for Execution\n1. only one\n### In Progress\n';
  const result = reorderApproved(single, [0]);
  assert.equal(result.ok, true);
  assert.equal(result.changed, false);
});

test('a model answer becomes an order', () => {
  assert.deepEqual(parseOrderAnswer('3, 1, 2', 3), [2, 0, 1]);
  assert.deepEqual(parseOrderAnswer('[2,1]', 2), [1, 0]);
  assert.deepEqual(parseOrderAnswer('9, 1, 1', 2), [0], 'out of range and repeats are dropped');
  assert.deepEqual(parseOrderAnswer('', 3), []);
});

test('sorting keeps a brief indented under its title', () => {
  const queue = [
    '### Approved for Execution',
    '',
    '1. Set the license values',
    '   <!-- gatelane:full -->',
    '   Add the three keys.',
    '',
    '   Then restart the service.',
    '2. **Second.** leave this',
    '### In Progress',
    'Nothing in progress.',
  ].join('\n');
  const same = reorderApproved(queue, [0, 1], { stamp: new Date('2026-12-08T06:00:00') });
  assert.equal(same.changed, false, 'an already stored brief is not rewritten when the order is unchanged');

  const result = reorderApproved(queue, [1, 0], { stamp: new Date('2026-12-08T06:00:00') });
  assert.equal(result.changed, true);
  const entries = readApproved(result.text).entries;
  assert.match(entries[0].text, /Second/);
  assert.match(entries[1].text, /Then restart the service/);
  assert.match(result.text, /\n   <!-- gatelane:full -->/);
  assert.equal(result.text.includes('\n<!-- gatelane:full -->'), false);
});

test('a queue without the approved heading is refused', () => {
  const result = reorderApproved('# just a readme\n', [0]);
  assert.equal(result.ok, false);
  assert.match(result.error, /Approved for Execution/);
});
