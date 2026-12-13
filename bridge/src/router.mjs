// Which model provider answers, and what happens when one of them stops
// answering. A provider that just failed is skipped for a while instead of being
// retried on every call, which is the difference between a task that waits for a
// provider to recover and one that dies on the same error four times.

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export function routerPath(values = {}) {
  const root = String(values.QUEUE_REPO || '').trim() || values.AGENT_REPO || '';
  if (!root) return '';
  return join(root, '.gatelane', 'providers.json');
}

// A 429, a 5xx, or a dropped socket is worth waiting out. A bad key or an empty
// wallet is not: that needs the user, so it rests for an hour and says why.
export function classifyFailure(error) {
  const text = String(error?.message ?? error ?? '');
  const status = Number(/(?:HTTP|status)\s*(\d{3})/i.exec(text)?.[1] ?? 0);
  if (status === 408 || status === 409 || status === 425 || status === 429 || status >= 500) {
    return { retryable: true, kind: 'busy', cooldownMs: 2 * 60_000, why: `provider busy (${status})` };
  }
  if (status === 401 || status === 402 || status === 403) {
    return { retryable: false, kind: 'blocked', cooldownMs: 60 * 60_000, why: `provider refused the request (${status}) — check the key or the credit` };
  }
  if (/rate.?limit|too many requests|quota|ECONNRESET|ECONNREFUSED|socket hang up|timed out|fetch failed|network/i.test(text)) {
    return { retryable: true, kind: 'busy', cooldownMs: 2 * 60_000, why: 'provider is unreachable or rate limited' };
  }
  return { retryable: true, kind: 'unknown', cooldownMs: 5 * 60_000, why: 'provider failed' };
}

export async function readHealth(values = {}, { read = readFile, now = new Date() } = {}) {
  const path = routerPath(values);
  const empty = { ok: true, path, providers: {} };
  if (!path) return empty;
  try {
    const parsed = JSON.parse(await read(path, 'utf8'));
    const providers = {};
    for (const [name, entry] of Object.entries(parsed?.providers ?? {})) {
      const until = Number(entry?.until ?? 0) || 0;
      // An expired cooldown is forgotten here, so the file never grows stale.
      if (until > new Date(now).getTime()) providers[name] = { until, failures: Number(entry.failures ?? 0) || 0, why: String(entry.why ?? '') };
    }
    return { ok: true, path, providers };
  } catch {
    return empty;
  }
}

export async function writeHealth(values = {}, providers = {}, { write = writeFile, mkdirImpl = mkdir, now = new Date() } = {}) {
  const path = routerPath(values);
  if (!path) return { ok: false, error: 'no queue repo to keep provider health in' };
  await mkdirImpl(dirname(path), { recursive: true });
  const body = { updatedAt: new Date(now).toISOString(), providers };
  await write(path, `${JSON.stringify(body, null, 2)}\n`);
  return { ok: true, path };
}

// A provider in cooldown is not called at all; the caller is told how long.
export function coolingDown(health, provider, { now = new Date() } = {}) {
  const entry = health?.providers?.[provider];
  if (!entry) return null;
  const left = Number(entry.until) - new Date(now).getTime();
  if (!(left > 0)) return null;
  return { ms: left, seconds: Math.max(1, Math.round(left / 1000)), why: entry.why || 'cooling down' };
}

// Backs off further each time the same provider fails in a row, up to half an hour.
export async function noteFailure(values, provider, error, { now = new Date(), read = readFile, write = writeFile, mkdirImpl = mkdir } = {}) {
  const health = await readHealth(values, { read, now });
  const previous = health.providers[provider]?.failures ?? 0;
  const failures = previous + 1;
  const base = classifyFailure(error);
  const wait = Math.min(30 * 60_000, base.cooldownMs * 2 ** Math.min(previous, 5));
  health.providers[provider] = { until: new Date(now).getTime() + wait, failures, why: base.why };
  await writeHealth(values, health.providers, { write, mkdirImpl, now });
  return { provider, failures, waitMs: wait, why: base.why, retryable: base.retryable };
}

export async function noteSuccess(values, provider, { now = new Date(), read = readFile, write = writeFile, mkdirImpl = mkdir } = {}) {
  const health = await readHealth(values, { read, now });
  if (!health.providers[provider]) return { ok: true, changed: false };
  delete health.providers[provider];
  await writeHealth(values, health.providers, { write, mkdirImpl, now });
  return { ok: true, changed: true };
}

// The two calls a model client needs, bound to one set of values.
export function routerFor(values = {}, deps = {}) {
  return {
    health: (now = new Date()) => readHealth(values, { ...deps, now }),
    noteSuccess: (provider, now = new Date()) => noteSuccess(values, provider, { ...deps, now }),
    noteFailure: (provider, error, now = new Date()) => noteFailure(values, provider, error, { ...deps, now }),
  };
}

