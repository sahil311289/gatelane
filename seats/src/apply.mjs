// Turns a verified Stripe event into a seat count. Granting happens only when
// the session is paid. A dispute, a full refund, or a subscription that is no
// longer active stops new bridges. Nothing here touches a bridge already running.

import { ensureInstall, findInstallBySubscription } from './store.mjs';

const REMEMBERED_EVENTS = 500;

export function invoiceSubscriptionId(invoice) {
  if (!invoice) return '';
  if (typeof invoice.subscription === 'string') return invoice.subscription;
  if (invoice.subscription?.id) return invoice.subscription.id;
  const parent = invoice.parent?.subscription_details?.subscription;
  if (typeof parent === 'string') return parent;
  return parent?.id || '';
}

export async function applyEvent(state, event, stripe) {
  if (!event?.id || !event.type) return { ok: false, error: 'event has no id' };
  if (state.events.includes(event.id)) return { ok: true, duplicate: true };
  state.events.push(event.id);
  if (state.events.length > REMEMBERED_EVENTS) {
    state.events.splice(0, state.events.length - REMEMBERED_EVENTS);
  }

  const type = event.type;
  const object = event.data?.object ?? {};

  if (type === 'checkout.session.completed' || type === 'checkout.session.async_payment_succeeded') {
    if (object.payment_status === 'unpaid') return { ok: true, ignored: true };
    return grantFromSession(state, object, stripe);
  }
  if (type === 'checkout.session.async_payment_failed') return { ok: true, ignored: true };
  if (type === 'customer.subscription.updated' || type === 'customer.subscription.deleted') {
    return applySubscription(state, object, type.endsWith('deleted'));
  }
  if (type === 'invoice.paid' || type === 'invoice.payment_failed') {
    return applyInvoice(state, object, stripe, type === 'invoice.paid');
  }
  if (type === 'charge.dispute.created' || type === 'radar.early_fraud_warning.created') {
    const installId = await installFromCharge(state, stripe, object.charge || object.id);
    if (installId) ensureInstall(state, installId).blocked = true;
    return { ok: true };
  }
  if (type === 'charge.dispute.closed') {
    const installId = await installFromCharge(state, stripe, object.charge);
    if (installId && object.status === 'won') ensureInstall(state, installId).blocked = false;
    return { ok: true };
  }
  if (type === 'charge.refunded') {
    if (Number(object.amount_refunded) < Number(object.amount)) return { ok: true, ignored: true };
    const installId = await installFromCharge(state, stripe, object.id);
    if (installId) {
      const record = ensureInstall(state, installId);
      record.refunded = true;
      record.quantity = 0;
      record.status = 'canceled';
    }
    return { ok: true };
  }
  return { ok: true, ignored: true };
}

async function grantFromSession(state, session, stripe) {
  const installId = session.client_reference_id || session.metadata?.install_id || '';
  if (!installId) return { ok: true, ignored: true };
  const subscriptionId = typeof session.subscription === 'string' ? session.subscription : session.subscription?.id;
  const subscription = subscriptionId ? await stripe.retrieveSubscription(subscriptionId) : null;
  const record = ensureInstall(state, installId);
  record.customerId = session.customer || subscription?.customer || record.customerId;
  if (subscriptionId) record.subscriptionId = subscriptionId;
  if (subscription && (subscription.status === 'active' || subscription.status === 'trialing')) {
    record.status = subscription.status;
    record.quantity = itemQuantity(subscription);
    record.refunded = false;
  }
  return { ok: true };
}

function applySubscription(state, subscription, deleted) {
  const installId = findInstallBySubscription(state, subscription.id) || subscription.metadata?.install_id || '';
  if (!installId) return { ok: true, ignored: true };
  const record = ensureInstall(state, installId);
  record.subscriptionId = subscription.id || record.subscriptionId;
  record.customerId = subscription.customer || record.customerId;
  if (deleted) {
    record.status = 'canceled';
    record.quantity = 0;
    return { ok: true };
  }
  record.status = subscription.status || record.status;
  record.quantity = itemQuantity(subscription);
  return { ok: true };
}

async function applyInvoice(state, invoice, stripe, paid) {
  const subscriptionId = invoiceSubscriptionId(invoice);
  if (!subscriptionId) return { ok: true, ignored: true };
  const subscription = await stripe.retrieveSubscription(subscriptionId);
  const installId = findInstallBySubscription(state, subscriptionId) || subscription.metadata?.install_id || '';
  if (!installId) return { ok: true, ignored: true };
  const record = ensureInstall(state, installId);
  record.subscriptionId = subscriptionId;
  record.customerId = subscription.customer || record.customerId;
  record.status = subscription.status || record.status;
  record.quantity = itemQuantity(subscription);
  if (paid && (record.status === 'active' || record.status === 'trialing')) record.refunded = false;
  return { ok: true };
}

async function installFromCharge(state, stripe, chargeId) {
  if (!chargeId || typeof chargeId !== 'string') return '';
  const charge = await stripe.retrieveCharge(chargeId);
  const invoiceId = typeof charge?.invoice === 'string' ? charge.invoice : charge?.invoice?.id;
  if (!invoiceId) return '';
  const invoice = await stripe.retrieveInvoice(invoiceId);
  return findInstallBySubscription(state, invoiceSubscriptionId(invoice));
}

function itemQuantity(subscription) {
  const quantity = Number(subscription?.items?.data?.[0]?.quantity ?? 0);
  return Number.isInteger(quantity) && quantity > 0 ? quantity : 0;
}
