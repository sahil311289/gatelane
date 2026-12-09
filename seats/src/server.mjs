// The license service. It listens on localhost. Caddy on the VPS is the public
// HTTPS door. The wizard asks this process before it writes a second bridge.

import { createServer } from 'node:http';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyEvent } from './apply.mjs';
import { beginCheckout } from './checkout.mjs';
import { verifyStripeSignature } from './sign.mjs';
import { createStripe } from './stripe.mjs';
import { loadState, saveState, seatsOf } from './store.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const INSTALL_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function readConfig(env = process.env) {
  return {
    secretKey: env.STRIPE_SECRET_KEY || '',
    webhookSecret: env.STRIPE_WEBHOOK_SECRET || '',
    priceId: env.STRIPE_PRICE_EXTRA_BRIDGE || '',
    publicUrl: String(env.LICENSE_PUBLIC_URL || '').replace(/\/$/, ''),
    storePath: env.LICENSE_STORE || resolve(ROOT, 'seats', 'data', 'installs.json'),
    host: env.LICENSE_HOST || '127.0.0.1',
    port: Number(env.PORT || env.LICENSE_PORT || 8787),
  };
}

export function createHandler({ config, stripe, load = loadState, save = saveState, hits = new Map() }) {
  return async function handle(req, res) {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/health') return send(res, 200, { ok: true });
      if (req.method === 'GET' && url.pathname === '/paid') return html(res, 200, paidPage());
      if (req.method === 'GET' && url.pathname === '/cancelled') return html(res, 200, cancelledPage());
      if (req.method === 'GET' && url.pathname === '/v1/allowance') return allowance(res, url, config, load);
      if (req.method === 'POST' && url.pathname === '/v1/checkout') return checkout(req, res, config, stripe, load, save, hits);
      if (req.method === 'POST' && url.pathname === '/v1/portal') return portal(req, res, config, stripe, load);
      if (req.method === 'POST' && url.pathname === '/webhook') return webhook(req, res, config, stripe, load, save);
      return send(res, 404, { ok: false, error: 'not found' });
    } catch (error) {
      return send(res, 500, { ok: false, error: error?.message || 'license service failed' });
    }
  };
}

async function allowance(res, url, config, load) {
  const installId = url.searchParams.get('install_id') || '';
  if (!INSTALL_ID.test(installId)) return send(res, 400, { ok: false, error: 'install_id is not valid' });
  const state = await load(config.storePath);
  const record = state.installs[installId];
  return send(res, 200, { ok: true, allowedExtra: seatsOf(record), blocked: Boolean(record?.blocked) });
}

async function checkout(req, res, config, stripe, load, save, hits) {
  if (!stripeReady(config)) return send(res, 503, { ok: false, error: 'Stripe is not configured on the license service' });
  const body = await readJson(req);
  const installId = String(body.installId || '');
  if (!INSTALL_ID.test(installId)) return send(res, 400, { ok: false, error: 'installId is not valid' });
  const state = await load(config.storePath);
  let result;
  try {
    result = await beginCheckout({
      state,
      stripe,
      installId,
      quantity: body.quantity,
      publicUrl: config.publicUrl,
      hits,
    });
  } catch (error) {
    return send(res, 502, { ok: false, error: error?.message || 'Stripe rejected the payment' });
  }
  if (!result.ok) return send(res, result.status || 400, result);
  await save(config.storePath, state);
  return send(res, 200, result);
}

async function portal(req, res, config, stripe, load) {
  if (!stripeReady(config)) return send(res, 503, { ok: false, error: 'Stripe is not configured on the license service' });
  const body = await readJson(req);
  const installId = String(body.installId || '');
  if (!INSTALL_ID.test(installId)) return send(res, 400, { ok: false, error: 'installId is not valid' });
  const state = await load(config.storePath);
  const customerId = state.installs[installId]?.customerId;
  if (!customerId) return send(res, 404, { ok: false, error: 'this install has no subscription yet' });
  try {
    const session = await stripe.createPortal(customerId, config.publicUrl);
    return send(res, 200, { ok: true, url: session.url });
  } catch (error) {
    return send(res, 502, { ok: false, error: error?.message || 'Stripe rejected the portal' });
  }
}

async function webhook(req, res, config, stripe, load, save) {
  if (!config.webhookSecret) return send(res, 503, { ok: false, error: 'webhook secret is not set' });
  const raw = await readRaw(req);
  const header = req.headers['stripe-signature'];
  if (!verifyStripeSignature(raw, header, config.webhookSecret)) {
    return send(res, 400, { ok: false, error: 'signature rejected' });
  }
  let event;
  try {
    event = JSON.parse(raw);
  } catch {
    return send(res, 400, { ok: false, error: 'body is not json' });
  }
  const state = await load(config.storePath);
  const applied = await applyEvent(state, event, stripe);
  if (!applied.ok) return send(res, 400, applied);
  await save(config.storePath, state);
  return send(res, 200, { ok: true, duplicate: Boolean(applied.duplicate) });
}

function stripeReady(config) {
  return Boolean(config.secretKey && config.priceId && config.publicUrl);
}

function send(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(payload) });
  res.end(payload);
}

function html(res, status, body) {
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8' });
  res.end(body);
}

function paidPage() {
  return '<!doctype html><title>Gatelane</title><p>Payment received. Go back to the terminal. The wizard continues when Stripe confirms it.</p>';
}

function cancelledPage() {
  return '<!doctype html><title>Gatelane</title><p>No payment was made. The terminal is waiting, and nothing new was created.</p>';
}

function readRaw(req) {
  return new Promise((resolvePromise, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 1_000_000) {
        reject(new Error('body is too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolvePromise(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function readJson(req) {
  const raw = await readRaw(req);
  if (!raw) return {};
  return JSON.parse(raw);
}

export function listen(config, { stripe, load, save } = {}) {
  const client = stripe || (config.secretKey ? createStripe({ secretKey: config.secretKey, priceId: config.priceId }) : null);
  const server = createServer(createHandler({ config, stripe: client, load, save }));
  return new Promise((resolvePromise, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.host, () => resolvePromise(server));
  });
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const config = readConfig();
  if (!config.publicUrl) {
    console.error('LICENSE_PUBLIC_URL is not set');
    process.exit(1);
  }
  const server = await listen(config);
  const address = server.address();
  console.log(`license service on http://${config.host}:${address.port}`);
}
