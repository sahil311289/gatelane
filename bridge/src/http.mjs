// One JSON-over-HTTP helper, so every integration reports failures the same way.

export async function requestJson(
  url,
  { method = 'GET', headers = {}, body, fetchImpl = fetch, timeoutMs = 15_000 } = {},
) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const init = { method, headers: { 'user-agent': 'gatelane', ...headers }, signal: controller.signal };
    if (body !== undefined) {
      init.body = typeof body === 'string' ? body : JSON.stringify(body);
      init.headers['content-type'] = init.headers['content-type'] ?? 'application/json';
    }
    const response = await fetchImpl(url, init);
    const text = await response.text();
    let parsed = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
    }
    return { ok: response.ok, status: response.status, body: parsed, text };
  } catch (error) {
    return { ok: false, status: 0, body: null, text: '', error: error?.message ?? String(error) };
  } finally {
    clearTimeout(timer);
  }
}

// Provider error text is the only thing a user can act on, so dig it out.
export function errorText(result, fallback = 'request failed') {
  if (!result) return fallback;
  if (result.error) return result.error;
  const body = result.body;
  const detail =
    body?.message ??
    body?.error?.message ??
    (Array.isArray(body?.errorMessages) ? body.errorMessages.join('; ') : '') ??
    '';
  const text = String(detail || result.text || '').trim();
  return text ? `${text} (HTTP ${result.status})` : `${fallback} (HTTP ${result.status})`;
}
