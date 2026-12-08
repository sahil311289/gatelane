import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { listRunLogs, readRunLog, runLogDir, runLogName, tailLines, writeRunLog } from '../src/runlog.mjs';

test('logs live under the queue repo, not the work repo', () => {
  assert.equal(runLogDir({ QUEUE_REPO: '/q', AGENT_REPO: '/w' }), '/q/.gatelane/logs');
  assert.equal(runLogDir({ QUEUE_REPO: '', AGENT_REPO: '/w' }), '/w/.gatelane/logs');
  assert.equal(runLogDir({}), '');
});

test('the file name carries the time and a slug of the task', () => {
  const name = runLogName({ at: new Date('2026-12-07T06:01:02Z'), task: '**Add CSV export.** do it' });
  assert.match(name, /^2026-12-07_06-01-02-000-add-csv-export-do-it\.log$/);
  assert.equal(runLogName({ at: new Date('2026-12-07T06:01:02Z'), task: '' }), '2026-12-07_06-01-02-000-task.log');
});

test('a run log is written, listed newest first and read back', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-log-'));
  const values = { QUEUE_REPO: dir };

  const first = await writeRunLog(values, {
    task: 'first task',
    agent: 'agent output here',
    gate: 'passed',
    at: new Date('2026-12-07T01:00:00Z'),
  });
  assert.equal(first.ok, true);
  const second = await writeRunLog(values, {
    task: 'second task',
    agent: 'other output',
    at: new Date('2026-12-07T02:00:00Z'),
  });
  assert.equal(second.ok, true);

  const logs = await listRunLogs(values);
  assert.equal(logs.length, 2);
  assert.match(logs[0].name, /second-task/);

  const read = await readRunLog(second.path);
  assert.match(read.text, /## agent output\nother output/);
  assert.match(read.text, /## gate\n\(none\)/);
  assert.match(first.path, /first-task/);
});

test('a missing folder is an empty list, and a bad path is an error not a throw', async () => {
  assert.deepEqual(await listRunLogs({ QUEUE_REPO: '/nope/nowhere' }), []);
  const bad = await readRunLog('/nope/nowhere/x.log');
  assert.equal(bad.ok, false);
  assert.match(bad.error, /cannot read/);
});

test('the tail keeps the end and says how much it cut', () => {
  const text = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join('\n');
  const tail = tailLines(text, 3);
  assert.match(tail, /7 earlier lines/);
  assert.match(tail, /line 10/);
  assert.equal(tailLines('one', 3), 'one');
});



test('two logs written in the same millisecond still order by name', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-log-'));
  const values = { QUEUE_REPO: dir };
  // write both, then force identical mtimes as a coarse filesystem would
  const older = await writeRunLog(values, { task: 'older run', at: new Date('2026-12-07T01:00:00Z') });
  const newer = await writeRunLog(values, { task: 'newer run', at: new Date('2026-12-07T02:00:00Z') });
  const { utimes, stat } = await import('node:fs/promises');
  const when = (await stat(newer.path)).atime;
  await utimes(older.path, when, when);
  await utimes(newer.path, when, when);

  const logs = await listRunLogs(values);
  assert.match(logs[0].name, /newer-run/, 'the newer name wins the tie');
  assert.equal(logs.length, 2);
});
