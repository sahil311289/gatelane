// Today's order, for trackers that cannot be re-ordered. GitHub has no issue
// order and Jira's priority field is too coarse to rank twenty tasks, so the sort
// records the order it chose in one small file and `start next` obeys it. The
// tracker stays the source of truth for *what* is approved; this file only says
// which one is first today.

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { stampOf } from './sort.mjs';

export function orderPath(values = {}) {
  const root = (values.QUEUE_REPO || '').trim() || values.AGENT_REPO || '';
  if (!root) return '';
  return join(root, '.gatelane', 'order.json');
}

export async function readOrder(values, { read = readFile } = {}) {
  const path = orderPath(values);
  if (!path) return { ok: false, error: 'no queue repo or work repo to keep an order in' };
  try {
    const parsed = JSON.parse(await read(path, 'utf8'));
    return { ok: true, date: String(parsed.date ?? ''), ids: Array.isArray(parsed.ids) ? parsed.ids : [] };
  } catch {
    return { ok: true, date: '', ids: [] };
  }
}

export async function saveOrder(values, ids, { write = writeFile, mkdirImpl = mkdir, now = new Date() } = {}) {
  const path = orderPath(values);
  if (!path) return { ok: false, error: 'no queue repo or work repo to keep an order in' };
  await mkdirImpl(dirname(path), { recursive: true });
  const payload = { date: stampOf(now), sortedAt: new Date(now).toISOString(), ids };
  await write(path, `${JSON.stringify(payload, null, 2)}\n`);
  return { ok: true, path, date: payload.date };
}

// The stored order, applied to today's tasks. Ids that are gone are skipped;
// tasks the order does not mention keep their provider order at the end.
export function applyOrder(tasks, order = { date: '', ids: [] }, today = stampOf(new Date())) {
  const list = Array.isArray(tasks) ? tasks : [];
  if (!order?.ids?.length) return list;
  if (order.date && order.date !== today) return list;
  const byId = new Map(list.map((task) => [task.id, task]));
  const ordered = [];
  for (const id of order.ids) {
    const task = byId.get(id);
    if (task) {
      ordered.push(task);
      byId.delete(id);
    }
  }
  return [...ordered, ...list.filter((task) => byId.has(task.id))];
}
