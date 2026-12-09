// Decides whether this install may create another bridge, and what URL to open
// when it may not. The first bridge is not a seat. Quantity is extra bridges.

import { randomBytes } from 'node:crypto';
import { seatsOf } from './store.mjs';

const CHECKOUTS_PER_HOUR = 20;

export function newBridgeId() {
  return randomBytes(4).toString('hex');
}

export async function beginCheckout({ state, stripe, installId, quantity, publicUrl, now = Date.now(), hits = new Map() }) {
  const wanted = Number(quantity);
  if (!Number.isInteger(wanted) || wanted < 1 || wanted > 100) {
    return { ok: false, status: 400, error: 'quantity must be a whole number from 1 to 100' };
  }
  const record = state.installs[installId];
  if (record?.blocked) {
    return { ok: false, status: 403, error: 'this install cannot add a bridge right now' };
  }
  const allowed = seatsOf(record);
  if (wanted <= allowed) {
    return { ok: true, alreadyAllowed: true, allowedExtra: allowed };
  }
  if (tooManyCheckouts(hits, installId, now)) {
    return { ok: false, status: 429, error: 'too many payment attempts; wait an hour' };
  }
  const portalUrl = await portalFor(stripe, record?.customerId, publicUrl);

  const active = record?.subscriptionId && (record.status === 'active' || record.status === 'trialing' || record.status === 'past_due');
  if (active) {
    const updated = await stripe.updateQuantity(record.subscriptionId, wanted);
    record.quantity = updated.quantity;
    record.status = updated.status;
    const needsPayment = updated.amountDue > 0 && updated.hostedInvoiceUrl && updated.invoiceStatus !== 'paid';
    if (needsPayment) {
      return { ok: true, alreadyAllowed: false, url: updated.hostedInvoiceUrl, portalUrl, allowedExtra: seatsOf(record) };
    }
    return {
      ok: true,
      alreadyAllowed: seatsOf(record) >= wanted,
      url: updated.hostedInvoiceUrl || '',
      portalUrl,
      allowedExtra: seatsOf(record),
    };
  }

  const session = await stripe.createCheckout({
    installId,
    quantity: wanted,
    customerId: record?.customerId || '',
    publicUrl,
  });
  return { ok: true, alreadyAllowed: false, url: session.url, portalUrl, allowedExtra: allowed };
}

function tooManyCheckouts(hits, installId, now) {
  const recent = (hits.get(installId) || []).filter((at) => now - at < 3_600_000);
  if (recent.length >= CHECKOUTS_PER_HOUR) {
    hits.set(installId, recent);
    return true;
  }
  recent.push(now);
  hits.set(installId, recent);
  return false;
}

async function portalFor(stripe, customerId, publicUrl) {
  if (!customerId) return '';
  try {
    const session = await stripe.createPortal(customerId, publicUrl);
    return session.url || '';
  } catch {
    return '';
  }
}
