import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { inspectBridge } from '../src/watchdog.mjs';
import { runWatchdog } from '../../scripts/watchdog.mjs';

const NOW = 1_800_000_000_000;
const iso = (ms) => new Date(ms).toISOString();
const healthyState = JSON.stringify({
  chat: [
    { role: 'user', text: 'why is the bot not responding?' },
    { role: 'assistant', text: 'It was a stuck session; fixed.' },
  ],
  inbox: [],
  outbox: [],
});

test('the watchdog stays silent for a healthy bridge', () => {
  const report = inspectBridge({ stateText: healthyState, logText: `${iso(NOW - 60_000)} queue is current on main\n`, now: NOW, since: NOW - 15 * 60_000, running: true, hasPid: true, pid: 1 });
  assert.deepEqual(report.issues, []);
  assert.equal(report.stuck, '');
});

test('a stuck Hermes session that was auto-reset is reported once per check window', () => {
  const log = [
    `${iso(NOW - 20 * 60_000)} hermes session had an unfinished lost turn; starting a fresh one`,
    `${iso(NOW - 2 * 60_000)} hermes session had an unfinished lost turn; starting a fresh one`,
  ].join('\n');
  const recent = inspectBridge({ stateText: healthyState, logText: log, now: NOW, since: NOW - 15 * 60_000, running: true });
  assert.equal(recent.issues.length, 1);
  assert.equal(recent.issues[0].code, 'stuck-session-healed');
  assert.match(recent.issues[0].text, /auto-reset once/);
  const later = inspectBridge({ stateText: healthyState, logText: log, now: NOW, since: NOW - 60_000, running: true });
  assert.deepEqual(later.issues, [], 'a heal older than the window is not repeated');
});

test('a dead bridge process and corrupt state are reported', () => {
  const dead = inspectBridge({ stateText: healthyState, logText: '', now: NOW, since: NOW, hasPid: true, pid: 4242, running: false });
  assert.equal(dead.issues[0].code, 'dead-bridge');
  assert.match(dead.issues[0].text, /\(pid 4242\) is not running/);
  const corrupt = inspectBridge({ stateText: '{"chat": [', logText: '', now: NOW, since: NOW, running: true });
  assert.equal(corrupt.issues[0].code, 'state-corrupt');
});

test('an active Telegram flood wait is reported instead of a stuck outbox', () => {
  const state = JSON.stringify({ chat: [], outbox: [{ chatId: '42', text: 'queued reply', at: NOW - 30 * 60_000 }] });
  const log = `${iso(NOW - 60_000)} command menu: Too Many Requests: retry after 7200`;
  const first = inspectBridge({ stateText: state, logText: log, now: NOW, since: NOW - 15 * 60_000, running: true });
  assert.deepEqual(first.issues.map((i) => i.code), ['flood-wait']);
  assert.ok(first.floodKey);
  const again = inspectBridge({ stateText: state, logText: log, now: NOW, since: NOW - 15 * 60_000, running: true, lastFlood: first.floodKey });
  assert.deepEqual(again.issues, [], 'the same flood wait is not reported twice');
});

test('queued replies left after the flood wait ended are reported as stuck', () => {
  const state = JSON.stringify({ chat: [], outbox: [{ chatId: '42', text: 'queued reply', at: NOW - 3 * 3600_000 }] });
  const log = `${iso(NOW - 2 * 3600_000)} command menu: Too Many Requests: retry after 3600`;
  const report = inspectBridge({ stateText: state, logText: log, now: NOW, since: NOW - 15 * 60_000, running: true });
  assert.deepEqual(report.issues.map((i) => i.code), ['outbox-stuck']);
  const noFlood = inspectBridge({ stateText: state, logText: '', now: NOW, since: NOW - 15 * 60_000, running: true });
  assert.deepEqual(noFlood.issues.map((i) => i.code), ['outbox-stuck']);
});

test('a last answer of "Stopped before answering." is reported once', () => {
  const state = JSON.stringify({ chat: [{ role: 'user', text: 'fix the parser' }, { role: 'assistant', text: 'Stopped before answering.' }], outbox: [] });
  const first = inspectBridge({ stateText: state, logText: '', now: NOW, since: NOW, running: true });
  assert.deepEqual(first.issues.map((i) => i.code), ['stuck-reply']);
  assert.ok(first.stuck);
  const again = inspectBridge({ stateText: state, logText: '', now: NOW, since: NOW, running: true, lastStuck: first.stuck });
  assert.deepEqual(again.issues, []);
});

test('the CLI checks one bridge, reports a dead process and keeps its watermark', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-watchdog-'));
  await mkdir(join(dir, 'logs'), { recursive: true });
  await mkdir(join(dir, '.gatelane'), { recursive: true });
  await writeFile(join(dir, '.env'), `TELEGRAM_CHAT_ID=42\nQUEUE_REPO=${dir}\n`);
  await writeFile(join(dir, '.gatelane', 'state.json'), healthyState);
  await writeFile(join(dir, 'logs', 'bridge-a.log'), `${iso(NOW - 60_000)} resuming at update 1\n`);
  await writeFile(join(dir, 'logs', 'bridge-a.pid'), '2147483646');
  const lines = [];
  const result = await runWatchdog({
    argv: ['--bridge', 'a'],
    home: dir,
    root: dir,
    now: NOW,
    list: async () => [{ id: 'a', name: 'a', envPath: join(dir, '.env') }],
    log: (line) => lines.push(line),
  });
  assert.equal(result.lines.length, 1);
  assert.match(lines[0], /^a: bridge process \(pid 2147483646\) is not running/);
  await writeFile(join(dir, 'logs', 'bridge-a.pid'), String(process.pid));
  const healthy = [];
  const clean = await runWatchdog({
    argv: ['--bridge', 'a'],
    home: dir,
    root: dir,
    now: NOW + 60_000,
    list: async () => [{ id: 'a', name: 'a', envPath: join(dir, '.env') }],
    log: (line) => healthy.push(line),
  });
  assert.deepEqual(clean.lines, []);
  assert.deepEqual(healthy, [], 'a healthy bridge prints nothing, so the cron stays silent');
});
