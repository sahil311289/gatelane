// What has to survive a restart: the Telegram offset, which messages were
// already handled, and a turn that had not finished. Without the second one a
// crash mid-poll means the same instruction runs twice. Without the third, a
// restart forgets that the model was still on a task.

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export function statePath(values = {}) {
  const root = String(values.QUEUE_REPO || '').trim() || values.AGENT_REPO || '';
  if (!root) return '';
  return join(root, '.gatelane', 'state.json');
}

export async function readState(values, { read = readFile } = {}) {
  const path = statePath(values);
  if (!path) return emptyState();
  try {
    const parsed = JSON.parse(await read(path, 'utf8'));
    return {
      ok: true,
      offset: Number(parsed.offset ?? 0) || 0,
      seen: Array.isArray(parsed.seen) ? parsed.seen.map(String) : [],
      chat: cleanChat(parsed.chat),
      sessions: cleanSessions(parsed.sessions),
      sessionSignatures: cleanStrings(parsed.sessionSignatures),
      sessionTurns: cleanTurns(parsed.sessionTurns),
      sessionUsage: cleanUsage(parsed.sessionUsage),
      inbox: cleanInbox(parsed.inbox),
      outbox: cleanOutbox(parsed.outbox),
      active: cleanActive(parsed.active),
    };
  } catch {
    return emptyState();
  }
}

function emptyState() {
  return {
    ok: true,
    offset: 0,
    seen: [],
    chat: [],
    sessions: {},
    sessionSignatures: {},
    sessionTurns: {},
    sessionUsage: {},
    inbox: [],
    outbox: [],
    active: null,
  };
}

// The fields every save writes, taken from the live process state.
export function stateSnapshot(state = {}) {
  return {
    offset: state.offset ?? 0,
    seen: state.seen ?? [],
    chat: state.chat ?? [],
    sessions: state.sessions ?? {},
    sessionSignatures: state.sessionSignatures ?? {},
    sessionTurns: state.sessionTurns ?? {},
    sessionUsage: state.sessionUsage ?? {},
    inbox: state.inbox ?? [],
    outbox: state.outbox ?? [],
    active: state.active ?? null,
  };
}

// Written to a temp file and renamed, so a crash or a full disk never leaves a
// half-written state file behind. The previous good copy stays until the rename.
export async function saveState(
  values,
  { offset = 0, seen = [], chat = [], sessions = {}, sessionSignatures = {}, sessionTurns = {}, sessionUsage = {}, inbox = [], outbox = [], active = null } = {},
  { write = writeFile, renameImpl = rename, mkdirImpl = mkdir } = {},
) {
  const path = statePath(values);
  if (!path) return { ok: false, error: 'no queue repo to keep state in' };
  await mkdirImpl(dirname(path), { recursive: true });
  const payload = {
    offset: Number(offset) || 0,
    seen: seen.slice(-200),
    chat: cleanChat(chat),
    sessions: cleanSessions(sessions),
    sessionSignatures: cleanStrings(sessionSignatures),
    sessionTurns: cleanTurns(sessionTurns),
    sessionUsage: cleanUsage(sessionUsage),
    inbox: cleanInbox(inbox),
    outbox: cleanOutbox(outbox),
    active: cleanActive(active),
  };
  const tmp = `${path}.tmp`;
  await write(tmp, `${JSON.stringify(payload, null, 2)}\n`);
  await renameImpl(tmp, path);
  return { ok: true, path };
}

function cleanStrings(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const out = {};
  for (const [key, text] of Object.entries(value)) {
    const clean = String(key).trim();
    const body = String(text ?? '').trim();
    if (clean && body) out[clean] = body;
  }
  return out;
}

function cleanUsage(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const n = (x) => {
    const v = Number(x);
    return Number.isFinite(v) && v >= 0 ? Math.round(v) : 0;
  };
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    const chat = String(key).trim();
    if (!chat || !item || typeof item !== 'object' || Array.isArray(item)) continue;
    out[chat] = {
      lastInputTokens: n(item.lastInputTokens),
      maxInputTokens: n(item.maxInputTokens),
      totalInputTokens: n(item.totalInputTokens),
      totalOutputTokens: n(item.totalOutputTokens),
      reasoningTokens: n(item.reasoningTokens),
      calls: n(item.calls),
      updatedAt: String(item.updatedAt ?? ''),
    };
  }
  return out;
}

function cleanTurns(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const turns = {};
  for (const [key, count] of Object.entries(value)) {
    const chat = String(key).trim();
    const n = Number(count);
    if (chat && Number.isInteger(n) && n >= 0) turns[chat] = n;
  }
  return turns;
}

// Updates fetched from Telegram and not yet dispatched. Kept so a restart in the
// gap between the poll and the handler does not lose the message.
function cleanInbox(value) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item) => item && typeof item === 'object' && (item.text || item.update))
    .slice(0, 50)
    .map((item) => ({
      updateId: Number(item.updateId) || 0,
      messageId: Number(item.messageId) || 0,
      chatId: String(item.chatId ?? ''),
      text: String(item.text ?? ''),
      ...(item.hasPhoto ? { hasPhoto: true } : {}),
      ...(item.update && typeof item.update === 'object' ? { update: item.update } : {}),
    }));
}

// Replies that could not be delivered yet. Flushed when Telegram answers again.
function cleanOutbox(value) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item) => item && typeof item === 'object' && String(item.text ?? '').trim())
    .slice(-20)
    .map((item) => ({
      chatId: String(item.chatId ?? ''),
      ...(Number(item.replyTo) ? { replyTo: Number(item.replyTo) } : {}),
      text: String(item.text).slice(0, 30_000),
      at: Number(item.at) || 0,
    }));
}

function cleanActive(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const text = String(value.text ?? '').trim().slice(0, 500);
  const chatId = String(value.chatId ?? '').trim();
  if (!text && !chatId) return null;
  return {
    chatId,
    kind: value.kind === 'task' ? 'task' : 'chat',
    text,
  };
}

function cleanSessions(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const sessions = {};
  for (const [key, id] of Object.entries(value)) {
    const chat = String(key).trim();
    const session = String(id ?? '').trim();
    if (chat && session) sessions[chat] = session;
  }
  return sessions;
}

function cleanChat(value) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((turn) => turn && (turn.role === 'user' || turn.role === 'assistant') && String(turn.text ?? '').trim())
    .slice(-8)
    .map((turn) => ({ role: turn.role, text: String(turn.text).trim().slice(0, 1500) }));
}

// A handled message is remembered by update id and by chat+message id, because
// Telegram keeps `update_id` stable but a resent message can arrive with a new
// one after a long downtime.
export function messageKeys(update) {
  const keys = [];
  const id = update?.update_id;
  if (id !== undefined && id !== null) keys.push(`u:${id}`);
  const message = update?.message ?? update?.edited_message;
  if (message?.message_id !== undefined && message?.chat?.id !== undefined) {
    keys.push(`m:${message.chat.id}:${message.message_id}`);
  }
  return keys;
}

export function remember(seen, update, { limit = 200 } = {}) {
  const next = [...seen];
  for (const key of messageKeys(update)) {
    if (!next.includes(key)) next.push(key);
  }
  return next.slice(-limit);
}

export function alreadyHandled(seen, update) {
  return messageKeys(update).some((key) => seen.includes(key));
}
