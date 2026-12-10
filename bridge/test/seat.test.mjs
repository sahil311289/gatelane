import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertExtraSeat, claimFreeMark, holdPaidSeat } from '../src/license.mjs';

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  };
}

function memorySeats(extra) {
  const paid = [];
  let free = '';
  return async (url, options = {}) => {
    const body = options.body ? JSON.parse(options.body) : {};
    const answer = (fields) => jsonResponse({
      ok: true,
      allowedExtra: extra,
      maxBridges: 1 + extra,
      usedExtra: paid.length,
      blocked: false,
      ...fields,
    });
    if (String(url).includes('/v1/free')) {
      if (!free && body.claim !== false) free = body.tokenMark;
      return answer({ free: Boolean(free) && free === body.tokenMark, usedExtra: paid.length });
    }
    if (String(url).includes('/v1/seat')) {
      if (free && body.tokenMark === free) return answer({ free: true, held: false });
      let index = paid.indexOf(body.tokenMark);
      if (index < 0) {
        if (paid.length >= extra) return answer({ free: false, held: false });
        paid.push(body.tokenMark);
        index = paid.length - 1;
      }
      return answer({ free: false, held: index < extra, usedExtra: paid.length });
    }
    return answer({});
  };
}

test('the first token is free only when the license service says so', async () => {
  const seatDir = await mkdtemp(join(tmpdir(), 'gatelane-seat-'));
  const seen = [];
  const fetchImpl = async (url) => {
    seen.push(String(url));
    if (String(url).includes('/v1/free')) {
      return jsonResponse({ ok: true, free: true, allowedExtra: 0, maxBridges: 1, blocked: false });
    }
    return jsonResponse({ ok: false, error: 'not the free check' }, 500);
  };
  const result = await assertExtraSeat({ token: '1:free', seatDir, licenseUrl: 'https://license.test', fetchImpl });
  const again = await assertExtraSeat({ token: '1:free', seatDir, licenseUrl: 'https://license.test', fetchImpl });
  assert.equal(result.ok, true);
  assert.equal(result.free, true);
  assert.equal(again.free, true);
  assert.ok(seen.every((url) => url.includes('/v1/free')));
  assert.equal(seen.length, 2);
});

test('deleting the local free file does not free a second token', async () => {
  const seatDir = await mkdtemp(join(tmpdir(), 'gatelane-seat-'));
  let stored = '';
  const fetchImpl = async (url, options = {}) => {
    if (String(url).includes('/v1/free')) {
      const body = JSON.parse(options.body);
      if (!stored) stored = body.tokenMark;
      return jsonResponse({
        ok: true,
        free: stored === body.tokenMark,
        allowedExtra: 0,
        maxBridges: 1,
        blocked: false,
      });
    }
    return jsonResponse({ ok: true, allowedExtra: 0, maxBridges: 1, blocked: false });
  };
  const first = await assertExtraSeat({ token: '1:free', seatDir, licenseUrl: 'https://license.test', fetchImpl });
  const { unlink } = await import('node:fs/promises');
  await unlink(join(seatDir, 'free-bridge'));
  const stolen = await assertExtraSeat({ token: '2:other', seatDir, licenseUrl: 'https://license.test', fetchImpl });
  const back = await assertExtraSeat({ token: '1:free', seatDir, licenseUrl: 'https://license.test', fetchImpl });
  assert.equal(first.free, true);
  assert.equal(stolen.ok, false);
  assert.match(stolen.error, /needs a seat/);
  assert.equal(back.free, true);
});

test('a second token does not start without a paid seat', async () => {
  const seatDir = await mkdtemp(join(tmpdir(), 'gatelane-seat-'));
  await claimFreeMark(seatDir, '1:free');
  const result = await assertExtraSeat({
    token: '2:paid',
    seatDir,
    licenseUrl: 'https://license.test',
    fetchImpl: memorySeats(0),
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /needs a seat/);
  assert.match(result.error, /did not start/);
});

test('one paid seat covers one extra token and no second', async () => {
  const seatDir = await mkdtemp(join(tmpdir(), 'gatelane-seat-'));
  await claimFreeMark(seatDir, '1:free');
  const fetchImpl = memorySeats(1);
  const first = await holdPaidSeat({ token: '2:one', seatDir, licenseUrl: 'https://license.test', fetchImpl });
  const second = await holdPaidSeat({ token: '3:two', seatDir, licenseUrl: 'https://license.test', fetchImpl });
  assert.equal(first.ok, true);
  assert.equal(first.needed, 1);
  assert.equal(second.ok, false);
  assert.match(second.error, /2 extra/);
});

test('the same paid token keeps its seat', async () => {
  const seatDir = await mkdtemp(join(tmpdir(), 'gatelane-seat-'));
  await claimFreeMark(seatDir, '1:free');
  const fetchImpl = memorySeats(1);
  const first = await assertExtraSeat({ token: '2:one', seatDir, licenseUrl: 'https://license.test', fetchImpl });
  const again = await assertExtraSeat({ token: '2:one', seatDir, licenseUrl: 'https://license.test', fetchImpl });
  assert.equal(first.ok, true);
  assert.equal(again.ok, true);
  assert.equal(again.needed, 1);
});

test('an extra bridge does not take an empty free slot', async () => {
  const seatDir = await mkdtemp(join(tmpdir(), 'gatelane-seat-'));
  const fetchImpl = memorySeats(0);
  const extra = await assertExtraSeat({
    token: '2:extra',
    seatDir,
    claim: false,
    licenseUrl: 'https://license.test',
    fetchImpl,
  });
  const free = await assertExtraSeat({
    token: '1:free',
    seatDir,
    claim: true,
    licenseUrl: 'https://license.test',
    fetchImpl,
  });
  assert.equal(extra.ok, false);
  assert.equal(free.free, true);
});

test('a second machine cannot mint a seat the server already gave out', async () => {
  const home = await mkdtemp(join(tmpdir(), 'gatelane-seat-'));
  const other = await mkdtemp(join(tmpdir(), 'gatelane-seat-'));
  const fetchImpl = memorySeats(1);
  const first = await holdPaidSeat({ token: '2:one', seatDir: home, licenseUrl: 'https://license.test', fetchImpl });
  const stolen = await holdPaidSeat({ token: '3:two', seatDir: other, licenseUrl: 'https://license.test', fetchImpl });
  const again = await holdPaidSeat({ token: '2:one', seatDir: other, licenseUrl: 'https://license.test', fetchImpl });
  assert.equal(first.ok, true);
  assert.equal(stolen.ok, false);
  assert.equal(again.ok, true);
});
