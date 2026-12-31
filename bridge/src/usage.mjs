// Spend guards that need no token accounting: how many tasks ran today, and how
// long they took. Kept in the queue repo so a restart does not reset the count.

import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { stampOf } from './sort.mjs';

// Persistent daily usage ledger (tokens and estimated cost) kept beside the
// queue. It survives session rotation and restarts inside a day, and starts
// from zero again when the date changes at midnight. Reading it is local file
// work: showing usage costs no model tokens and no API call.
export function costPath(values = {}) {
  const root = String(values.QUEUE_REPO || '').trim() || values.AGENT_REPO || '';
  if (!root) return '';
  return join(root, '.gatelane', 'cost.json');
}

export function emptyCostUsage() {
  return { date: '', inputTokens: 0, outputTokens: 0, reasoningTokens: 0, cost: 0, calls: 0, tasks: 0, updatedAt: '' };
}

function cleanCostUsage(value, today = stampOf(new Date())) {
  const n = (x) => {
    const v = Number(x);
    return Number.isFinite(v) && v > 0 ? v : 0;
  };
  const date = String(value?.date ?? '').trim();
  if (date && date !== today) return emptyCostUsage();
  return {
    date: date || today,
    inputTokens: Math.round(n(value?.inputTokens)),
    outputTokens: Math.round(n(value?.outputTokens)),
    reasoningTokens: Math.round(n(value?.reasoningTokens)),
    cost: Number(n(value?.cost).toFixed(6)),
    calls: Math.round(n(value?.calls)),
    tasks: Math.round(n(value?.tasks)),
    updatedAt: String(value?.updatedAt ?? ''),
  };
}

export async function readCostUsage(values = {}, { now = new Date(), read = readFile } = {}) {
  const today = stampOf(now);
  const path = costPath(values);
  if (!path) return { ok: true, ...emptyCostUsage(), date: today };
  try {
    const saved = cleanCostUsage(JSON.parse(await read(path, 'utf8')), today);
    return { ok: true, ...saved, date: today };
  } catch {
    return { ok: true, ...emptyCostUsage(), date: today };
  }
}

const costWrites = new Map();

// Adds one run's usage to today's ledger. A stored file from an earlier day is
// treated as empty, so usage resets at midnight without a timer. Writes are
// serialized per file and go through a temp file + rename, so two turns in one
// bridge cannot clobber each other or leave half a JSON file behind.
export async function recordCostUsage(
  values,
  usage = {},
  { now = new Date(), read = readFile, write = writeFile, renameImpl = rename, mkdirImpl = mkdir } = {},
) {
  const path = costPath(values);
  if (!path) return { ok: false, error: 'no queue repo to keep cost in' };
  const today = stampOf(now);
  const n = (x) => {
    const v = Number(x);
    return Number.isFinite(v) && v > 0 ? v : 0;
  };
  const add = {
    inputTokens: Math.round(n(usage.inputTokens)),
    outputTokens: Math.round(n(usage.outputTokens)),
    reasoningTokens: Math.round(n(usage.reasoningTokens)),
    cost: n(usage.cost),
    calls: Math.round(n(usage.calls) || (n(usage.inputTokens) || n(usage.outputTokens) ? 1 : 0)),
    tasks: Math.round(n(usage.tasks)),
  };
  if (!add.inputTokens && !add.outputTokens && !add.reasoningTokens && !add.cost && !add.calls && !add.tasks) {
    return { ok: true, skipped: true, ...(await readCostUsage(values, { now, read })) };
  }
  const previous = costWrites.get(path) ?? Promise.resolve();
  const task = previous
    .catch(() => {})
    .then(async () => {
      const before = await readCostUsage(values, { now, read });
      const after = {
        date: today,
        inputTokens: before.inputTokens + add.inputTokens,
        outputTokens: before.outputTokens + add.outputTokens,
        reasoningTokens: before.reasoningTokens + add.reasoningTokens,
        cost: Number((before.cost + add.cost).toFixed(6)),
        calls: before.calls + add.calls,
        tasks: before.tasks + add.tasks,
        updatedAt: new Date(now).toISOString(),
      };
      await mkdirImpl(dirname(path), { recursive: true });
      const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
      await write(tmp, `${JSON.stringify(after, null, 2)}\n`);
      await renameImpl(tmp, path);
      return { ok: true, path, ...after };
    });
  costWrites.set(path, task);
  try {
    return await task;
  } finally {
    if (costWrites.get(path) === task) costWrites.delete(path);
  }
}

export function costUsageLine(cost = {}) {
  const c = { ...emptyCostUsage(), ...cost };
  const fmt = (value) => Number(value || 0).toLocaleString('en-US');
  const bits = [
    `today usage: ${fmt(c.inputTokens)} in / ${fmt(c.outputTokens)} out`,
  ];
  if (c.reasoningTokens) bits.push(`(${fmt(c.reasoningTokens)} reasoning)`);
  bits.push(`over ${fmt(c.calls)} model call${c.calls === 1 ? '' : 's'}`);
  if (c.tasks) bits.push(`· ${fmt(c.tasks)} task${c.tasks === 1 ? '' : 's'}`);
  bits.push(`· $${Number(c.cost || 0).toFixed(4)} estimated`);
  return bits.join(' ');
}

// The model configured for this bridge, so the footer can name what answered.
export function activeModel(values = {}) {
  return String(values.CLINE_MODEL || values.OPENROUTER_CODING_MODEL || values.LOCAL_LLM_MODEL || '').trim();
}

// The compact line carried by every reply: today's tokens and cost, nothing
// else, plus the model that answered when one is known. Read from the local
// daily ledger, so it costs no model tokens.
export function usageFooter(cost = {}, { model = '' } = {}) {
  const c = { ...emptyCostUsage(), ...cost };
  const fmt = (value) => Number(value || 0).toLocaleString('en-US');
  const reasoning = c.reasoningTokens ? ` (${fmt(c.reasoningTokens)} reasoning)` : '';
  const named = String(model ?? '').trim();
  const who = named ? ` · ${named}` : '';
  return `today usage: ${fmt(c.inputTokens)} in / ${fmt(c.outputTokens)} out${reasoning} · $${Number(c.cost || 0).toFixed(4)}${who}`;
}

// Appends the daily usage footer to a reply. A reply that already carries the
// detailed `today usage:` line (the usage/status command) is left as it is.
export async function withUsageFooter(values = {}, text = '', { now = new Date(), read = readFile, model = '' } = {}) {
  const body = String(text ?? '').trimEnd();
  if (!body) return '';
  if (body.includes('today usage:')) return body;
  const cost = await readCostUsage(values, { now, read });
  return `${body}\n\n${usageFooter(cost, { model: model || activeModel(values) })}`;
}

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
