// Spend guards that need no token accounting: how many tasks ran today, and how
// long they took. Kept in the queue repo so a restart does not reset the count.

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { stampOf } from './sort.mjs';

export function usagePath(values = {}) {
  const root = String(values.QUEUE_REPO || '').trim() || values.AGENT_REPO || '';
  if (!root) return '';
  return join(root, '.gatelane', 'usage.json');
}

export async function readUsage(values, { read = readFile } = {}) {
  const path = usagePath(values);
  if (!path) return { ok: true, date: '', tasks: 0, minutes: 0 };
  try {
    const parsed = JSON.parse(await read(path, 'utf8'));
    return {
      ok: true,
      date: String(parsed.date ?? ''),
      tasks: Number(parsed.tasks ?? 0) || 0,
      minutes: Number(parsed.minutes ?? 0) || 0,
    };
  } catch {
    return { ok: true, date: '', tasks: 0, minutes: 0 };
  }
}

// Today's numbers; a file from an earlier day counts as zero.
export async function todayUsage(values, { now = new Date(), read = readFile } = {}) {
  const usage = await readUsage(values, { read });
  const today = stampOf(now);
  if (usage.date !== today) return { ok: true, date: today, tasks: 0, minutes: 0 };
  return usage;
}

export async function recordRun(values, { minutes = 0, now = new Date() } = {}, { read = readFile, write = writeFile, mkdirImpl = mkdir } = {}) {
  const path = usagePath(values);
  if (!path) return { ok: false, error: 'no queue repo to keep usage in' };
  const before = await todayUsage(values, { now, read });
  const after = {
    date: stampOf(now),
    tasks: before.tasks + 1,
    minutes: Number((before.minutes + Math.max(0, Number(minutes) || 0)).toFixed(1)),
    updatedAt: new Date(now).toISOString(),
  };
  await mkdirImpl(dirname(path), { recursive: true });
  await write(path, `${JSON.stringify(after, null, 2)}\n`);
  return { ok: true, ...after };
}

// The cap check `start` runs before doing anything. 0 means unlimited.
export function capCheck({ rules, usage }) {
  const tasks = Number(usage?.tasks ?? 0);
  const minutes = Number(usage?.minutes ?? 0);
  if (rules.maxTasksPerDay > 0 && tasks >= rules.maxTasksPerDay) {
    return { ok: false, reason: `${tasks} tasks already ran today and the limit is ${rules.maxTasksPerDay}` };
  }
  if (rules.maxRunMinutesPerDay > 0 && minutes >= rules.maxRunMinutesPerDay) {
    return {
      ok: false,
      reason: `${Math.round(minutes)} minutes of agent time used today and the limit is ${rules.maxRunMinutesPerDay}`,
    };
  }
  return { ok: true, tasks, minutes };
}

export function describeUsage(usage, rules) {
  const parts = [`today: ${usage.tasks} task${usage.tasks === 1 ? '' : 's'}, ${Math.round(usage.minutes)} min`];
  if (rules.maxTasksPerDay > 0) parts.push(`cap ${rules.maxTasksPerDay} tasks`);
  if (rules.maxRunMinutesPerDay > 0) parts.push(`cap ${rules.maxRunMinutesPerDay} min`);
  if (rules.maxTasksPerDay === 0 && rules.maxRunMinutesPerDay === 0) parts.push('no daily cap');
  return parts.join(' · ');
}
