// Telegram Bot API, as much of it as the bridge needs: read updates, send text
// in chunks, send a file, and send a photo. No dependencies.

const API = 'https://api.telegram.org';

export function chunkText(text, limit = 4000) {
  const value = String(text ?? '');
  if (value.length <= limit) return value ? [value] : [];
  const chunks = [];
  let rest = value;
  while (rest.length > limit) {
    // Prefer a newline, then a space, and only cut mid-word when there is no choice.
    const window = rest.slice(0, limit);
    let cut = window.lastIndexOf('\n');
    if (cut < limit * 0.5) cut = window.lastIndexOf(' ');
    if (cut < limit * 0.5) cut = limit;
    chunks.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest) chunks.push(rest);
  return chunks;
}

export function createTelegram({ token, chatId, fetchImpl = fetch, apiBase = API, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const cleanToken = String(token ?? '').trim();
  const chat = String(chatId ?? '').trim();

  async function call(method, body, { timeoutMs = 30_000 } = {}) {
    if (!cleanToken) return { ok: false, error: 'no token' };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const { __retried, ...payload } = body;
      void __retried;
      const response = await fetchImpl(`${apiBase}/bot${cleanToken}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      const text = await response.text();
      const parsed = text ? safeJson(text) : null;
      if (!response.ok || !parsed?.ok) {
        // Telegram rate-limits with retry_after; one wait-and-retry keeps a reply
        // instead of dropping it. Anything longer is the caller's problem.
        const retryAfter = Number(parsed?.parameters?.retry_after ?? 0);
        if (response.status === 429 && retryAfter > 0 && retryAfter <= 60 && !body.__retried) {
          await sleep(retryAfter * 1000);
          return call(method, { ...body, __retried: true }, { timeoutMs });
        }
        return { ok: false, error: parsed?.description ?? `HTTP ${response.status}`, status: response.status };
      }
      return { ok: true, result: parsed.result };
    } catch (error) {
      return { ok: false, error: error?.message ?? String(error) };
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    chatId: chat,

    // A private chat looks up commands in this order: this chat, all private
    // chats, then the default list. Registering only the default leaves a chat
    // that already has an older list stuck on that older list.
    async setCommands(commands) {
      const scopes = [{ type: 'default' }, { type: 'all_private_chats' }];
      if (chat) scopes.push({ type: 'chat', chat_id: chat });
      let last = { ok: true };
      for (const scope of scopes) {
        last = await call('setMyCommands', { commands, scope });
        if (!last.ok) return last;
      }
      if (chat) {
        const button = await call('setChatMenuButton', {
          chat_id: chat,
          menu_button: { type: 'commands' },
        });
        if (!button.ok) return button;
      }
      return last;
    },

    async send(text) {
      const chunks = chunkText(text);
      if (!chunks.length) return { ok: true };
      let last = { ok: true };
      for (const chunk of chunks) {
        last = await call('sendMessage', {
          chat_id: chat,
          text: chunk,
          disable_web_page_preview: true,
        });
        if (!last.ok) return last;
      }
      return last;
    },

    // One message is edited as the answer grows, the way the Cline Telegram
    // connector updates the same bubble while the turn is still running.
    async edit(messageId, text) {
      return call('editMessageText', {
        chat_id: chat,
        message_id: messageId,
        text: String(text ?? '').slice(0, 4000),
        disable_web_page_preview: true,
      });
    },

    async sendDocument({ filename, content, caption = '' }) {
      const form = new FormData();
      form.set('chat_id', chat);
      if (caption) form.set('caption', caption.slice(0, 1000));
      form.set('document', new Blob([content]), filename);
      return postForm(`${apiBase}/bot${cleanToken}/sendDocument`, form, fetchImpl);
    },

    async sendPhoto({ filename, content, caption = '' }) {
      const form = new FormData();
      form.set('chat_id', chat);
      if (caption) form.set('caption', caption.slice(0, 1000));
      form.set('photo', new Blob([content]), filename);
      return postForm(`${apiBase}/bot${cleanToken}/sendPhoto`, form, fetchImpl);
    },

    // Long poll. Telegram holds the request open until a message arrives or the
    // timeout expires, so this costs one request per new message, not a spin.
    async updates({ offset = 0, timeoutSeconds = 50, signal } = {}) {
      if (!cleanToken) return { ok: false, error: 'no token', updates: [], offset };
      // A dead connection after a network drop must not sit forever. Telegram's
      // own timeout plus a little slack, then the poll loop tries again.
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), (Number(timeoutSeconds) + 15) * 1000);
      const onAbort = () => controller.abort();
      signal?.addEventListener?.('abort', onAbort);
      try {
        const response = await fetchImpl(`${apiBase}/bot${cleanToken}/getUpdates`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            offset,
            timeout: timeoutSeconds,
            allowed_updates: ['message', 'edited_message'],
          }),
          signal: controller.signal,
        });
        const text = await response.text();
        const parsed = text ? safeJson(text) : null;
        if (!response.ok || !parsed?.ok) {
          return { ok: false, error: parsed?.description ?? `HTTP ${response.status}`, updates: [], offset };
        }
        let next = offset;
        for (const update of parsed.result ?? []) {
          next = Math.max(next, Number(update.update_id ?? 0) + 1);
        }
        return { ok: true, updates: parsed.result ?? [], offset: next };
      } catch (error) {
        const dropped = error?.name === 'AbortError' ? 'timed out waiting for Telegram' : error?.message ?? String(error);
        return { ok: false, error: dropped, updates: [], offset };
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener?.('abort', onAbort);
      }
    },
  };
}

// A chat message, or an edited one, reduced to what the bridge acts on.
export function readMessage(update) {
  const message = update?.message ?? update?.edited_message;
  if (!message) return null;
  const text = String(message.text ?? message.caption ?? '').trim();
  const photos = message.photo ?? [];
  return {
    id: message.message_id,
    chatId: String(message.chat?.id ?? ''),
    fromId: String(message.from?.id ?? ''),
    text,
    hasPhoto: photos.length > 0,
    date: Number(message.date ?? 0),
  };
}

async function postForm(url, form, fetchImpl) {
  try {
    const response = await fetchImpl(url, { method: 'POST', body: form });
    const text = await response.text();
    const parsed = text ? safeJson(text) : null;
    if (!response.ok || !parsed?.ok) {
      return { ok: false, error: parsed?.description ?? `HTTP ${response.status}` };
    }
    return { ok: true, result: parsed.result };
  } catch (error) {
    return { ok: false, error: error?.message ?? String(error) };
  }
}

function safeJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
