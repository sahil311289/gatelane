import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { applyOrder, orderPath, readOrder, saveOrder } from '../src/order.mjs';
import { stampOf } from '../src/sort.mjs';

const tasks = [
  { id: 'gh#1', title: 'First' },
  { id: 'gh#2', title: 'Second' },
  { id: 'gh#3', title: 'Third' },
];

test('a missing order file is an empty order, not an error', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-order-'));
  const order = await readOrder({ QUEUE_REPO: dir });
  assert.equal(order.ok, true);
  assert.deepEqual(order.ids, []);
  assert.equal(order.date, '');
});

test('it is kept under the queue repo, and read back the same day', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-order-'));
  assert.equal(orderPath({ QUEUE_REPO: dir }), join(dir, '.gatelane', 'order.json'));
  assert.equal(orderPath({ QUEUE_REPO: '', AGENT_REPO: dir }), join(dir, '.gatelane', 'order.json'));
  assert.equal(orderPath({}), '');

  const saved = await saveOrder({ QUEUE_REPO: dir }, ['gh#2', 'gh#1', 'gh#3']);
  assert.equal(saved.ok, true);
  assert.equal(saved.date, stampOf(new Date()));
  const back = await readOrder({ QUEUE_REPO: dir });
  assert.deepEqual(back.ids, ['gh#2', 'gh#1', 'gh#3']);
  assert.match(await readFile(join(dir, '.gatelane', 'order.json'), 'utf8'), /"ids"/);
});

test('the order is applied only on the day it was made', () => {
  const today = stampOf(new Date());
  const order = { date: today, ids: ['gh#3', 'gh#1'] };
  assert.deepEqual(applyOrder(tasks, order).map((t) => t.id), ['gh#3', 'gh#1', 'gh#2']);
  assert.deepEqual(applyOrder(tasks, { date: '2020-01-01', ids: ['gh#3'] }).map((t) => t.id), [
    'gh#1',
    'gh#2',
    'gh#3',
  ]);
  assert.deepEqual(applyOrder(tasks, { date: today, ids: [] }).map((t) => t.id), ['gh#1', 'gh#2', 'gh#3']);
});

test('ids that disappeared are skipped, new tasks keep their place at the end', () => {
  const today = stampOf(new Date());
  const ordered = applyOrder(tasks, { date: today, ids: ['gh#9', 'gh#2'] });
  assert.deepEqual(ordered.map((t) => t.id), ['gh#2', 'gh#1', 'gh#3']);
});

test('a corrupt file is treated as no order', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-order-'));
  await writeFile(join(dir, '.gatelane', 'order.json'), '{not json').catch(async () => {
    const { mkdir } = await import('node:fs/promises');
    await mkdir(join(dir, '.gatelane'), { recursive: true });
    await writeFile(join(dir, '.gatelane', 'order.json'), '{not json');
  });
  const order = await readOrder({ QUEUE_REPO: dir });
  assert.equal(order.ok, true);
  assert.deepEqual(order.ids, []);
});
