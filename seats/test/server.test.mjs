import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createHmac } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createHandler } from '../src/server.mjs';
import { createServer } from 'node:http';

const INSTALL = '11111111-1111-4111-8111-111111111111';

async function serve(handler) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  return {
    port,
    close: () => new Promise((resolve) => server.close(resolve)),
    call(method, path, { body, headers = {} } = {}) {
      return new Promise((resolve, reject) => {
        const req = httpRequest({ host: '127.0.0.1', port, path, method, headers }, (res) => {
          const chunks = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            resolve({ status: res.statusCode, json: text ? JSON.parse(text) : {} });
          });
        });
        req.on('error', reject);
        if (body) req.write(body);
        req.end();
      });
    },
  };
}

test('allowance is zero until a paid webhook, then checkout is skipped', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-seats-'));
  const storePath = join(dir, 'installs.json');
  let checkouts = 0;
  const stripe = {
    retrieveSubscription: async () => ({
      id: 'sub_1',
      customer: 'cus_1',
      status: 'active',
      metadata: { install_id: INSTALL },
      items: { data: [{ id: 'si_1', quantity: 1 }] },
    }),
    createCheckout: async () => {
      checkouts += 1;
      return { url: 'https://checkout.stripe.com/c/pay/cs_test' };
    },
    createPortal: async () => ({ url: '' }),
  };
  const config = {
    secretKey: 'rk_test',
    webhookSecret: 'whsec_test',
    priceId: 'price_extra',
    publicUrl: 'https://gatelane.net',
    storePath,
  };
  const app = await serve(createHandler({ config, stripe }));
  try {
    const before = await app.call('GET', `/v1/allowance?install_id=${INSTALL}`);
    assert.equal(before.json.allowedExtra, 0);
    const session = {
      id: 'evt_paid',
      type: 'checkout.session.completed',
      data: {
        object: {
          payment_status: 'paid',
          client_reference_id: INSTALL,
          customer: 'cus_1',
          subscription: 'sub_1',
        },
      },
    };
    const raw = JSON.stringify(session);
    const timestamp = Math.floor(Date.now() / 1000);
    const hex = createHmac('sha256', config.webhookSecret).update(`${timestamp}.${raw}`).digest('hex');
    const hooked = await app.call('POST', '/webhook', {
      body: raw,
      headers: { 'content-type': 'application/json', 'stripe-signature': `t=${timestamp},v1=${hex}` },
    });
    assert.equal(hooked.status, 200);
    const after = await app.call('GET', `/v1/allowance?install_id=${INSTALL}`);
    assert.equal(after.json.allowedExtra, 1);
    const again = await app.call('POST', '/v1/checkout', {
      body: JSON.stringify({ installId: INSTALL, quantity: 1 }),
      headers: { 'content-type': 'application/json' },
    });
    assert.equal(again.json.alreadyAllowed, true);
    assert.equal(checkouts, 0);
    const forged = await app.call('POST', '/webhook', {
      body: raw,
      headers: { 'stripe-signature': `t=${timestamp},v1=${'ab'.repeat(32)}` },
    });
    assert.equal(forged.status, 400);
  } finally {
    await app.close();
  }
});

test('checkout opens Stripe when no seat is paid for', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-seats-'));
  const calls = [];
  const stripe = {
    createCheckout: async (input) => {
      calls.push(input);
      return { url: 'https://checkout.stripe.com/c/pay/cs_new' };
    },
    createPortal: async () => ({ url: '' }),
  };
  const config = {
    secretKey: 'rk_test',
    webhookSecret: 'whsec_test',
    priceId: 'price_extra',
    publicUrl: 'https://gatelane.net',
    storePath: join(dir, 'installs.json'),
  };
  const app = await serve(createHandler({ config, stripe }));
  try {
    const response = await app.call('POST', '/v1/checkout', {
      body: JSON.stringify({ installId: INSTALL, quantity: 1 }),
      headers: { 'content-type': 'application/json' },
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.url, 'https://checkout.stripe.com/c/pay/cs_new');
    assert.equal(calls[0].quantity, 1);
    assert.equal(calls[0].installId, INSTALL);
    assert.equal(calls[0].publicUrl, 'https://gatelane.net');
  } finally {
    await app.close();
  }
});
