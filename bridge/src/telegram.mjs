// Telegram Bot API, as much of it as the bridge needs: read updates, send text
// in chunks with Markdown rendered as HTML, edit a message in place, type,
// react, send and download files. No dependencies.
//
// Reliability rules:
// - a 429 waits the `retry_after` Telegram gave and tries once more;
// - a 5xx or a dropped connection is retried a couple of times with a short
//   backoff, so one Bad Gateway does not make a reply vanish;
// - an edit that changes nothing is a success, not an error.

const API = 'https://api.telegram.org';
const MAX_HTML = 4096;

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

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// A conservative Markdown -> Telegram HTML converter. Code blocks and inline
// code are lifted out before any other rule touches them, so underscores and
// asterisks inside code stay literal. Everything outside code is HTML-escaped.
export function markdownToHtml(text) {
  let input = String(text ?? '').replace(/\r\n/g, '\n');
  const slots = [];
  const stash = (html) => `\u0000${slots.push(html) - 1}\u0000`;

  input = input.replace(/```([^\n`]*)\n([\s\S]*?)```/g, (_, lang, code) => {
    const cleanLang = String(lang).trim().replace(/[^\w+-]/g, '');
    const attr = cleanLang ? ` class="language-${cleanLang}"` : '';
    return stash(`<pre><code${attr}>${escapeHtml(String(code).replace(/\n$/, ''))}</code></pre>`);
  });
  // An unterminated fence is still code to a reader; show it as code rather than raw ticks.
  input = input.replace(/```([^\n`]*)\n([\s\S]+)$/g, (_, lang, code) => {
    const cleanLang = String(lang).trim().replace(/[^\w+-]/g, '');
    const attr = cleanLang ? ` class="language-${cleanLang}"` : '';
    return stash(`<pre><code${attr}>${escapeHtml(code)}</code></pre>`);
  });
  input = input.replace(/`([^`\n]+)`/g, (_, code) => stash(`<code>${escapeHtml(code)}</code>`));

  input = escapeHtml(input);
  input = input.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label, url) =>
    `<a href="${url.replace(/"/g, '&quot;')}">${label}</a>`,
  );
  input = input.replace(/\*\*([^\n]+?)\*\*/g, '<b>$1</b>');
  input = input.replace(/__([^\n_]+?)__/g, '<b>$1</b>');
  input = input.replace(/~~([^\n]+?)~~/g, '<s>$1</s>');
  input = input.replace(/(^|[\s(])\*([^*\n]+?)\*(?=$|[\s).,!?:;])/g, '$1<i>$2</i>');
  input = input
    .split('\n')
    .map((line) => {
      const heading = /^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
      if (heading) return `<b>${heading[1]}</b>`;
      const quote = /^\s{0,3}(?:&gt;|>)\s?(.*)$/.exec(line);
      if (quote) return `<blockquote>${quote[1] || ' '}</blockquote>`;
      return line;
    })
    .join('\n');
  input = input.replace(/\u0000(\d+)\u0000/g, (_, index) => slots[Number(index)] ?? '');
  return input.trim();
}

// Split Markdown into chunks that stay under Telegram's limit and never break a
// code fence across messages: a chunk that ends inside a block closes it, and the
// next chunk reopens the same fence.
export function splitForTelegram(text, limit = 3500) {
  const value = String(text ?? '').replace(/\r\n/g, '\n');
  if (!value.trim()) return [];
  if (value.length <= limit) return [value];
  const chunks = [];
  let current = '';
  let inCode = false;
  let fenceLine = '';
  const push = (part) => {
    const clean = String(part ?? '').replace(/\n+$/, '');
    if (clean.trim()) chunks.push(clean);
  };

  for (const line of value.split('\n')) {
    if (/^\s*```/.test(line)) {
      if (!inCode) {
        if (current && current.length + line.length + 1 > limit) {
          push(current);
          current = '';
        }
        current = current ? `${current}\n${line}` : line;
        inCode = true;
        fenceLine = line.trim();
      } else {
        if (current === fenceLine) {
          current = `${current}\n${line}`;
        } else if (current.length + line.length + 1 > limit) {
          push(`${current}\n\`\`\``);
          current = `${fenceLine}\n${line}`;
        } else {
          current = `${current}\n${line}`;
        }
        inCode = false;
        fenceLine = '';
      }
      continue;
    }

    const candidate = current ? `${current}\n${line}` : line;
    if (candidate.length <= limit) {
      current = candidate;
      continue;
    }

    if (current) {
      if (inCode) {
        push(`${current}\n\`\`\``);
        current = fenceLine;
      } else {
        push(current);
        current = '';
      }
    }

    let rest = line;
    while (rest.length > 0) {
      const fits = rest.length <= (current ? limit - current.length - 1 : limit);
      if (fits) break;
      const room = current ? Math.max(40, limit - current.length - 1) : limit;
      let cut = rest.lastIndexOf(' ', room);
      if (cut < room * 0.4) cut = room;
      const piece = rest.slice(0, cut).trimEnd();
      if (!piece) break;
      const joined = current ? `${current}\n${piece}` : piece;
      if (inCode) {
        push(`${joined}\n\`\`\``);
        current = fenceLine;
      } else {
        push(joined);
        current = '';
      }
      rest = rest.slice(cut).replace(/^\s+/, '');
    }
    if (rest) {
      current = current ? `${current}\n${rest}` : rest;
    }
  }
  if (current) push(current);
  return chunks;
}

function retryDelay(attempt) {
  return Math.min(10_000, 500 * 2 ** Math.max(0, attempt - 1));
}

export function createTelegram({
  token,
  chatId,
  fetchImpl = fetch,
  apiBase = API,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  retries = 3,
} = {}) {
  const cleanToken = String(token ?? '').trim();
  const chat = String(chatId ?? '').trim();
  // Telegram's flood wait applies to the whole bot: once it says "retry after
  // N", every send/edit from here on would be rejected (and ignoring it makes
  // the wait longer). Remember the deadline and fail fast until it passes.
  let floodUntil = 0;
  const floodRemaining = () => Math.max(0, floodUntil - Date.now());
  const floodBlocked = () => {
    const ms = floodRemaining();
    if (!ms) return null;
    const secs = Math.ceil(ms / 1000);
    return { ok: false, error: `Too Many Requests: retry after ${secs}`, status: 429, retryAfter: secs, flood: true };
  };
  const noteFlood = (retryAfter) => {
    const secs = Number(retryAfter) || 0;
    if (secs > 0) floodUntil = Math.max(floodUntil, Date.now() + secs * 1000);
  };

  async function call(method, body, { timeoutMs = 30_000, attempts = retries } = {}) {
    if (!cleanToken) return { ok: false, error: 'no token' };
    const blocked = floodBlocked();
    if (blocked) return blocked;
    const { __retried, ...payload } = body;
    void __retried;
    let retried429 = false;
    for (let attempt = 1; ; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await fetchImpl(`${apiBase}/bot${cleanToken}/${method}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
          signal: controller.signal,
        });
        const text = await response.text();
        const parsed = text ? safeJson(text) : null;
        if (response.ok && parsed?.ok) return { ok: true, result: parsed.result };
        const description = parsed?.description ?? `HTTP ${response.status}`;
        const retryAfter = Number(parsed?.parameters?.retry_after ?? 0);
        if (response.status === 429) {
          noteFlood(retryAfter);
          // One wait-and-retry honours Telegram's number; past that, the caller
          // (or the outbox) gets the error rather than a loop.
          if (!retried429 && retryAfter > 0 && retryAfter <= 60) {
            await sleep(retryAfter * 1000);
            retried429 = true;
            continue;
          }
          return { ok: false, error: description, status: 429, retryAfter };
        }
        if (method === 'editMessageText' && /message is not modified/i.test(description)) {
          return { ok: true, result: true, unchanged: true };
        }
        const transient = response.status >= 500 || response.status === 408;
        if (transient && attempt < attempts) {
          await sleep(retryDelay(attempt));
          continue;
        }
        return { ok: false, error: description, status: response.status };
      } catch (error) {
        const message = error?.name === 'AbortError' ? 'telegram timed out' : error?.message ?? String(error);
        if (attempt < attempts) {
          await sleep(retryDelay(attempt));
          continue;
        }
        return { ok: false, error: message };
      } finally {
        clearTimeout(timer);
      }
    }
  }

  async function postForm(url, form, { timeoutMs = 60_000 } = {}) {
    const blocked = floodBlocked();
    if (blocked) return blocked;
    let last = { ok: false, error: 'not sent' };
    for (let attempt = 1; attempt <= retries; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await fetchImpl(url, { method: 'POST', body: form, signal: controller.signal });
        const text = await response.text();
        const parsed = text ? safeJson(text) : null;
        if (response.ok && parsed?.ok) return { ok: true, result: parsed.result };
        const description = parsed?.description ?? `HTTP ${response.status}`;
        last = { ok: false, error: description, status: response.status };
        if (response.status < 500 && response.status !== 408 && response.status !== 429) return last;
      } catch (error) {
        last = { ok: false, error: error?.message ?? String(error) };
      } finally {
        clearTimeout(timer);
      }
      if (attempt < retries) await sleep(retryDelay(attempt));
    }
    return last;
  }

  function messageOptions({ replyTo, parseMode, plain, buttons } = {}) {
    const options = { disable_web_page_preview: true };
    if (replyTo && Number(replyTo)) {
      options.reply_to_message_id = Number(replyTo);
      options.allow_sending_without_reply = true;
    }
    if (!plain) options.parse_mode = parseMode || 'HTML';
    if (Array.isArray(buttons) && buttons.length) {
      options.reply_markup = { inline_keyboard: buttons };
    }
    return options;
  }

  return {
    chatId: chat,
    floodRemaining,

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

    async send(text, { replyTo = 0, plain = false, to = chat, buttons = null } = {}) {
      const chunks = splitForTelegram(text);
      if (!chunks.length) return { ok: true };
      let first = { ok: true };
      let lastFinal = null;
      for (let index = 0; index < chunks.length; index += 1) {
        const chunk = chunks[index];
        const html = markdownToHtml(chunk);
        const useHtml = !plain && html.length <= MAX_HTML;
        const last = index === chunks.length - 1;
        const markup = last ? buttons : null;
        const result = useHtml
          ? await call('sendMessage', {
              chat_id: to || chat,
              text: html,
              ...messageOptions({ replyTo: index === 0 ? replyTo : 0, buttons: markup }),
            })
          : await call('sendMessage', {
              chat_id: to || chat,
              text: chunk,
              ...messageOptions({ replyTo: index === 0 ? replyTo : 0, plain: true, buttons: markup }),
            });
        let final = result;
        if (!result.ok && useHtml && result.status === 400) {
          // Telegram rejected the markup (for example an odd entity). The
          // answer still matters: send that chunk as plain text instead.
          final = await call('sendMessage', {
            chat_id: to || chat,
            text: chunk,
            ...messageOptions({ replyTo: index === 0 ? replyTo : 0, plain: true, buttons: markup }),
          });
        }
        if (index === 0) first = final;
        lastFinal = final;
        if (!final.ok) return final;
      }
      return { ...first, chunks: chunks.length, lastId: lastFinal?.result?.message_id ?? first?.result?.message_id };
    },

    // One message is edited as the answer grows, the way the Cline Telegram
    // connector updates the same bubble while the turn is still running.
    async edit(messageId, text, { plain = false, buttons = null } = {}) {
      const chunk = splitForTelegram(text)[0] ?? String(text ?? '').slice(0, 4000);
      const html = markdownToHtml(chunk);
      const useHtml = !plain && html.length <= MAX_HTML;
      const markup = Array.isArray(buttons) && buttons.length ? { reply_markup: { inline_keyboard: buttons } } : {};
      const result = useHtml
        ? await call('editMessageText', {
            chat_id: chat,
            message_id: messageId,
            text: html,
            parse_mode: 'HTML',
            disable_web_page_preview: true,
            ...markup,
          })
        : await call('editMessageText', {
            chat_id: chat,
            message_id: messageId,
            text: chunk,
            disable_web_page_preview: true,
            ...markup,
          });
      if (!result.ok && useHtml && result.status === 400) {
        return call('editMessageText', {
          chat_id: chat,
          message_id: messageId,
          text: chunk,
          disable_web_page_preview: true,
          ...markup,
        });
      }
      return result;
    },


    async typing(action = 'typing') {
      return call('sendChatAction', { chat_id: chat, action }, { timeoutMs: 10_000, attempts: 1 });
    },

    async react(messageId, emoji = '👀') {
      return call('setMessageReaction', {
        chat_id: chat,
        message_id: messageId,
        reaction: [{ type: 'emoji', emoji }],
      }, { timeoutMs: 10_000, attempts: 1 });
    },

    async answerCallback(callbackQueryId, text = '') {
      return call('answerCallbackQuery', {
        callback_query_id: callbackQueryId,
        ...(text ? { text: text.slice(0, 200) } : {}),
      }, { timeoutMs: 10_000, attempts: 1 });
    },

    async sendDocument({ filename, content, caption = '' }) {
      const form = new FormData();
      form.set('chat_id', chat);
      if (caption) form.set('caption', caption.slice(0, 1000));
      form.set('document', new Blob([content]), filename);
      return postForm(`${apiBase}/bot${cleanToken}/sendDocument`, form);
    },

    async sendPhoto({ filename, content, caption = '' }) {
      const form = new FormData();
      form.set('chat_id', chat);
      if (caption) form.set('caption', caption.slice(0, 1000));
      form.set('photo', new Blob([content]), filename);
      return postForm(`${apiBase}/bot${cleanToken}/sendPhoto`, form);
    },

    async sendVideo({ filename, content, caption = '' }) {
      const form = new FormData();
      form.set('chat_id', chat);
      if (caption) form.set('caption', caption.slice(0, 1000));
      form.set('video', new Blob([content]), filename);
      return postForm(`${apiBase}/bot${cleanToken}/sendVideo`, form, { timeoutMs: 120_000 });
    },

    // A spoken reply goes back as a Telegram voice note (Ogg/Opus). replyTo
    // keeps it under the message it answers, like the text reply beside it.
    async sendVoice({ filename = 'reply.ogg', content, caption = '', replyTo = 0, to = chat } = {}) {
      if (!content) return { ok: false, error: 'no voice content' };
      const form = new FormData();
      form.set('chat_id', to || chat);
      if (replyTo && Number(replyTo)) {
        form.set('reply_to_message_id', String(Number(replyTo)));
        form.set('allow_sending_without_reply', 'true');
      }
      if (caption) form.set('caption', caption.slice(0, 1000));
      form.set('voice', new Blob([content], { type: 'audio/ogg' }), filename);
      return postForm(`${apiBase}/bot${cleanToken}/sendVoice`, form, { timeoutMs: 120_000 });
    },

    // Several photos in one album message instead of a pile of bubbles.
    async sendAlbum({ photos = [], caption = '' } = {}) {
      const items = photos.slice(0, 10);
      if (!items.length) return { ok: true };
      const form = new FormData();
      form.set('chat_id', chat);
      const media = items.map((photo, index) => {
        form.set(`photo${index}`, new Blob([photo.content]), photo.filename || `photo${index}.jpg`);
        const itemCaption = String(photo.caption ?? (index === 0 ? caption : '')).trim();
        return {
          type: 'photo',
          media: `attach://photo${index}`,
          ...(itemCaption ? { caption: itemCaption.slice(0, 1000) } : {}),
        };
      });
      form.set('media', JSON.stringify(media));
      return postForm(`${apiBase}/bot${cleanToken}/sendMediaGroup`, form, { timeoutMs: 120_000 });
    },

    // Download a file Telegram told us about in an update (a photo, document or
    // voice note someone sent the bot). Returns its bytes and a safe filename.
    async downloadFile(fileId) {
      const info = await call('getFile', { file_id: fileId });
      if (!info.ok) return info;
      const filePath = String(info.result?.file_path ?? '').trim();
      if (!filePath) return { ok: false, error: 'Telegram returned no file path' };
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 60_000);
      try {
        const response = await fetchImpl(`${apiBase}/file/bot${cleanToken}/${filePath}`, { signal: controller.signal });
        if (!response.ok) return { ok: false, error: `HTTP ${response.status}` };
        const buffer = Buffer.from(await response.arrayBuffer());
        const filename = filePath.split('/').pop() || `file-${Date.now()}`;
        return { ok: true, content: buffer, filename, path: filePath };
      } catch (error) {
        return { ok: false, error: error?.message ?? String(error) };
      } finally {
        clearTimeout(timer);
      }
    },

    // Long poll. Telegram holds the request open until a message arrives or the
    // timeout expires, so this costs one request per new message, not a spin.
    // The abort fires a few seconds after Telegram's own timeout so a dead
    // connection after sleep or a network change is noticed quickly.
    async updates({ offset = 0, timeoutSeconds = 25, signal } = {}) {
      if (!cleanToken) return { ok: false, error: 'no token', updates: [], offset };
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), (Number(timeoutSeconds) + 5) * 1000);
      const onAbort = () => controller.abort();
      signal?.addEventListener?.('abort', onAbort);
      try {
        const response = await fetchImpl(`${apiBase}/bot${cleanToken}/getUpdates`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            offset,
            timeout: timeoutSeconds,
            allowed_updates: ['message', 'edited_message', 'callback_query'],
          }),
          signal: controller.signal,
        });
        const text = await response.text();
        const parsed = text ? safeJson(text) : null;
        if (!response.ok || !parsed?.ok) {
          const description = parsed?.description ?? `HTTP ${response.status}`;
          return {
            ok: false,
            error: description,
            status: response.status,
            conflict: response.status === 409 || /other getUpdates/i.test(description),
            retryAfter: Number(parsed?.parameters?.retry_after ?? 0) || 0,
            updates: [],
            offset,
          };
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
  const largest = photos.length ? photos[photos.length - 1] : null;
  const document = message.document
    ? {
        fileId: message.document.file_id,
        filename: message.document.file_name || `document-${message.message_id}`,
        mimeType: message.document.mime_type || '',
      }
    : null;
  const voice = message.voice
    ? { fileId: message.voice.file_id, mimeType: message.voice.mime_type || 'audio/ogg' }
    : message.audio
      ? { fileId: message.audio.file_id, mimeType: message.audio.mime_type || 'audio/mpeg' }
      : null;
  return {
    id: message.message_id,
    chatId: String(message.chat?.id ?? ''),
    fromId: String(message.from?.id ?? ''),
    text,
    hasPhoto: photos.length > 0,
    photo: largest
      ? { fileId: largest.file_id, width: largest.width, height: largest.height }
      : null,
    document,
    voice,
    hasMedia: Boolean(largest || document || voice),
    date: Number(message.date ?? 0),
    replyTo: Number(message.reply_to_message?.message_id ?? 0) || 0,
  };
}

// An inline button press, reduced to the callback data the bridge acts on.
export function readCallback(update) {
  const query = update?.callback_query;
  if (!query) return null;
  return {
    id: String(query.id ?? ''),
    chatId: String(query.message?.chat?.id ?? ''),
    messageId: Number(query.message?.message_id ?? 0) || 0,
    fromId: String(query.from?.id ?? ''),
    data: String(query.data ?? ''),
  };
}

function safeJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}


