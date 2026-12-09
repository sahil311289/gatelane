// The wizard's view of the license service. The first bridge never calls it.
// The URL is the VPS. Override it with GATELANE_LICENSE_URL in tests.

export const LICENSE_URL = 'https://gatelane.net';

export function licenseBase(env = process.env) {
  return String(env.GATELANE_LICENSE_URL || LICENSE_URL || '').replace(/\/$/, '');
}

export async function getAllowance(base, installId, fetchImpl = fetch) {
  const response = await fetchImpl(`${base}/v1/allowance?install_id=${encodeURIComponent(installId)}`);
  const body = await readJson(response);
  if (!response.ok) return { ok: false, error: body.error || `license service returned ${response.status}` };
  return { ok: true, allowedExtra: Number(body.allowedExtra) || 0, blocked: Boolean(body.blocked) };
}

export async function startCheckout(base, installId, quantity, fetchImpl = fetch) {
  const response = await fetchImpl(`${base}/v1/checkout`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ installId, quantity }),
  });
  const body = await readJson(response);
  if (!response.ok) return { ok: false, error: body.error || `license service returned ${response.status}` };
  return {
    ok: true,
    alreadyAllowed: Boolean(body.alreadyAllowed),
    url: body.url || '',
    portalUrl: body.portalUrl || '',
    allowedExtra: Number(body.allowedExtra) || 0,
  };
}

async function readJson(response) {
  try {
    const text = typeof response.text === 'function' ? await response.text() : '';
    return text ? JSON.parse(text) : {};
  } catch {
    return {};
  }
}
