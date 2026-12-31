// What has to survive a restart: the Telegram offset, which messages were
// already handled, and a turn that had not finished. Without the second one a
// crash mid-poll means the same instruction runs twice. Without the third, a
// restart forgets that the model was still on a task.

import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

// Saves to the same state file are serialized in call order and each uses its own
// temp file, so two concurrent writers cannot collide on one `.tmp` path and the
// newest snapshot always lands last.
const writeQueues = new Map();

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
      hermesSessions: cleanHermesSessions(parsed.hermesSessions),
      sessionSignatures: cleanStrings(parsed.sessionSignatures),
      sessionTurns: cleanTurns(parsed.sessionTurns),
      sessionUsage: cleanUsage(parsed.sessionUsage),
      taskUsage: cleanTaskUsage(parsed.taskUsage),
      inbox: cleanInbox(parsed.inbox),
      outbox: cleanOutbox(parsed.outbox),
      lastResume: cleanResume(parsed.lastResume),
      lastFailed: cleanFailed(parsed.lastFailed),
      active: cleanActive(parsed.active),
      progress: cleanProgress(parsed.progress),
      cleanStop: Boolean(parsed.cleanStop),
      voiceReply: typeof parsed.voiceReply === 'boolean' ? parsed.voiceReply : null,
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
    hermesSessions: {},
    sessionSignatures: {},
    sessionTurns: {},
    sessionUsage: {},
    taskUsage: null,
    inbox: [],
    outbox: [],
    lastResume: null,
    lastFailed: null,
    active: null,
    progress: null,
    cleanStop: false,
    voiceReply: null,
  };
}

// The fields every save writes, taken from the live process state.
export function stateSnapshot(state = {}) {
  return {
    offset: state.offset ?? 0,
    seen: state.seen ?? [],
    chat: state.chat ?? [],
    sessions: state.sessions ?? {},
    hermesSessions: state.hermesSessions ?? {},
    sessionSignatures: state.sessionSignatures ?? {},
    sessionTurns: state.sessionTurns ?? {},
    sessionUsage: state.sessionUsage ?? {},
    taskUsage: state.taskUsage ?? null,
    inbox: state.inbox ?? [],
    outbox: state.outbox ?? [],
    lastResume: state.lastResume ?? null,
    lastFailed: state.lastFailed ?? null,
    active: state.active ?? null,
    progress: state.progress ?? null,
    cleanStop: Boolean(state.cleanStop),
    voiceReply: typeof state.voiceReply === 'boolean' ? state.voiceReply : null,
  };
}

// Written to a temp file and renamed, so a crash or a full disk never leaves a
// half-written state file behind. The previous good copy stays until the rename.
export async function saveState(
  values,
  { offset = 0, seen = [], chat = [], sessions = {}, hermesSessions = {}, sessionSignatures = {}, sessionTurns = {}, sessionUsage = {}, taskUsage = null, inbox = [], outbox = [], lastResume = null, lastFailed = null, active = null, progress = null, cleanStop = false, voiceReply = null } = {},
  { write = writeFile, renameImpl = rename, mkdirImpl = mkdir } = {},
) {
  const path = statePath(values);
  if (!path) return { ok: false, error: 'no queue repo to keep state in' };
  const payload = {
    offset: Number(offset) || 0,
    seen: seen.slice(-200),
    chat: cleanChat(chat),
    sessions: cleanSessions(sessions),
    hermesSessions: cleanHermesSessions(hermesSessions),
    sessionSignatures: cleanStrings(sessionSignatures),
    sessionTurns: cleanTurns(sessionTurns),
    sessionUsage: cleanUsage(sessionUsage),
    taskUsage: cleanTaskUsage(taskUsage),
    inbox: cleanInbox(inbox),
    outbox: cleanOutbox(outbox),
    lastResume: cleanResume(lastResume),
    lastFailed: cleanFailed(lastFailed),
    active: cleanActive(active),
    progress: cleanProgress(progress),
    cleanStop: Boolean(cleanStop),
    voiceReply: typeof voiceReply === 'boolean' ? voiceReply : null,
  };
  const previous = writeQueues.get(path) ?? Promise.resolve();
  const task = previous.catch(() => {}).then(async () => {
    await mkdirImpl(dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    await write(tmp, `${JSON.stringify(payload, null, 2)}\n`);
    await renameImpl(tmp, path);
    return { ok: true, path };
  });
  writeQueues.set(path, task);
  task.then(
    () => {
      if (writeQueues.get(path) === task) writeQueues.delete(path);
    },
    () => {
      if (writeQueues.get(path) === task) writeQueues.delete(path);
    },
  );
  return task;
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

// Updates fetched from Telegram and not yet handled (including messages queued
// behind work that is still running). Kept in order and without a cap: a burst
// of messages or a restart must not drop any of them.
function cleanInbox(value) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item) => item && typeof item === 'object' && (item.text || item.update))
    .map((item) => ({
      updateId: Number(item.updateId) || 0,
      messageId: Number(item.messageId) || 0,
      chatId: String(item.chatId ?? ''),
      text: String(item.text ?? ''),
      ...(item.hasMedia ? { hasMedia: true } : item.hasPhoto ? { hasPhoto: true } : {}),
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
      text: String(item.text),
      at: Number(item.at) || 0,
    }));
}

function cleanTaskUsage(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const n = (x) => {
    const v = Number(x);
    return Number.isFinite(v) && v >= 0 ? Math.round(v) : 0;
  };
  const date = String(value.date ?? '').trim();
  if (!date) return null;
  return {
    date,
    tasks: n(value.tasks),
    inputTokens: n(value.inputTokens),
    outputTokens: n(value.outputTokens),
    reasoningTokens: n(value.reasoningTokens),
    peakInputTokens: n(value.peakInputTokens),
    cost: Number.isFinite(Number(value.cost)) ? Number(value.cost) : 0,
  };
}

function cleanResume(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const fingerprint = String(value.fingerprint ?? '').trim();
  const at = Number(value.at);
  if (!fingerprint || !Number.isFinite(at) || at <= 0) return null;
  return { fingerprint: fingerprint.slice(0, 2000), at };
}

function cleanFailed(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const text = String(value.text ?? '').trim();
  if (!text) return null;
  return { chatId: String(value.chatId ?? '').trim(), text };
}

function cleanActive(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const text = String(value.text ?? '').trim();
  const chatId = String(value.chatId ?? '').trim();
  if (!text && !chatId) return null;
  return {
    chatId,
    kind: value.kind === 'task' ? 'task' : 'chat',
    text,
  };
}

// The live progress bubble, so a restart can keep editing the same Telegram
// message with the same task title, step number and elapsed clock instead of
// starting a fresh bubble with the details reset.
function cleanProgress(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const n = (x) => {
    const v = Number(x);
    return Number.isFinite(v) && v > 0 ? v : 0;
  };
  const bubbleId = Math.round(n(value.bubbleId));
  const title = String(value.title ?? '').trim().slice(0, 200);
  const step = String(value.step ?? '').trim().slice(0, 220);
  const text = String(value.text ?? '').trim().slice(0, 2000);
  if (!bubbleId && !title && !step && !text) return null;
  return {
    kind: value.kind === 'task' ? 'task' : 'chat',
    chatId: String(value.chatId ?? '').trim(),
    bubbleId,
    title,
    stepCount: Math.round(n(value.stepCount)),
    step,
    text,
    startedAt: Math.round(n(value.startedAt)),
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

// Hermes chat sessions are `{ name, signature }` per chat so the name survives
// a restart and /new can replace it deliberately.
function cleanHermesSessions(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const sessions = {};
  for (const [key, entry] of Object.entries(value)) {
    const chat = String(key).trim();
    if (!chat) continue;
    if (typeof entry === 'string') {
      const name = entry.trim();
      if (name) sessions[chat] = { name, signature: '' };
      continue;
    }
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const name = String(entry.name ?? '').trim();
    if (!name) continue;
    sessions[chat] = { name, signature: String(entry.signature ?? '').trim() };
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
