import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, mkdtemp, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { readWatermark, writeWatermark } from '../src/evidence.mjs';
import { runOneOff } from '../src/runs.mjs';

async function queueRepo() {
  return mkdtemp(join(tmpdir(), 'gatelane-media-'));
}

async function pngAt(dir, name, whenMs) {
  const path = join(dir, '.evidence', 'no-branch', name);
  await mkdir(join(dir, '.evidence', 'no-branch'), { recursive: true });
  await writeFile(path, 'png');
  const at = new Date(whenMs);
  await utimes(path, at, at);
  return path;
}

function ctxFor(dir, photos) {
  return {
    values: { QUEUE_REPO: dir, TELEGRAM_CHAT_ID: '111' },
    state: {},
    skipHub: true,
    log() {},
    runCline: async () => ({ ok: true, output: 'done', exitCode: 0 }),
    telegram: {
      async sendPhoto({ filename, caption }) {
        photos.push({ filename, caption });
        return { ok: true };
      },
    },
  };
}

test('the watermark says what has already been posted', async () => {
  const dir = await queueRepo();
  assert.equal(await readWatermark({ QUEUE_REPO: dir }), 0);
  const at = Date.now() - 5_000;
  await writeWatermark({ QUEUE_REPO: dir }, at);
  assert.equal(await readWatermark({ QUEUE_REPO: dir }), at);
});

// The bug this fixes: a turn killed by a bridge restart left its image behind,
// and the resumed turn only looked at files newer than its own start.
test('a file made before this turn started is posted if it was never posted', async () => {
  const dir = await queueRepo();
  const now = Date.now();
  await pngAt(dir, 'made-then-killed.png', now - 60_000);
  await writeWatermark({ QUEUE_REPO: dir }, now - 90_000);

  const photos = [];
  await (await runOneOff({ ctx: ctxFor(dir, photos), text: 'carry on' })).follow();
  assert.deepEqual(photos.map((p) => p.filename), ['made-then-killed.png']);
  assert.ok((await readWatermark({ QUEUE_REPO: dir })) > now - 90_000, 'the watermark moved');
});

test('the same image is not posted twice', async () => {
  const dir = await queueRepo();
  const now = Date.now();
  await pngAt(dir, 'once.png', now - 60_000);
  await writeWatermark({ QUEUE_REPO: dir }, now - 90_000);

  const photos = [];
  await (await runOneOff({ ctx: ctxFor(dir, photos), text: 'first' })).follow();
  assert.equal(photos.length, 1);
  await (await runOneOff({ ctx: ctxFor(dir, photos), text: 'second' })).follow();
  assert.equal(photos.length, 1, 'the second turn has nothing new to send');
});

test('a turn with no media leaves the watermark alone', async () => {
  const dir = await queueRepo();
  const at = Date.now() - 120_000;
  await writeWatermark({ QUEUE_REPO: dir }, at);
  const photos = [];
  await (await runOneOff({ ctx: ctxFor(dir, photos), text: 'nothing to make' })).follow();
  assert.deepEqual(photos, []);
  assert.equal(await readWatermark({ QUEUE_REPO: dir }), at);
});
