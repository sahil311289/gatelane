import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import { verifyStripeSignature } from '../src/sign.mjs';

test('a fresh signature matches and a stale one does not', () => {
  const secret = 'whsec_test';
  const body = '{"id":"evt_1"}';
  const now = 1_700_000_000_000;
  const timestamp = Math.floor(now / 1000);
  const hex = createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
  assert.equal(verifyStripeSignature(body, `t=${timestamp},v1=${hex}`, secret, now), true);
  assert.equal(verifyStripeSignature(body, `t=${timestamp - 600},v1=${hex}`, secret, now), false);
  assert.equal(verifyStripeSignature(body, `t=${timestamp},v1=${'0'.repeat(hex.length)}`, secret, now), false);
  assert.equal(verifyStripeSignature(body, '', secret, now), false);
});
