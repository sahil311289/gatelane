// What has to survive a restart: the Telegram offset, and which messages were
// already handled. Without the second one a crash mid-poll means the same
// instruction runs twice.

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export function statePath(values = {}) {
  const root = String(values.QUEUE_REPO || '').trim() || values.AGENT_REPO || '';
  if (!root) return '';
  return join(root, '.gatelane', 'state.json');
}

export async function readState(values, { read = readFile } = {}) {
  const path = statePath(values);
  if (!path) return { ok: true, offset: 0, seen: [], chat: [], sessions: {} };
  try {
    const parsed = JSON.parse(await read(path, 'utf8'));
    return {
      ok: true,
      offset: Number(parsed.offset ?? 0) || 0,
      seen: Array.isArray(parsed.seen) ? parsed.seen.map(String) : [],
      chat: cleanChat(parsed.chat),
      sessions: cleanSessions(parsed.sessions),
    };
  } catch {
    return { ok: true, offset: 0, seen: [], chat: [], sessions: {} };
  }
}

export async function saveState(values, { offset = 0, seen = [], chat = [], sessions = {} } = {}, { write = writeFile, mkdirImpl = mkdir } = {}) {
  const path = statePath(values);
  if (!path) return { ok: false, error: 'no queue repo to keep state in' };
  await mkdirImpl(dirname(path), { recursive: true });
  const payload = {
    offset: Number(offset) || 0,
    seen: seen.slice(-200),
    chat: cleanChat(chat),
    sessions: cleanSessions(sessions),
  };
  await write(path, `${JSON.stringify(payload, null, 2)}\n`);
  return { ok: true, path };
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
