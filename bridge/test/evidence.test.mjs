import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { collectEvidence, evidenceDirFor, postEvidence } from '../src/evidence.mjs';

async function dirWith(files) {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-evidence-'));
  for (const [name, body] of Object.entries(files)) {
    await writeFile(join(dir, name), body);
  }
  return dir;
}

test('only images are collected, and a bad folder is not an error', async () => {
  const dir = await dirWith({ 'a.png': 'x', 'b.jpg': 'x', 'c.txt': 'x', 'd.webp': 'x' });
  const images = await collectEvidence(dir);
  assert.deepEqual(images.map((i) => i.name).sort(), ['a.png', 'b.jpg', 'd.webp']);

  assert.deepEqual(await collectEvidence('/nope/nowhere'), []);
  assert.deepEqual(await collectEvidence(''), []);
});

test('only images from this run are collected', async () => {
  const dir = await dirWith({ 'old.png': 'x', 'new.png': 'y' });
  const future = Date.now() + 60_000;
  assert.deepEqual(await collectEvidence(dir, { sinceMs: future }), []);
  const images = await collectEvidence(dir, { sinceMs: Date.now() - 60_000 });
  assert.equal(images.length, 2);
});

test('the limit keeps the newest', async () => {
  const dir = await dirWith({ '1.png': 'a', '2.png': 'b', '3.png': 'c' });
  const images = await collectEvidence(dir, { limit: 2 });
  assert.equal(images.length, 2);
  assert.deepEqual(images.map((i) => i.name), ['2.png', '3.png']);
});

test('the evidence folder is resolved inside the work repo', () => {
  assert.equal(evidenceDirFor({ AGENT_REPO: '/repo', EVIDENCE_DIR: './evidence' }), '/repo/evidence');
  assert.equal(evidenceDirFor({ AGENT_REPO: '/repo', EVIDENCE_DIR: '/tmp/pics' }), '/tmp/pics');
  assert.equal(evidenceDirFor({ AGENT_REPO: '/repo', EVIDENCE_DIR: '' }), '');
});

test('each image is posted with its name as the caption', async () => {
  const dir = await dirWith({ 'shot.png': 'png-bytes' });
  const posted = [];
  const telegram = {
    async sendPhoto({ filename, content, caption }) {
      posted.push({ filename, bytes: content.length, caption });
      return { ok: true };
    },
  };
  const count = await postEvidence({ dir, telegram, caption: 'the docs tab' });
  assert.equal(count, 1);
  assert.equal(posted[0].filename, 'shot.png');
  assert.equal(posted[0].bytes, 9);
  assert.match(posted[0].caption, /the docs tab · shot\.png/);
});

test('a chat without photo support is skipped quietly', async () => {
  const dir = await dirWith({ 'shot.png': 'x' });
  assert.equal(await postEvidence({ dir, telegram: {} }), 0);
  assert.equal(await postEvidence({ dir, telegram: { sendPhoto: async () => ({ ok: false }) } }), 0);
});
