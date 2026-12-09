// Calls the Stripe API with a restricted key. The key is passed per request.
// Checkout never sends payment_method_types, so the Dashboard chooses methods.

import { randomBytes } from 'node:crypto';
import { encodeForm } from './form.mjs';

export const STRIPE_VERSION = '2026-11-18.endive';

export function integrationIdentifier() {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz';
  const bytes = randomBytes(8);
  let suffix = '';
  for (const byte of bytes) suffix += alphabet[byte % alphabet.length];
  return `gatelane-extra-bridge-${suffix}`;
}

export function createStripe({
  secretKey,
  priceId,
  fetchImpl = fetch,
  version = STRIPE_VERSION,
  newIntegrationId = integrationIdentifier,
} = {}) {
  async function request(method, path, body, { idempotencyKey } = {}) {
    const headers = {
      Authorization: `Bearer ${secretKey}`,
      'Stripe-Version': version,
    };
    let payload;
    if (body) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      payload = encodeForm(body);
    }
    if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
    const response = await fetchImpl(`https://api.stripe.com/v1${path}`, { method, headers, body: payload });
    const text = await response.text();
    let json = {};
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        json = {};
      }
    }
    if (!response.ok) {
      const error = new Error(json?.error?.message || `Stripe returned ${response.status}`);
      error.status = response.status;
      throw error;
    }
    return json;
  }

  return {
    request,
    retrieveSubscription(id) {
      return request('GET', `/subscriptions/${encodeURIComponent(id)}`);
    },
    retrieveInvoice(id) {
      return request('GET', `/invoices/${encodeURIComponent(id)}`);
    },
    retrieveCharge(id) {
      return request('GET', `/charges/${encodeURIComponent(id)}`);
    },
    createCheckout({ installId, quantity, customerId, publicUrl }) {
      const body = {
        mode: 'subscription',
        client_reference_id: installId,
        success_url: `${publicUrl}/paid?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${publicUrl}/cancelled`,
        line_items: [{ price: priceId, quantity: String(quantity) }],
        metadata: { install_id: installId },
        subscription_data: { metadata: { install_id: installId } },
        integration_identifier: newIntegrationId(),
      };
      if (customerId) body.customer = customerId;
      const hour = Math.floor(Date.now() / 3_600_000);
      return request('POST', '/checkout/sessions', body, {
        idempotencyKey: `extra-bridge-${installId}-${quantity}-${hour}`,
      });
    },
    async updateQuantity(subscriptionId, quantity) {
      const current = await this.retrieveSubscription(subscriptionId);
      const itemId = current.items?.data?.[0]?.id;
      if (!itemId) throw new Error('subscription has no price item');
      const updated = await request('POST', `/subscriptions/${encodeURIComponent(subscriptionId)}`, {
        items: [{ id: itemId, quantity: String(quantity) }],
        payment_behavior: 'pending_if_incomplete',
        proration_behavior: 'always_invoice',
      });
      const invoiceId = typeof updated.latest_invoice === 'string'
        ? updated.latest_invoice
        : updated.latest_invoice?.id;
      const invoice = invoiceId ? await this.retrieveInvoice(invoiceId) : null;
      return {
        status: updated.status,
        quantity: Number(updated.items?.data?.[0]?.quantity ?? quantity),
        hostedInvoiceUrl: invoice?.hosted_invoice_url || '',
        invoiceStatus: invoice?.status || '',
        amountDue: Number(invoice?.amount_due ?? 0),
      };
    },
    createPortal(customerId, returnUrl) {
      return request('POST', '/billing_portal/sessions', {
        customer: customerId,
        return_url: returnUrl,
      });
    },
  };
}
