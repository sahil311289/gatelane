import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, readFile, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import {
  branchDirName,
  collectEvidence,
  ensureEvidenceDir,
  evidenceDirFor,
  evidenceDirForBranch,
  postEvidence,
  prepareEvidenceForBranch,
  queueRepoFor,
} from '../src/evidence.mjs';

async function dirWith(files) {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-evidence-'));
  for (const [name, body] of Object.entries(files)) {
    const path = join(dir, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, body);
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
  // Explicit times: a filesystem that stamps three writes in the same tick would
  // otherwise make "newest" depend on directory order.
  const base = Date.now() - 60_000;
  await utimes(join(dir, '1.png'), new Date(base), new Date(base));
  await utimes(join(dir, '2.png'), new Date(base + 10_000), new Date(base + 10_000));
  await utimes(join(dir, '3.png'), new Date(base + 20_000), new Date(base + 20_000));
  const images = await collectEvidence(dir, { limit: 2 });
  assert.equal(images.length, 2);
  assert.deepEqual(images.map((i) => i.name), ['2.png', '3.png']);
});

test('the evidence folder is always inside the queue repo', () => {
  assert.equal(queueRepoFor({ QUEUE_REPO: '/queue', AGENT_REPO: '/code' }), '/queue');
  assert.equal(queueRepoFor({ AGENT_REPO: '/code' }), '/code');

  assert.equal(evidenceDirFor({ QUEUE_REPO: '/queue', EVIDENCE_DIR: '.evidence' }), '/queue/.evidence');
  assert.equal(evidenceDirFor({ QUEUE_REPO: '/queue', EVIDENCE_DIR: '' }), '/queue/.evidence');
  // a path outside the queue repo is not used: the folder has to be gitignorable there
  assert.equal(evidenceDirFor({ QUEUE_REPO: '/queue', EVIDENCE_DIR: '/tmp/pics' }), '/queue/.evidence');
  assert.equal(evidenceDirFor({ QUEUE_REPO: '/queue', EVIDENCE_DIR: 'shots' }), '/queue/shots');
});

test('media is stored under the git branch name', () => {
  assert.equal(branchDirName('agent/add-login'), 'agent/add-login');
  assert.equal(branchDirName('agent/../escape'), 'agent/escape');
  assert.equal(branchDirName(''), '');
  assert.equal(evidenceDirForBranch({ QUEUE_REPO: '/queue' }, 'agent/add-login'), '/queue/.evidence/agent/add-login');
  assert.equal(evidenceDirForBranch({ QUEUE_REPO: '/queue' }, ''), '/queue/.evidence');
});

test('setup creates the folder in the queue repo and gitignores it once', async () => {
  const root = await mkdtemp(join(tmpdir(), 'gatelane-queue-'));
  const first = await ensureEvidenceDir({ QUEUE_REPO: root });
  assert.equal(first.dir, join(root, '.evidence'));
  assert.equal(first.added, true);
  assert.equal((await readFile(join(root, '.gitignore'), 'utf8')).trim(), '.evidence/');

  const again = await ensureEvidenceDir({ QUEUE_REPO: root });
  assert.equal(again.added, false);
  assert.equal((await readFile(join(root, '.gitignore'), 'utf8')).trim(), '.evidence/');
});

test('a branch folder is created for the run', async () => {
  const root = await mkdtemp(join(tmpdir(), 'gatelane-queue-'));
  const prepared = await prepareEvidenceForBranch({ QUEUE_REPO: root }, 'agent/add-login');
  assert.equal(prepared.dir, join(root, '.evidence', 'agent', 'add-login'));
  await writeFile(join(prepared.dir, 'shot.png'), 'x');
  assert.equal((await collectEvidence(prepared.dir)).length, 1);
});

test('images in branch subfolders are collected, and know their branch', async () => {
  const dir = await dirWith({
    'agent/add-login/one.png': 'x',
    'agent/fix-copy/two.jpg': 'y',
    'loose.png': 'z',
  });
  const images = await collectEvidence(dir);
  assert.deepEqual(images.map((i) => i.rel).sort(), [
    'agent/add-login/one.png',
    'agent/fix-copy/two.jpg',
    'loose.png',
  ]);
  const one = images.find((i) => i.name === 'one.png');
  assert.equal(one.branch, 'agent/add-login');
  assert.equal(images.find((i) => i.name === 'loose.png').branch, '');
});

test('each image is posted with its branch path as the caption', async () => {
  const dir = await dirWith({ 'shot.png': 'png-bytes', 'agent/x/nested.png': 'nested' });
  const posted = [];
  const telegram = {
    async sendPhoto({ filename, content, caption }) {
      posted.push({ filename, bytes: content.length, caption });
      return { ok: true };
    },
  };
  const count = await postEvidence({ dir, telegram, caption: 'the docs tab' });
  assert.equal(count, 2);
  // The files are posted oldest first, so read them by name: the write order is
  // not something a filesystem has to preserve to the millisecond.
  const byName = new Map(posted.map((image) => [image.filename, image]));
  assert.equal(byName.get('shot.png').bytes, 9);
  assert.match(byName.get('shot.png').caption, /the docs tab · shot\.png/);
  assert.match(byName.get('nested.png').caption, /the docs tab · agent\/x\/nested\.png/);
});

test('a chat without photo support is skipped quietly', async () => {
  const dir = await dirWith({ 'shot.png': 'x' });
  assert.equal(await postEvidence({ dir, telegram: {} }), 0);
  assert.equal(await postEvidence({ dir, telegram: { sendPhoto: async () => ({ ok: false }) } }), 0);
});

test('videos are posted and multiple photos go out as one album', async () => {
  const dir = await dirWith({ 'a.png': 'x', 'b.png': 'y', 'clip.mp4': 'video' });
  const albums = [];
  const videos = [];
  const telegram = {
    async sendAlbum({ photos }) {
      albums.push(photos.map((photo) => photo.filename));
      return { ok: true };
    },
    async sendVideo({ filename }) {
      videos.push(filename);
      return { ok: true };
    },
  };
  const count = await postEvidence({ dir, telegram, caption: 'demo' });
  assert.equal(count, 3);
  assert.deepEqual(albums, [['a.png', 'b.png']]);
  assert.deepEqual(videos, ['clip.mp4']);
  const collected = await collectEvidence(dir);
  assert.equal(collected.find((item) => item.name === 'clip.mp4').kind, 'video');
  assert.equal(collected.find((item) => item.name === 'a.png').kind, 'photo');
});
