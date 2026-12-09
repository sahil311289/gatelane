import assert from 'node:assert/strict';
import { test } from 'node:test';
import { encodeForm } from '../src/form.mjs';
import { createStripe } from '../src/stripe.mjs';

test('checkout is a subscription and does not pin payment method types', async () => {
  let captured = '';
  const fetchImpl = async (url, options) => {
    captured = options.body;
    assert.equal(options.method, 'POST');
    assert.match(String(url), /\/checkout\/sessions$/);
    assert.equal(options.headers['Stripe-Version'], '2026-11-18.endive');
    assert.match(options.headers['Idempotency-Key'], /^extra-bridge-/);
    return { ok: true, text: async () => JSON.stringify({ id: 'cs_1', url: 'https://checkout.stripe.com/c/pay/cs_1' }) };
  };
  const stripe = createStripe({
    secretKey: 'rk_test',
    priceId: 'price_extra',
    fetchImpl,
    newIntegrationId: () => 'gatelane-extra-bridge-abcdefgh',
  });
  const session = await stripe.createCheckout({
    installId: '11111111-1111-4111-8111-111111111111',
    quantity: 1,
    publicUrl: 'https://gatelane.net',
  });
  assert.equal(session.url, 'https://checkout.stripe.com/c/pay/cs_1');
  assert.match(captured, /mode=subscription/);
  assert.match(captured, /line_items%5B0%5D%5Bprice%5D=price_extra/);
  assert.match(captured, /line_items%5B0%5D%5Bquantity%5D=1/);
  assert.match(captured, /client_reference_id=/);
  assert.match(captured, /integration_identifier=gatelane-extra-bridge-abcdefgh/);
  assert.match(captured, /success_url=https%3A%2F%2Fgatelane\.net%2Fpaid%3Fsession_id%3D\{CHECKOUT_SESSION_ID\}/);
  assert.doesNotMatch(captured, /payment_method_types/);
  assert.equal(encodeForm({ nested: { keep: '{TOKEN}' } }).includes('{TOKEN}'), true);
});
