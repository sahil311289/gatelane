// Live checks against Telegram, OpenRouter and a local model server. The wizard
// and doctor share them so a value is verified in exactly one place.

import { maskSecret } from './secrets.mjs';

const TELEGRAM_API = 'https://api.telegram.org';
const OPENROUTER_API = 'https://openrouter.ai/api/v1';
const DEFAULT_HEADERS = { 'user-agent': 'gatelane-wizard' };

async function jsonOrError(response) {
  const text = await response.text();
  try {
    return { body: JSON.parse(text), text };
  } catch {
    return { body: null, text };
  }
}

export function telegramBotUrl(token, method) {
  return `${TELEGRAM_API}/bot${token}/${method}`;
}

// A token sits inside a Telegram URL, so a fetch error can quote it back
// ("Failed to parse URL from https://api.telegram.org/bot123:abc/getMe").
// Nothing that reaches the chat or a log may carry it whole.
function redactToken(text, token) {
  const clean = String(token ?? '').trim();
  const value = String(text ?? '');
  if (!clean || !value.includes(clean)) return value;
  return value.split(clean).join(maskSecret(clean));
}

export async function getMe(token, { fetchImpl = fetch } = {}) {
  const clean = String(token ?? '').trim();
  if (!clean) return { ok: false, error: 'no token' };
  try {
    const response = await fetchImpl(telegramBotUrl(clean, 'getMe'), { headers: DEFAULT_HEADERS });
    const { body } = await jsonOrError(response);
    if (!response.ok || !body?.ok) {
      return { ok: false, error: redactToken(body?.description ?? `HTTP ${response.status}`, clean) };
    }
    return { ok: true, username: body.result?.username ?? '', name: body.result?.first_name ?? '' };
  } catch (error) {
    return { ok: false, error: redactToken(error?.message ?? String(error), clean) };
  }
}

// Reads the next incoming message and returns its chat id. This is how the
// wizard fills TELEGRAM_CHAT_ID in without you hunting for your own number.
export async function waitForChatId(
  token,
  { fetchImpl = fetch, timeoutMs = 90_000, pollMs = 2_000, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), onTick } = {},
) {
  const clean = String(token ?? '').trim();
  if (!clean) return { ok: false, error: 'no token' };
  let offset = 0;
  const startedAt = Date.now();
  for (;;) {
    try {
      const url = `${telegramBotUrl(clean, 'getUpdates')}?timeout=0&offset=${offset}`;
      const response = await fetchImpl(url, { headers: DEFAULT_HEADERS });
      const { body } = await jsonOrError(response);
      if (!response.ok || !body?.ok) {
        return { ok: false, error: redactToken(body?.description ?? `HTTP ${response.status}`, clean) };
      }
      for (const update of body.result ?? []) {
        offset = Math.max(offset, Number(update.update_id ?? 0) + 1);
        const chat = update.message?.chat ?? update.edited_message?.chat ?? update.channel_post?.chat;
        if (chat?.id) {
          return {
            ok: true,
            chatId: String(chat.id),
            chatTitle: chat.title ?? [chat.first_name, chat.last_name].filter(Boolean).join(' ') ?? '',
            chatType: chat.type ?? '',
          };
        }
      }
    } catch (error) {
      return { ok: false, error: redactToken(error?.message ?? String(error), clean) };
    }
    if (Date.now() - startedAt > timeoutMs) {
      return { ok: false, error: 'no message arrived' };
    }
    onTick?.(Math.ceil((timeoutMs - (Date.now() - startedAt)) / 1000));
    await sleep(pollMs);
  }
}

export async function checkOpenRouter(apiKey, { fetchImpl = fetch } = {}) {
  const key = String(apiKey ?? '').trim();
  if (!key) return { ok: false, error: 'no key' };
  try {
    const response = await fetchImpl(`${OPENROUTER_API}/key`, {
      headers: { ...DEFAULT_HEADERS, authorization: `Bearer ${key}` },
    });
    const { body } = await jsonOrError(response);
    if (!response.ok) {
      return { ok: false, error: body?.error?.message ?? `HTTP ${response.status}` };
    }
    const data = body?.data ?? {};
    return {
      ok: true,
      label: String(data.label ?? '').trim(),
      freeTier: Boolean(data.is_free_tier),
      limit: data.limit ?? null,
      usage: data.usage ?? null,
    };
  } catch (error) {
    return { ok: false, error: error?.message ?? String(error) };
  }
}

export async function listOpenRouterModels({ fetchImpl = fetch } = {}) {
  try {
    const response = await fetchImpl(`${OPENROUTER_API}/models`, { headers: DEFAULT_HEADERS });
    const { body } = await jsonOrError(response);
    if (!response.ok || !Array.isArray(body?.data)) return { ok: false, models: [] };
    return { ok: true, models: body.data.map((m) => m.id).filter(Boolean) };
  } catch {
    return { ok: false, models: [] };
  }
}

export function normalizeBaseUrl(url) {
  const clean = String(url ?? '').trim().replace(/\/+$/, '');
  if (!clean) return '';
  if (/\/v1$/.test(clean)) return clean;
  return `${clean}/v1`;
}

export async function checkLocalModel(baseUrl, model, { fetchImpl = fetch } = {}) {
  const base = normalizeBaseUrl(baseUrl);
  if (!base) return { ok: false, models: [], error: 'no url' };
  try {
    const response = await fetchImpl(`${base}/models`, { headers: DEFAULT_HEADERS });
    const { body } = await jsonOrError(response);
    if (!response.ok) {
      return { ok: false, models: [], error: `HTTP ${response.status}` };
    }
    const models = Array.isArray(body?.data) ? body.data.map((m) => m.id).filter(Boolean) : [];
    if (model && models.length && !models.includes(model)) {
      return { ok: false, models, error: `server lists ${models.length} model(s), none named ${model}` };
    }
    return { ok: true, models };
  } catch (error) {
    return { ok: false, models: [], error: error?.message ?? String(error) };
  }
}

// GitHub: a token is good if it can read the repo it will work in.
export async function checkGithubRepo(token, repo, { fetchImpl = fetch } = {}) {
  const clean = String(token ?? '').trim();
  const slug = String(repo ?? '').trim();
  if (!clean) return { ok: false, error: 'no token' };
  if (!/^[\w.-]+\/[\w.-]+$/.test(slug)) return { ok: false, error: 'repo must be owner/name' };
  try {
    const response = await fetchImpl(`https://api.github.com/repos/${slug}`, {
      headers: {
        authorization: `Bearer ${clean}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
      },
    });
    const { body } = await jsonOrError(response);
    if (!response.ok) return { ok: false, error: body?.message ?? `HTTP ${response.status}` };
    return { ok: true, fullName: body?.full_name ?? slug, private: Boolean(body?.private) };
  } catch (error) {
    return { ok: false, error: error?.message ?? String(error) };
  }
}

// Jira Cloud: /myself proves the email and API token.
export async function checkJira(baseUrl, email, apiToken, { fetchImpl = fetch } = {}) {
  const base = String(baseUrl ?? '').trim().replace(/\/+$/, '');
  const user = String(email ?? '').trim();
  const token = String(apiToken ?? '').trim();
  if (!base || !user || !token) return { ok: false, error: 'url, email and token are all required' };
  try {
    const auth = Buffer.from(`${user}:${token}`).toString('base64');
    const response = await fetchImpl(`${base}/rest/api/3/myself`, {
      headers: { authorization: `Basic ${auth}`, accept: 'application/json' },
    });
    const { body } = await jsonOrError(response);
    if (!response.ok) return { ok: false, error: body?.message ?? `HTTP ${response.status}` };
    return { ok: true, account: body?.displayName ?? body?.emailAddress ?? user };
  } catch (error) {
    return { ok: false, error: error?.message ?? String(error) };
  }
}
