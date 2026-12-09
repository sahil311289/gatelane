// Stripe signs the raw body. The header is `t=<unix>,v1=<hex>`, and the signed
// payload is `${t}.${rawBody}`. A timestamp older than five minutes is rejected
// so a captured webhook cannot be replayed later.

import { createHmac, timingSafeEqual } from 'node:crypto';

export function verifyStripeSignature(rawBody, header, secret, now = Date.now(), toleranceSeconds = 300) {
  if (rawBody === undefined || rawBody === null) return false;
  if (!header || !secret) return false;
  const items = String(header).split(',').map((part) => part.trim());
  const stamped = items.find((part) => part.startsWith('t='));
  const signatures = items.filter((part) => part.startsWith('v1=')).map((part) => part.slice(3));
  if (!stamped || signatures.length === 0) return false;
  const timestamp = Number(stamped.slice(2));
  if (!Number.isFinite(timestamp)) return false;
  if (Math.abs(now / 1000 - timestamp) > toleranceSeconds) return false;
  const expected = createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
  const expectedBuf = Buffer.from(expected);
  return signatures.some((signature) => {
    const given = Buffer.from(signature);
    return given.length === expectedBuf.length && timingSafeEqual(given, expectedBuf);
  });
}
