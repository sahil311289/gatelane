// What today cost, in dollars, and the two limits that decide how the day goes.
//
// The number is taken from the provider's own account (OpenRouter reports spend
// for the key), not from a price table: a table of per-token prices is a guess
// that goes stale the day a model changes, while the provider's usage figure is
// the same number as the invoice. A local model costs nothing, so it is zero
// without a call.

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { requestJson } from './http.mjs';
import { stampOf } from './sort.mjs';

export function spendPath(values = {}) {
  const root = String(values.QUEUE_REPO || '').trim() || values.AGENT_REPO || '';
  if (!root) return '';
  return join(root, '.gatelane', 'spend.json');
}

// Both limits are dollars per day. 0 means no limit.
export function spendCaps(values = {}) {
  const read = (key) => {
    const n = Number(String(values[key] ?? '').trim());
    return Number.isFinite(n) && n > 0 ? n : 0;
  };
  return { soft: read('DAILY_SOFT_USD'), hard: read('DAILY_HARD_USD') };
}

async function readSpend(values, { read = readFile } = {}) {
  const path = spendPath(values);
  if (!path) return null;
  try {
    return JSON.parse(await read(path, 'utf8'));
  } catch {
    return null;
  }
}

async function writeSpend(values, entry, { write = writeFile, mkdirImpl = mkdir } = {}) {
  const path = spendPath(values);
  if (!path) return { ok: false, error: 'no queue repo to keep spending in' };
  await mkdirImpl(dirname(path), { recursive: true });
  await write(path, `${JSON.stringify(entry, null, 2)}\n`);
  return { ok: true, path };
}

// The provider's account total, in dollars. Null when there is nothing to ask.
export async function providerUsage(values = {}, { fetchImpl = fetch } = {}) {
  const order = String(values.MODEL_ORDER || 'openrouter')
    .split(',')
    .map((part) => part.trim());
  const key = String(values.OPENROUTER_API_KEY ?? '').trim();
  if (!order.includes('openrouter') || !key) return { ok: true, skipped: true, usage: null };
  const result = await requestJson('https://openrouter.ai/api/v1/key', {
    method: 'GET',
    headers: { authorization: `Bearer ${key}` },
    fetchImpl,
    timeoutMs: 10_000,
  });
  if (!result.ok) return { ok: false, error: result.error || `HTTP ${result.status}`, usage: null };
  const usage = Number(result.body?.data?.usage ?? 0);
  if (!Number.isFinite(usage)) return { ok: false, error: 'no usage figure', usage: null };
  return { ok: true, usage, limit: Number(result.body?.data?.limit ?? 0) || 0 };
}

// Today's spend: the provider total minus the total at the start of the day. The
// first call of a day sets the baseline, so a key that already spent $30 before
// today does not look like today's spending.
export async function todaySpend(values = {}, { now = new Date(), read = readFile, write = writeFile, mkdirImpl = mkdir, fetchImpl = fetch } = {}) {
  const today = stampOf(now);
  const stored = await readSpend(values, { read });
  const sameDay = stored?.date === today;
  const drawn = await providerUsage(values, { fetchImpl });

  // Nothing to ask: a local model, or no key. Zero, without inventing a number.
  if (drawn.skipped) {
    return {
      ok: true,
      date: today,
      usd: 0,
      measured: false,
      reason: 'a local model costs nothing',
      totalUsd: stored && Number.isFinite(Number(stored.providerUsd)) ? Number(stored.providerUsd) : null,
      totalStale: false,
      caps: spendCaps(values),
    };
  }
  if (!drawn.ok) {
    const fallback = sameDay ? Number(stored?.usd ?? 0) || 0 : 0;
    return {
      ok: true,
      date: today,
      usd: fallback,
      measured: false,
      reason: drawn.error,
      totalUsd: stored && Number.isFinite(Number(stored.providerUsd)) ? Number(stored.providerUsd) : null,
      totalStale: true,
      caps: spendCaps(values),
    };
  }

  const baseline = sameDay && Number.isFinite(Number(stored?.baselineUsd)) ? Number(stored.baselineUsd) : drawn.usage;
  const usd = Math.max(0, Number((drawn.usage - baseline).toFixed(4)));
  const entry = {
    date: today,
    baselineUsd: baseline,
    providerUsd: drawn.usage,
    usd,
    updatedAt: new Date(now).toISOString(),
  };
  if (stored?.softWarnedOn === today) entry.softWarnedOn = today;
  if (stored?.nearWarnedOn === today) entry.nearWarnedOn = today;
  await writeSpend(values, entry, { write, mkdirImpl });
  return {
    ok: true,
    date: today,
    usd,
    measured: true,
    totalUsd: drawn.usage,
    totalStale: false,
    caps: spendCaps(values),
  };
}

// Records a one-off warning for the day, so the chat is told once, not every run.
export async function markWarned(values = {}, level, { now = new Date(), read = readFile, write = writeFile, mkdirImpl = mkdir } = {}) {
  const stored = (await readSpend(values, { read })) ?? {};
  const entry = { ...stored, date: stampOf(now), updatedAt: new Date(now).toISOString(), [`${level}WarnedOn`]: stampOf(now) };
  await writeSpend(values, entry, { write, mkdirImpl });
  return entry;
}

export async function warnedToday(values = {}, level, { now = new Date(), read = readFile } = {}) {
  const stored = await readSpend(values, { read });
  return Boolean(stored && stored.date === stampOf(now) && stored[`${level}WarnedOn`] === stampOf(now));
}

// Where today stands against the two limits. The soft one asks the user to slow
// down; at 90% of the hard one the chat says to rest after this task; the hard
// one stops the day and starts again tomorrow.
export function capState({ spend, now = new Date() } = {}) {
  const caps = spend?.caps ?? { soft: 0, hard: 0 };
  const usd = Number(spend?.usd ?? 0) || 0;
  const money = (n) => `$${n.toFixed(2)}`;
  const resets = 'It picks up again tomorrow at 00:00.';
  if (caps.hard > 0 && usd >= caps.hard) {
    return {
      level: 'hard',
      usd,
      caps,
      message: `Daily hard limit reached: ${money(usd)} of ${money(caps.hard)} spent today. Rest for the day. ${resets}`,
    };
  }
  if (caps.hard > 0 && usd >= caps.hard * 0.9) {
    return {
      level: 'near',
      usd,
      caps,
      message: `${money(usd)} of the ${money(caps.hard)} hard limit spent. Rest for the day after this one.`,
    };
  }
  if (caps.soft > 0 && usd >= caps.soft) {
    return {
      level: 'soft',
      usd,
      caps,
      message: `Soft limit reached: ${money(usd)} of ${money(caps.soft)} spent today. Slow down for the rest of the day.`,
    };
  }
  return { level: 'ok', usd, caps, message: '' };
}

export function describeSpend(spend) {
  const caps = spend?.caps ?? { soft: 0, hard: 0 };
  const parts = [spend?.measured ? `today $${Number(spend.usd ?? 0).toFixed(2)}` : 'today not measured'];
  if (caps.soft > 0) parts.push(`soft $${caps.soft}`);
  if (caps.hard > 0) parts.push(`hard $${caps.hard}`);
  if (caps.soft === 0 && caps.hard === 0) parts.push('no daily spend limit');
  return parts.join(' · ');
}
