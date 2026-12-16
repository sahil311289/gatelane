import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { buildProofMarkdown, proofPathFor, readLatestProof, writeProof } from '../src/proof.mjs';

test('a proof card carries the gate, files, evidence and task brief', () => {
  const markdown = buildProofMarkdown({
    task: '**Add CSV export**\n\nStream rows to CSV.\n\nGate: npm test',
    branch: 'agent/add-csv-export',
    commit: 'abc1234',
    gateCommand: 'npm test',
    gatePassed: true,
    gateOutput: '42 tests passed',
    files: ['src/export.js', 'test/export.test.js'],
    evidence: ['shot.png'],
    model: 'deepseek/deepseek-v4.1-flash-1214',
    durationSeconds: 125,
    when: '2026-12-16T10:00:00.000Z',
  });
  assert.match(markdown, /## Gatelane proof/);
  assert.match(markdown, /\*\*Task:\*\* Add CSV export/);
  assert.doesNotMatch(markdown, /\*\*Task:\*\* \*\*Add CSV export\*\*/);
  assert.match(markdown, /agent\/add-csv-export/);
  assert.match(markdown, /abc1234/);
  assert.match(markdown, /✅ passed/);
  assert.match(markdown, /npm test/);
  assert.match(markdown, /src\/export\.js/);
  assert.match(markdown, /shot\.png/);
  assert.match(markdown, /2m 5s/);
  assert.match(markdown, /Task brief/);
  assert.match(markdown, /42 tests passed/);
});

test('a failed proof shows failure and safely fences backticks in output', () => {
  const markdown = buildProofMarkdown({
    task: 'Fix login',
    branch: 'agent/fix-login',
    gateCommand: 'npm test',
    gatePassed: false,
    gateOutput: '```\nboom\n```',
  });
  assert.match(markdown, /❌ failed/);
  assert.match(markdown, /````text/);
  assert.match(markdown, /boom/);
});

test('the proof path is branch-safe and the newest proof can be read back', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-proof-'));
  const values = { QUEUE_REPO: dir };
  assert.match(proofPathFor(values, 'agent/add/export'), /agent--add--export\.md$/);
  const first = await writeProof(values, 'agent/first', '# First proof\n');
  const second = await writeProof(values, 'agent/second', '# Second proof\n');
  assert.ok(first.ok && second.ok);
  const old = new Date(Date.now() - 60_000);
  await utimes(first.path, old, old);
  const latest = await readLatestProof(values);
  assert.equal(latest.ok, true);
  assert.equal(latest.name, 'agent--second.md');
  assert.match(latest.text, /Second proof/);
});

test('reading a proof before any task gives a clear message', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-proof-empty-'));
  const latest = await readLatestProof({ QUEUE_REPO: dir });
  assert.equal(latest.ok, false);
  assert.match(latest.error, /No proof yet/);
});
