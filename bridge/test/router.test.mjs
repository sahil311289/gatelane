import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { classifyFailure, coolingDown, noteFailure, noteSuccess, readHealth, routerFor, routerPath } from '../src/router.mjs';

const at = (iso) => new Date(iso);
async function freshRepo() {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-router-'));
  return { QUEUE_REPO: dir };
}

test('a busy provider and a refused one are told apart', () => {
  assert.deepEqual(classifyFailure('OpenRouter call failed: rate limited (HTTP 429)').kind, 'busy');
  assert.equal(classifyFailure('HTTP 503').retryable, true);
  assert.equal(classifyFailure('ECONNRESET').kind, 'busy');
  const blocked = classifyFailure('OpenRouter call failed: No auth credentials found (HTTP 401)');
  assert.equal(blocked.kind, 'blocked');
  assert.equal(blocked.retryable, false);
  assert.match(blocked.why, /check the key or the credit/);
});

test('a failure puts a provider in cooldown, and a success takes it out', async () => {
  const values = await freshRepo();
  const now = at('2026-12-12T10:00:00Z');
  const noted = await noteFailure(values, 'openrouter', 'HTTP 429', { now });
  assert.ok(noted.waitMs >= 60_000);
  const cooling = coolingDown(await readHealth(values, { now }), 'openrouter', { now });
  assert.ok(cooling, 'the provider is skipped');
  assert.ok(cooling.seconds > 0);
  assert.match(cooling.why, /busy/);

  // After the cooldown has passed it is tried again, without a new file.
  const later = new Date(now.getTime() + noted.waitMs + 1000);
  assert.equal(coolingDown(await readHealth(values, { now: later }), 'openrouter', { now: later }), null);

  await noteFailure(values, 'openrouter', 'HTTP 429', { now });
  await noteSuccess(values, 'openrouter', { now });
  assert.deepEqual((await readHealth(values, { now })).providers, {});
});

test('each failure in a row waits longer, up to half an hour', async () => {
  const values = await freshRepo();
  const now = at('2026-12-12T10:00:00Z');
  const waits = [];
  for (let i = 0; i < 6; i += 1) waits.push((await noteFailure(values, 'local', 'HTTP 500', { now })).waitMs);
  assert.ok(waits[1] > waits[0]);
  assert.equal(Math.max(...waits), 30 * 60_000);
  const saved = JSON.parse(await readFile(routerPath(values), 'utf8'));
  assert.equal(saved.providers.local.failures, 6);
});

test('the router bound to a repo reads and writes the same file', async () => {
  const values = await freshRepo();
  const now = at('2026-12-12T10:00:00Z');
  const router = routerFor(values);
  await router.noteFailure('openrouter', 'HTTP 429', now);
  const health = await router.health(now);
  assert.ok(health.providers.openrouter);
  assert.equal(health.providers.openrouter.failures, 1);
});
