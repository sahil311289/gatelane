#!/usr/bin/env node
// The process: load .env, build the pieces, and wait on Telegram. A message in
// the chat is handled as soon as it arrives, and the reply is sent back to that
// chat. A restart resumes an unfinished task. Nothing else runs on a clock.

import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { parseEnv } from './env.mjs';
import { applyCliMaxTokens, cliMaxOutputTokens } from './cli-config.mjs';
import { agentBackend, agentCommand, bridgeHermesHome, bridgeProfileName } from './hermes.mjs';
import { ensureBridgeHermesProfile, ensureCronTicker } from './hermes-profile.mjs';
import { speakableText, synthesizeSpeech, transcribeVoiceFile, voiceCommand, voiceReplyEnabled } from './voice.mjs';
import { gatelaneHome } from './instances.mjs';
import { acquireBotLock, acquireHermesBotLock, releaseBotLock, releaseHermesBotLock, releaseHermesBotLockSync } from './lock.mjs';
import { assertExtraSeat, licenseStopMessage, recordLicenseOk, renewSeat, scheduleLicenseCheck, seatDirectory } from './license.mjs';
import { pullQueueRepo, syncNote } from './git.mjs';
import { createWorkspaceGit, syncWorkRepos } from './workspace.mjs';
import { handleCommand, queuePaths } from './handlers.mjs';
import { createLlm } from './llm.mjs';
import { readHealth, routerFor } from './router.mjs';
import { runModelSync } from './model-sync.mjs';
import { dropStaleHub, heartbeatIntervalMs, resumePrompt, runGateCommand, runOneOff, sessionMaxTurns, unfinishedOnRestart } from './runs.mjs';
import { reasoningEffort } from './reasoning.mjs';
import { createSource } from './sources/index.mjs';
import { createTelegram, readCallback, readMessage, splitForTelegram } from './telegram.mjs';
import { BOT_COMMANDS, parseCommand } from './commands.mjs';
import { alreadyHandled, readState, remember, saveState, stateSnapshot } from './state.mjs';
import { withUsageFooter } from './usage.mjs';
import { CHAT_ID_RE } from './validate.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

// Commands that run the agent: they must not block the poll loop.
const LONG_RUNNING = new Set(['start', 'rework']);
// Commands that may call a model (or do a lot of reading) run off the poll loop
// so the next message is still fetched while they work.
const SLOW_COMMANDS = new Set(['approved', 'sort']);
// How often a typing indicator is refreshed. Telegram expires it after ~5s.
const TYPING_MS = 4500;

export function loadValues(text) {
  return parseEnv(text).values;
}

export async function loadEnvFile(path = process.env.GATELANE_ENV || join(ROOT, '.env')) {
  if (!existsSync(path)) return { ok: false, error: `${path} is missing; run make wizard` };
  return { ok: true, values: loadValues(await readFile(path, 'utf8')), path: resolve(path) };
}

export function problemsWith(values) {
  const problems = [];
  if (!values.TELEGRAM_BOT_TOKEN) problems.push('TELEGRAM_BOT_TOKEN is not set');
  if (!CHAT_ID_RE.test(String(values.TELEGRAM_CHAT_ID ?? ''))) problems.push('TELEGRAM_CHAT_ID is not a chat id');
  if (!values.AGENT_REPO) problems.push('AGENT_REPO is not set');
  if (!(values.QUEUE_REPO || '').trim() && !values.QUEUE_FILE) problems.push('QUEUE_FILE is not set');
  if (!['file', 'github', 'jira'].includes(String(values.TASK_SOURCE || 'file').toLowerCase())) {
    problems.push('TASK_SOURCE must be file, github or jira');
  }
  return problems;
}

// Spoken text is free (local say/espeak-ng + ffmpeg), so every answer offers
// both choices right under the message: hear this one, switch voice replies on
// for every answer, or go back to text only.
export function voiceOptionButtons(values = {}, state = null) {
  return voiceReplyEnabled(values, state)
    ? [[{ text: '🔇 Text only', callback_data: 'voice-off' }]]
    : [[
        { text: '🔊 Voice reply', callback_data: 'voice-this' },
        { text: 'Voice on (text + voice)', callback_data: 'voice-on' },
      ]];
}

export function createBridge({ values, telegram, llm, git, source, state = {}, log = console.log, transcribe = transcribeVoiceFile, synthesize = synthesizeSpeech, envPath = '' }) {
  const ctx = { values, telegram, llm, git, source, state, log, runGate: runGateCommand, envPath };
  if (!state.sessions || typeof state.sessions !== 'object') state.sessions = {};
  if (!state.hermesSessions || typeof state.hermesSessions !== 'object') state.hermesSessions = {};
  if (!state.sessionSignatures || typeof state.sessionSignatures !== 'object') state.sessionSignatures = {};
  if (!state.sessionTurns || typeof state.sessionTurns !== 'object') state.sessionTurns = {};
  if (!state.sessionUsage || typeof state.sessionUsage !== 'object') state.sessionUsage = {};
  if (!Array.isArray(state.inbox)) state.inbox = [];
  if (!Array.isArray(state.outbox)) state.outbox = [];
  if (state.progress === undefined) state.progress = null;
  if (state.voiceReply === undefined) state.voiceReply = null;

  // Recent answer text per Telegram message id, so the one-tap "Voice reply"
  // button under a message can speak that exact answer without storing chat
  // text in state.json. Bounded; old buttons fall back to "voice on".
  const recentReplies = new Map();
  const noteReplyText = (messageId, text) => {
    const id = Number(messageId) || 0;
    if (!id) return;
    const body = String(text ?? '').replace(/\n\ntoday usage:[^\n]*$/, '').trim();
    recentReplies.set(id, body);
    if (recentReplies.size > 100) recentReplies.delete(recentReplies.keys().next().value);
  };
  ctx.noteReply = noteReplyText;
  ctx.voiceButtons = () => voiceOptionButtons(values, state);

  const save = async (what = 'state') => {
    try {
      await saveState(values, stateSnapshot(state));
      return true;
    } catch (error) {
      log(`could not save ${what}: ${error?.message ?? error}`);
      return false;
    }
  };

  // A reply that Telegram refuses stays in the outbox and is sent when the
  // connection comes back, instead of disappearing.
  const sendText = async (text, { chatId, replyTo = 0, buttons = null, footer = true, offerVoice = true } = {}) => {
    const raw = String(text ?? '').trim();
    if (!raw) return { ok: true };
    const clean = footer ? await withUsageFooter(values, raw, { model: ctx.llm?.codingModel || '' }) : raw;
    const to = String(chatId || values.TELEGRAM_CHAT_ID || '').trim();
    const rows = [...(Array.isArray(buttons) ? buttons : [])];
    if (offerVoice) rows.push(...voiceOptionButtons(values, state));
    const markup = rows.length ? rows : null;
    let result;
    try {
      result = await telegram.send(clean, { to, replyTo: Number(replyTo) || 0, ...(markup ? { buttons: markup } : {}) });
    } catch (error) {
      result = { ok: false, error: error?.message ?? String(error) };
    }
    if (result && result.ok !== false) noteReplyText(result?.lastId ?? result?.result?.message_id, clean);
    if (result && result.ok === false) {
      state.outbox.push({ chatId: to, replyTo: Number(replyTo) || 0, text: clean, at: Date.now() });
      state.outbox = state.outbox.slice(-20);
      log(`reply queued (${result.error || 'telegram unreachable'})`);
      await save('outbox');
    }
    return result;
  };

  // A spoken reply: when voice is on, the text everything already sends goes
  // out with a Telegram voice note made on this machine (say / espeak-ng and
  // ffmpeg). A failure is logged and never blocks or replaces the text reply.
  const speakReply = async (text, { chatId, replyTo = 0, force = false } = {}) => {
    if (!force && !voiceReplyEnabled(values, state)) return { ok: false, skipped: true };
    if (!telegram?.sendVoice) return { ok: false, error: 'telegram sendVoice is not available' };
    const said = speakableText(text);
    if (!said) return { ok: false, error: 'nothing to speak' };
    const made = await synthesize({ text: said, values });
    if (!made?.ok) {
      log(`voice reply skipped: ${made?.error || 'speech synthesis failed'}`);
      return { ok: false, error: made?.error || 'speech synthesis failed' };
    }
    try {
      const result = await telegram.sendVoice({
        filename: made.filename || 'reply.ogg',
        content: made.content,
        replyTo: Number(replyTo) || 0,
        to: String(chatId || values.TELEGRAM_CHAT_ID || '').trim(),
      });
      if (result && result.ok === false) log(`voice reply not delivered: ${result.error || 'telegram rejected it'}`);
      return result || { ok: false, error: 'no result' };
    } catch (error) {
      log(`voice reply not delivered: ${error?.message ?? error}`);
      return { ok: false, error: error?.message ?? String(error) };
    }
  };
  ctx.speakReply = speakReply;

  // A finished task reply replaces the progress bubble when Telegram can edit
  // it (no second "Finished" bubble); if the edit fails, the full reply is sent
  // as a normal message instead.
  const deliverReply = async (reply, { chatId, replyTo = 0, buttons = null, bubbleId = null, speak = true } = {}) => {
    const text = await withUsageFooter(values, reply, { model: ctx.llm?.codingModel || '' });
    if (!text) return { ok: true };
    const rows = [...(Array.isArray(buttons) ? buttons : []), ...voiceOptionButtons(values, state)];
    if (bubbleId && telegram.edit) {
      const chunks = splitForTelegram(text);
      if (chunks.length) {
        const first = await telegram
          .edit(bubbleId, chunks[0], chunks.length === 1 ? { buttons: rows } : {})
          .catch(() => null);
        if (first?.ok) {
          noteReplyText(bubbleId, reply);
          for (let i = 1; i < chunks.length; i += 1) {
            await sendText(chunks[i], {
              chatId,
              buttons: i === chunks.length - 1 ? rows : null,
              footer: false,
              offerVoice: false,
            });
          }
          if (speak) await speakReply(reply, { chatId, replyTo });
          return { ok: true, edited: true };
        }
      }
    }
    const sent = await sendText(text, { chatId, replyTo, buttons, footer: false });
    if (speak) await speakReply(reply, { chatId, replyTo });
    return sent;
  };

  const flushOutbox = async () => {
    if (!state.outbox.length) return;
    if (Number(telegram?.floodRemaining?.() ?? 0) > 0) return;
    const pending = state.outbox.splice(0, state.outbox.length);
    for (const item of pending) {
      let result;
      try {
        result = await telegram.send(item.text, { to: item.chatId || values.TELEGRAM_CHAT_ID, replyTo: item.replyTo || 0 });
      } catch (error) {
        result = { ok: false, error: error?.message ?? String(error) };
      }
      if (result && result.ok === false) state.outbox.push(item);
    }
    if (state.outbox.length) log(`${state.outbox.length} reply(ies) still queued`);
    await save('outbox');
  };

  const noteFailure = async (chatId, text) => {
    state.lastFailed = { chatId: String(chatId || ''), text: String(text ?? '').trim() };
    await save('failed');
  };
  const clearFailure = async () => {
    if (!state.lastFailed) return;
    state.lastFailed = null;
    await save('failed');
  };

  const startTyping = () => {
    if (!telegram?.typing) return () => {};
    void Promise.resolve(telegram.typing('typing')).catch(() => {});
    const timer = setInterval(() => void Promise.resolve(telegram.typing('typing')).catch(() => {}), TYPING_MS);
    timer.unref?.();
    return () => clearInterval(timer);
  };

  // Every inbound message goes through one FIFO (state.inbox, saved to disk) and
  // only one message is worked on at a time. A message that arrives while the
  // agent is busy waits its turn instead of being merged or dropped. Stop and
  // status run immediately so the chat stays reachable while work runs.
  const URGENT_KINDS = new Set(['stop', 'status']);
  const trackedWork = new Set();
  let activeItems = 0;
  let draining = false;

  const queueBusy = () => activeItems > 0 || trackedWork.size > 0 || Boolean(state.agentBusy);

  const updateForEntry = (entry) => entry.update ?? {
    update_id: Number(entry.updateId) || 0,
    message: {
      message_id: Number(entry.messageId) || 0,
      chat: { id: entry.chatId },
      text: entry.text,
    },
  };

  const trackWork = (promise) => {
    const tracked = Promise.resolve(promise)
      .catch(() => {})
      .finally(() => {
        trackedWork.delete(tracked);
        scheduleDrain();
      });
    trackedWork.add(tracked);
    return tracked;
  };

  const scheduleDrain = () => {
    if (draining) return;
    void Promise.resolve().then(drainNext);
  };

  const drainNext = () => {
    if (draining) return;
    if (!state.inbox.length || queueBusy()) return;
    const entry = state.inbox[0];
    if (!entry) return;
    draining = true;
    runEntry(entry, { replayed: true })
      .catch((error) => log(`could not handle a queued message: ${error?.message ?? error}`))
      .finally(() => {
        draining = false;
        if (!queueBusy() && state.inbox.length) scheduleDrain();
      });
  };

  const runEntry = async (entry, options = {}) => {
    activeItems += 1;
    try {
      return await processEntry(entry, options);
    } finally {
      activeItems -= 1;
    }
  };

  const finishEntry = async (entry) => {
    state.inbox = state.inbox.filter((item) => {
      if (item === entry) return false;
      const same = Number(item.updateId) === Number(entry.updateId)
        && Number(item.messageId) === Number(entry.messageId)
        && String(item.chatId ?? '') === String(entry.chatId ?? '');
      return !same;
    });
    state.seen = remember(state.seen ?? [], updateForEntry(entry));
    await save('inbox');
  };

  const botChat = () => String(values.TELEGRAM_CHAT_ID || '').trim();

  // Once a day after MODEL_SYNC_TIME, check OpenRouter's most popular model and
  // switch every bridge on this machine to it. runModelSync reads the state file
  // first, so this cheap check on the poll loop only hits the network when the
  // day's check is due.
  let lastModelSyncCheck = 0;
  const checkDailyModelSync = async () => {
    if (Date.now() - lastModelSyncCheck < 60_000) return null;
    lastModelSyncCheck = Date.now();
    // A bridge started from an .env (the real process) owns the daily check.
    // Tests and ad-hoc createBridge calls pass no envPath and stay offline.
    if (!String(envPath || '').trim()) return null;
    const queueRoot = String(values.QUEUE_REPO || '').trim() || String(values.AGENT_REPO || '').trim();
    const sync = ctx.runModelSync ?? runModelSync;
    let result;
    try {
      result = await sync({ values, envPath, queueRoot, log });
    } catch (error) {
      log(`model sync failed: ${error?.message ?? error}`);
      return null;
    }
    if (!result?.ok) {
      if (!result?.skipped) log(`model sync failed: ${result?.error ?? 'unknown error'}`);
      return result;
    }
    if (result.skipped) return result;
    if (result.changed) {
      ctx.llm?.setModels?.({ codingModel: result.model, sortModel: result.model });
      await sendText(result.message, { chatId: botChat() });
    } else {
      log(result.message);
    }
    return result;
  };

  const mediaBox = () => {
    const root = queuePaths(values).root || values.AGENT_REPO || '';
    return root ? join(root, '.gatelane', 'inbox') : '';
  };
  const mimeFor = (filename = '') => {
    const ext = String(filename).toLowerCase().split('.').pop();
    if (ext === 'png') return 'image/png';
    if (ext === 'webp') return 'image/webp';
    if (ext === 'gif') return 'image/gif';
    return 'image/jpeg';
  };

  // A photo or document the user sent is downloaded into the queue repo and, for
  // an image, attached to the session as a data URL. A file or voice note is
  // saved and its path named in the prompt, so the agent can read it.
  async function prepareInbound(message) {
    const info = { attachments: null, suffix: '', defaultText: '' };
    if (!message?.hasMedia) return info;
    const target = message.photo ?? message.document ?? message.voice;
    if (!target || !telegram?.downloadFile) {
      info.defaultText = 'The user sent an attachment, but this bridge cannot download it.';
      return info;
    }
    let downloaded;
    try {
      downloaded = await telegram.downloadFile(target.fileId);
    } catch (error) {
      downloaded = { ok: false, error: error?.message ?? String(error) };
    }
    if (!downloaded?.ok) {
      info.defaultText = 'The user sent an attachment, but I could not download it.';
      return info;
    }
    const original = message.photo
      ? 'photo.jpg'
      : message.document?.filename || (message.voice ? 'voice.ogg' : 'file');
    const safe = String(original).replace(/[^A-Za-z0-9._-]+/g, '_').slice(-80) || 'file';
    let savedPath = '';
    const dir = mediaBox();
    if (dir) {
      try {
        await mkdir(dir, { recursive: true });
        savedPath = join(dir, `${message.id}-${safe}`);
        await writeFile(savedPath, downloaded.content);
      } catch {
        savedPath = '';
      }
    }
    if (message.photo) {
      const mime = mimeFor(downloaded.filename || 'photo.jpg');
      info.attachments = {
        userImages: [`data:${mime};base64,${Buffer.from(downloaded.content).toString('base64')}`],
      };
      if (savedPath) info.suffix = `\n\nThe user attached an image, saved at ${savedPath}.`;
      info.defaultText = 'Please look at the attached image.';
    } else if (message.voice) {
      // Voice notes are transcribed locally with whisper.cpp, so a short
      // "start the next task" can be a command without any external API call.
      let transcript = '';
      let why = '';
      if (savedPath) {
        let heard;
        try {
          heard = await transcribe({
            filePath: savedPath,
            values,
            log: (line) => log(line),
          });
        } catch (error) {
          heard = { ok: false, error: error?.message ?? String(error) };
        }
        if (heard?.ok && heard.text) transcript = heard.text;
        else why = heard?.error || 'no speech detected';
      } else {
        why = 'the file could not be saved';
      }
      if (transcript) {
        const command = voiceCommand(transcript);
        const caption = String(message.text ?? '').trim();
        if (caption) {
          info.suffix = `\n\n[Voice note transcript] ${transcript}`;
          info.defaultText = '';
        } else {
          info.suffix = '';
          info.defaultText = command || transcript;
        }
      } else {
        const reason = why ? ` (${why})` : '';
        info.suffix = savedPath
          ? `\n\nThe user sent a voice note, saved at ${savedPath}. Automatic transcription is not available${reason}; ask for the text or inspect it with a tool if needed.`
          : `\n\nThe user sent a voice note; automatic transcription is not available${reason}.`;
        info.defaultText = savedPath
          ? `The user sent a voice note, saved at ${savedPath}, but I could not transcribe it${reason}. Ask them to type it.`
          : `The user sent a voice note that I cannot transcribe automatically${reason}. Ask them to type it.`;
      }
    } else {
      info.suffix = savedPath
        ? `\n\nThe user attached a file, saved at ${savedPath}. Read or extract its text if it is relevant.`
        : '\n\nThe user sent an attachment.';
      info.defaultText = 'Please read the attached file.';
    }
    return info;
  }

  async function handle(text, { chatId, messageId = 0, replyTo = 0, attachments = null } = {}) {
    ctx.chatId = String(chatId || values.TELEGRAM_CHAT_ID || '').trim();
    ctx.messageId = Number(messageId) || 0;
    ctx.replyTo = Number(replyTo || messageId) || 0;
    ctx.attachments = attachments;
    const result = await handleCommand({ text, ctx });
    if (typeof result?.follow === 'function') {
      const stopTyping = startTyping();
      const work = Promise.resolve(result.follow())
        .then(async (more) => {
          if (more) await sendText(more, { chatId: ctx.chatId });
          await clearFailure();
        })
        .catch(async (error) => {
          log(`command failed: ${error?.message ?? error}`);
          if (!/^\/?retry$/i.test(String(text ?? '').trim())) await noteFailure(ctx.chatId, text);
          return sendText('That failed. Please try again.', {
            chatId: ctx.chatId,
            buttons: replyButtons('That failed'),
          });
        })
        .finally(() => stopTyping());
      trackWork(work);
    }
    return result?.reply ?? '';
  }

  // Run one queued update. This is the old dispatch body, now called by the
  // queue one message at a time instead of directly by the poll loop.
  let bridgeApi = null;
  async function processEntry(entry, { fromCallback = false, urgent = false } = {}) {
    void urgent;
    const update = updateForEntry(entry);
    const message = readMessage(update) ?? {
      id: Number(entry.messageId) || 0,
      chatId: String(entry.chatId ?? ''),
      text: String(entry.text ?? ''),
      hasMedia: Boolean(entry.hasMedia),
      replyTo: 0,
    };
    const finishInbox = async () => finishEntry(entry);
    let text = String(message.text ?? '').trim();
    let attachments = null;
    if (message.hasMedia) {
      const inbound = await prepareInbound(message);
      attachments = inbound.attachments;
      text = `${text}${inbound.suffix}`.trim() || inbound.defaultText;
    }
    if (!text) {
      await finishInbox();
      return false;
    }
    if (telegram.react && message.id) void Promise.resolve(telegram.react(message.id, '👀')).catch(() => {});
    const kind = parseCommand(text).kind;
    const chatId = message.chatId;
    const messageId = message.id;
    // When the user replies to a message, answer under that message so the
    // original is quoted; otherwise answer under the message itself.
    const target = Number(message.replyTo) || messageId;
    const opts = { chatId, messageId, replyTo: target, attachments };
    // While an agent is working, its status bubble follows the newest user
    // message instead of staying on the older one above it. Editing a message
    // does not move it in the chat, so a fresh bubble is posted under this
    // message and the old one is turned into a pointer. Updates keep going
    // there until the run completes or asks for the user.
    const moveStatus = () => {
      const live = ctx.activeProgress;
      if (!live || typeof live.retarget !== 'function') return;
      if (!state.agentBusy && !state.running && !state.progress) return;
      void Promise.resolve(live.retarget(messageId)).catch(() => {});
    };

    if (LONG_RUNNING.has(kind)) {
      await sendText(ackText(text), { chatId, replyTo: target });
      await finishInbox();
      const startedAt = Date.now();
      const heartbeatMs = heartbeatIntervalMs(values);
      const heartbeat = heartbeatMs > 0
        ? setInterval(() => {
            const minutes = Math.max(1, Math.round((Date.now() - startedAt) / 60_000));
            const live = ctx.activeProgress;
            const detail = typeof live?.summary === 'function' ? String(live.summary() ?? '').trim() : '';
            const head = `Still working: ${clipText(text, 40)} (${minutes} min in).`;
            void sendText(detail ? `${head}\n${detail}` : head, { chatId });
          }, heartbeatMs)
        : null;
      heartbeat?.unref?.();
      ctx.taskBubble = null;
      const work = Promise.resolve()
        .then(() => bridgeApi.handle(text, opts))
        .then(async (reply) => {
          if (!reply) return null;
          const bubbleId = ctx.taskBubble;
          ctx.taskBubble = null;
          return deliverReply(reply, {
            chatId,
            replyTo: target,
            buttons: replyButtons(reply, kind),
            bubbleId,
          });
        })
        .then(() => {
          if (!fromCallback) moveStatus();
          return null;
        })
        .catch(async (error) => {
          log(`command failed: ${error?.message ?? error}`);
          ctx.taskBubble = null;
          await noteFailure(chatId, text);
          return sendText('That failed. Please try again.', { chatId, buttons: replyButtons('That failed') });
        })
        .finally(async () => {
          if (heartbeat) clearInterval(heartbeat);
          if (telegram.react) void Promise.resolve(telegram.react(messageId, '✅')).catch(() => {});
        });
      trackWork(work);
      return true;
    }

    if (SLOW_COMMANDS.has(kind)) {
      const work = Promise.resolve()
        .then(() => bridgeApi.handle(text, opts))
        .then(async (reply) => {
          const sent = reply
            ? await sendText(reply, { chatId, replyTo: target, buttons: replyButtons(reply, kind) })
            : null;
          if (!fromCallback) moveStatus();
          return sent;
        })
        .catch(async (error) => {
          log(`command failed: ${error?.message ?? error}`);
          await noteFailure(chatId, text);
          return sendText('That failed. Please try again.', {
            chatId,
            buttons: replyButtons('That failed'),
          });
        })
        .finally(() => finishInbox());
      trackWork(work);
      return true;
    }

    try {
      const reply = await bridgeApi.handle(text, opts);
      if (reply) await sendText(reply, { chatId, replyTo: target, buttons: replyButtons(reply, kind) });
      if (!fromCallback) moveStatus();
    } catch (error) {
      log(`command failed: ${error?.message ?? error}`);
      await noteFailure(chatId, text);
      await sendText('That failed. Please try again.', { chatId, buttons: replyButtons('That failed') });
    }
    await finishInbox();
    return true;
  }

  bridgeApi = {
    ctx,
    values,
    handle,
    state,
    sendText,
    speakReply,
    flushOutbox,

    // Turn one update into work. `true` means it was a real command or message.
    // A task run or a slow model command starts in the background, so the poll
    // loop is free for `stop` and for the next message.
    async dispatchUpdate(update, { replayed = false, fromCallback = false } = {}) {
      if (!fromCallback) {
        const cb = readCallback(update);
        if (cb) {
          if (cb.chatId !== botChat()) return false;
          if (telegram.answerCallback) void Promise.resolve(telegram.answerCallback(cb.id, '')).catch(() => {});
          if (cb.data === 'voice-this') {
            const said = recentReplies.get(Number(cb.messageId)) || '';
            if (!said) {
              return sendText(
                'I can no longer read that message aloud. Tap "Voice on" under a new answer, or say "voice on", to get voice notes with every reply.',
                { chatId: cb.chatId, replyTo: cb.messageId },
              );
            }
            const voice = await speakReply(said, { chatId: cb.chatId, replyTo: cb.messageId, force: true });
            if (voice?.ok) return true;
            log(`voice note failed: ${voice?.error || 'speech synthesis failed'}`);
            return sendText('Could not send a voice note.', {
              chatId: cb.chatId,
              replyTo: cb.messageId,
            });
          }
          const text = callbackCommand(cb.data);
          if (!text) return false;
          return this.dispatchUpdate(
            {
              update_id: Number(update.update_id ?? cb.messageId ?? 0) || Date.now(),
              message: { message_id: cb.messageId, chat: { id: cb.chatId }, text },
            },
            { replayed, fromCallback: true },
          );
        }
      }
      const message = readMessage(update);
      if (!message) return false;
      if (message.chatId !== botChat()) {
        log(`ignored a message from chat ${message.chatId}`);
        state.seen = remember(state.seen ?? [], update);
        return false;
      }
      const updateId = Number(update.update_id ?? message.id) || 0;
      if (!replayed && alreadyHandled(state.seen ?? [], update)) {
        log(`skipped a message already handled: ${(message.text || '(media)').slice(0, 40)}`);
        return false;
      }
      const isThis = (item) => item && Number(item.updateId) === updateId && Number(item.messageId) === message.id;
      const existing = state.inbox.find(isThis);
      if (!replayed && existing) {
        log(`skipped a message already queued: ${(message.text || '(media)').slice(0, 40)}`);
        return false;
      }
      if (replayed && !existing && alreadyHandled(state.seen ?? [], update)) return false;
      // Stop and status don't wait behind a running turn: the chat must stay
      // reachable while work runs. Every other message takes its place in the
      // durable FIFO, even if it arrived in the same poll as another.
      if (!message.hasMedia && URGENT_KINDS.has(parseCommand(message.text).kind)) {
        const urgentEntry = {
          updateId,
          messageId: message.id,
          chatId: message.chatId,
          text: message.text,
          update,
        };
        return runEntry(urgentEntry, { fromCallback, replayed, urgent: true });
      }
      let entry = existing;
      if (!entry) {
        entry = {
          updateId,
          messageId: message.id,
          chatId: message.chatId,
          text: message.text,
          ...(message.hasMedia ? { hasMedia: true } : {}),
          update,
        };
        state.inbox.push(entry);
        if (!(await save('inbox'))) {
          state.inbox = state.inbox.filter((item) => item !== entry);
          throw new Error('could not save the queued message');
        }
      }
      const position = state.inbox.indexOf(entry);
      if (queueBusy() || draining || position > 0) {
        if (!replayed) {
          // Keep the live status under the newest message even while this
          // message waits its turn in the queue.
          const live = ctx.activeProgress;
          if (
            live && typeof live.retarget === 'function'
            && (state.agentBusy || state.running || state.progress)
          ) {
            void Promise.resolve(live.retarget(message.id)).catch(() => {});
          }
          await sendText('Queued.', { chatId: message.chatId, replyTo: Number(message.replyTo) || message.id });
        }
        return true;
      }
      return runEntry(entry, { fromCallback, replayed });
    },

    // One poll. `handled` is how many messages were acted on. `ok: false` means
    // Telegram could not be reached; the run loop waits and tries again.
    async poll({ timeoutSeconds = 25, signal } = {}) {
      const fetched = await telegram.updates({ offset: state.offset ?? 0, timeoutSeconds, signal });
      if (!fetched.ok) {
        log(`telegram: ${fetched.error}`);
        return {
          ok: false,
          handled: 0,
          error: fetched.error || 'telegram unreachable',
          conflict: Boolean(fetched.conflict),
          retryAfter: Number(fetched.retryAfter) || 0,
        };
      }
      let handled = 0;
      let failed = false;
      for (const update of fetched.updates) {
        try {
          if (await this.dispatchUpdate(update)) handled += 1;
        } catch (error) {
          failed = true;
          log(`could not handle an update: ${error?.message ?? error}`);
          break;
        }
      }
      // Only move the Telegram offset past the batch once every update in it
      // is safely in the durable inbox or already handled. If a dispatch threw
      // (for example the disk save failed), leave the offset where it was so
      // the next poll fetches the same batch again; the ones already queued or
      // seen are skipped by dedupe, so nothing is lost and nothing runs twice.
      if (!failed) {
        state.offset = fetched.offset;
        await save('state');
      }
      return { ok: true, handled };
    },

    // Wait on the chat. Telegram holds each request open until you send a
    // message, then the reply goes back to the same chat. A dropped network
    // waits and listens again; there is no timer that wakes up to do work.
    async run({ pollSeconds = 25, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), shouldStop = () => false } = {}) {
      const pulled = pullQueueRepo(values);
      if (pulled.pulled) log(pulled.updated ? `queue updated from ${pulled.branch}` : `queue is current on ${pulled.branch}`);
      else if (!pulled.ok) log(`queue was not pulled: ${pulled.error}`);
      try {
        for (const repo of syncWorkRepos(values).repos) {
          const line = syncNote(repo);
          if (line) log(line);
        }
      } catch (error) {
        log(`repos were not fetched: ${error?.message ?? error}`);
      }
      const saved = await readState(values);
      state.offset = saved.offset || state.offset || 0;
      state.seen = saved.seen ?? [];
      state.chat = saved.chat ?? state.chat ?? [];
      state.sessions = saved.sessions ?? state.sessions ?? {};
      state.hermesSessions = saved.hermesSessions ?? state.hermesSessions ?? {};
      state.sessionSignatures = saved.sessionSignatures ?? state.sessionSignatures ?? {};
      state.sessionTurns = saved.sessionTurns ?? state.sessionTurns ?? {};
      state.sessionUsage = saved.sessionUsage ?? state.sessionUsage ?? {};
      state.taskUsage = saved.taskUsage ?? state.taskUsage ?? null;
      state.inbox = saved.inbox ?? state.inbox ?? [];
      state.outbox = saved.outbox ?? state.outbox ?? [];
      state.lastResume = saved.lastResume ?? state.lastResume ?? null;
      state.lastFailed = saved.lastFailed ?? state.lastFailed ?? null;
      state.active = saved.active ?? null;
      state.progress = saved.progress ?? state.progress ?? null;
      state.cleanStop = saved.cleanStop ?? state.cleanStop ?? false;
      state.voiceReply = typeof saved.voiceReply === 'boolean' ? saved.voiceReply : state.voiceReply;
      const leftover = saved.inbox ?? [];
      if (state.offset) log(`resuming at update ${state.offset}`);
      await this.publishCommands();
      // Resume work that was already running before messages that were waiting
      // behind it, then replay the durable queue in order.
      await this.resumeUnfinished();
      for (const record of leftover) {
        const update = record.update ?? {
          update_id: record.updateId,
          message: { message_id: record.messageId, chat: { id: record.chatId }, text: record.text },
        };
        try {
          await this.dispatchUpdate(update, { replayed: true });
        } catch (error) {
          log(`could not replay a queued message: ${error?.message ?? error}`);
        }
      }
      if (leftover.length) await save('inbox');
      scheduleDrain();
      await flushOutbox();
      let failures = 0;
      for (;;) {
        if (shouldStop()) return;
        try {
          await checkDailyModelSync();
          const result = await this.poll({ timeoutSeconds: pollSeconds });
          if (!result.ok) {
            failures += 1;
            let wait = retryDelayMs(failures);
            if (result.retryAfter > 0) wait = Math.min(30_000, Math.max(wait, result.retryAfter * 1000));
            if (result.conflict) log('another process is polling this bot token; waiting');
            log(`telegram unreachable (${result.error}); retrying in ${Math.round(wait / 1000)}s`);
            await sleep(wait);
            continue;
          }
          if (failures > 0) {
            log('telegram reconnected');
            failures = 0;
            await this.publishCommands();
            if (dropStaleHub(ctx)) log('hub socket was dead; it will reconnect on the next turn');
          }
          if (state.outbox.length) await flushOutbox();
        } catch (error) {
          failures += 1;
          const wait = retryDelayMs(failures);
          log(`poll failed (${error?.message ?? error}); retrying in ${Math.round(wait / 1000)}s`);
          await sleep(wait);
        }
      }
    },

    // Once, when the process comes up. An in-progress task, or a turn that was
    // still running, is handed to the model. The poll keeps going while it works.
    async resumeUnfinished() {
      let pending = null;
      try {
        pending = await unfinishedOnRestart(ctx);
      } catch (error) {
        log(`could not look for an unfinished task: ${error?.message ?? error}`);
        return;
      }
      const cleanStop = Boolean(state.cleanStop);
      state.cleanStop = false;
      if (!pending) {
        if (cleanStop) await save('state');
        return;
      }
      const fingerprint = `${pending.chatId}|${pending.lastRequest}|${(pending.tasks ?? []).join('|')}`.slice(0, 2000);
      const cooldownMin = Number(String(values.RESUME_COOLDOWN_MINUTES ?? '180').trim());
      const cooldownMs = Number.isFinite(cooldownMin) && cooldownMin >= 0 ? cooldownMin * 60_000 : 180 * 60_000;
      // A deliberate restart (SIGTERM/SIGINT/service stop) runs the unfinished
      // work again even inside the cooldown: long tasks would otherwise be
      // dropped and start over with no state. The cooldown still stops a crash
      // loop that never shut down cleanly.
      if (cooldownMs > 0 && !cleanStop && state.lastResume?.fingerprint === fingerprint) {
        const age = Date.now() - Number(state.lastResume.at || 0);
        if (age < cooldownMs) {
          log(`skipping resume: the same unfinished work was resumed ${Math.max(1, Math.round(age / 60000))} min ago`);
          await save('state');
          return;
        }
      }
      state.lastResume = { fingerprint, at: Date.now() };
      await save('resume');
      ctx.chatId = pending.chatId || String(values.TELEGRAM_CHAT_ID || '').trim();
      const prompt = resumePrompt(pending);
      const chatId = String(ctx.chatId || '').trim();
      const savedProgress = state.progress && (!state.progress.chatId || state.progress.chatId === chatId)
        ? state.progress
        : null;
      log(`resuming unfinished work: ${clipText(pending.lastRequest || pending.tasks?.[0] || 'the open task', 80)}`);
      await sendText('Back up. Looking at the unfinished task.');
      let result;
      try {
        result = await (ctx.startTurn ?? runOneOff)({ ctx, text: prompt, resuming: true, progress: savedProgress });
      } catch (error) {
        log(`could not resume: ${error?.message ?? error}`);
        await sendText('Could not resume the unfinished task.');
        return;
      }
      if (typeof result?.follow === 'function') {
        const work = Promise.resolve(result.follow())
          .then((more) => (more ? sendText(more) : null))
          .catch((error) => {
            log(`command failed: ${error?.message ?? error}`);
            return sendText('That failed. Please try again.');
          });
        trackWork(work);
        return;
      }
      if (result?.reply) await sendText(result.reply);
    },

    async publishCommands() {
      if (!telegram.setCommands) return;
      const registered = await telegram.setCommands(BOT_COMMANDS);
      if (!registered?.ok) log(`command menu: ${registered?.error ?? 'not published'}`);
    },
  };
  return bridgeApi;
}

// Ctrl-C or a service stop should not look like a crash in the chat, and the
// in-memory running marker should not survive into the queue file.
export function installShutdown({ bridge, telegram, exit = (code) => process.exit(code), log = console.log, lockPath = '', hermesLockPath = '' } = {}) {
  let stopping = false;
  const stop = async (signal) => {
    if (stopping) return;
    stopping = true;
    log(`received ${signal}, shutting down`);
    if (signal !== 'license') {
      try {
        await telegram?.send(`Going down (${signal}). Nothing is lost: reply "status" when I am back.`);
      } catch {
        // the chat is unreachable; the log still has the reason
      }
    }
    if (bridge?.state) {
      // Set before the agent is killed, so its cleanup leaves the unfinished
      // turn on disk for the next start.
      bridge.state.stopping = true;
      bridge.state.cleanStop = true;
      bridge.state.running = '';
      try {
        bridge.state.childKill?.();
      } catch {
        // the agent was already gone
      }
      bridge.state.childKill = null;
      await saveState(bridge.values ?? {}, stateSnapshot(bridge.state)).catch(() => {});
    }
    await releaseBotLock(lockPath);
    await releaseHermesBotLock(hermesLockPath);
    exit(0);
  };
  process.once('SIGINT', () => void stop('SIGINT'));
  process.once('SIGTERM', () => void stop('SIGTERM'));
  return stop;
}

export async function main() {
  const loaded = await loadEnvFile();
  if (!loaded.ok) {
    console.error(loaded.error);
    process.exitCode = 1;
    return;
  }
  const values = loaded.values;
  const hermesLock = await acquireHermesBotLock({
    token: values.TELEGRAM_BOT_TOKEN,
    profileHome: bridgeHermesHome(values, homedir()),
    profileName: bridgeProfileName(values),
  });
  process.once('exit', () => {
    releaseHermesBotLockSync(hermesLock.path, { readSync: readFileSync, unlinkSync });
  });
  const seatDir = seatDirectory();
  const seatClaim = !process.env.GATELANE_ENV;
  const seat = await assertExtraSeat({
    token: loaded.values.TELEGRAM_BOT_TOKEN,
    seatDir,
    claim: seatClaim,
  });
  if (!seat.ok) {
    console.error(seat.error);
    // A missing seat stays down. A silence is a crash, so the service tries again.
    process.exitCode = seat.reason === 'unreachable' ? 1 : 0;
    return;
  }
  await recordLicenseOk(seatDir);
  const problems = problemsWith(values);
  if (problems.length) {
    console.error(`Cannot start:\n- ${problems.join('\n- ')}\n\nRun make wizard.`);
    process.exitCode = 1;
    return;
  }
  if (agentBackend(values) === 'hermes') {
    // Every bridge runs Hermes in its own profile so crons made here stay here.
    const profile = ensureBridgeHermesProfile(values, { log: (line) => console.log(line) });
    if (!profile.ok) console.error(`Hermes profile: ${profile.error}`);
    if (process.env.GATELANE_SERVICE === '1') {
      const ticker = ensureCronTicker({ root: ROOT, log: (line) => console.log(line) });
      if (!ticker.ok) console.error(`Cron ticker: ${ticker.error}`);
    }
  }

  let lock = await acquireBotLock({ dir: gatelaneHome(), token: values.TELEGRAM_BOT_TOKEN });
  for (let wait = 0; !lock.ok && wait < 4; wait += 1) {
    // A service restart can briefly overlap the old process shutting down; give
    // the old pid a few seconds to release its lock before refusing to start.
    await new Promise((resolve) => setTimeout(resolve, 1500));
    lock = await acquireBotLock({ dir: gatelaneHome(), token: values.TELEGRAM_BOT_TOKEN });
  }
  if (!lock.ok) {
    console.error(lock.error);
    process.exitCode = 1;
    return;
  }

  const built = createSource(values);
  if (!built.ok) {
    await releaseBotLock(lock.path);
    console.error(built.error);
    process.exitCode = 1;
    return;
  }

  const bridge = createBridge({
    values,
    envPath: loaded.path || '',
    telegram: createTelegram({ token: values.TELEGRAM_BOT_TOKEN, chatId: values.TELEGRAM_CHAT_ID }),
    llm: createLlm({
      mode: values.MODEL_ORDER || 'openrouter',
      apiKey: values.OPENROUTER_API_KEY || '',
      codingModel: values.OPENROUTER_CODING_MODEL || '',
      sortModel: values.OPENROUTER_SORT_MODEL || values.OPENROUTER_CODING_MODEL || '',
      localBaseUrl: values.LOCAL_LLM_BASE_URL || '',
      localModel: values.LOCAL_LLM_MODEL || '',
      // A provider that just failed is skipped while it cools down.
      router: routerFor(values),
      health: await readHealth(values),
    }),
    git: createWorkspaceGit({ values }),
    source: built.source,
    log: (line) => console.log(`${new Date().toISOString()} ${line}`),
  });
  bridge.ctx.enforceServerCap = true;

  const log = (line) => console.log(`${new Date().toISOString()} ${line}`);
  log(
    `model ${values.CLINE_MODEL || values.OPENROUTER_CODING_MODEL || values.LOCAL_LLM_MODEL || '(not set)'} · reasoning ${reasoningEffort(values)} · session rotates after ${sessionMaxTurns(values) || 'no'} turns`,
  );
  if (agentBackend(values) === 'hermes') {
    log(`agent hermes (${agentCommand(values)})`);
  } else {
    const cliCap = await applyCliMaxTokens({
      provider: values.CLINE_PROVIDER || 'openrouter',
      maxTokens: cliMaxOutputTokens(values),
    });
    if (cliCap.changed) {
      log(`cline cli output cap set to ${cliMaxOutputTokens(values)} tokens per call (${cliCap.path})`);
    } else if (!cliCap.ok) {
      log(`could not set the cline cli output cap: ${cliCap.error}`);
    }
  }
  const stop = installShutdown({ bridge, telegram: bridge.ctx.telegram, log, lockPath: lock.path, hermesLockPath: hermesLock.path });
  const stopChecking = scheduleLicenseCheck({
    check: () => renewSeat({
      token: values.TELEGRAM_BOT_TOKEN,
      seatDir,
      claim: seatClaim,
    }),
    onStop: async (result) => {
      const message = licenseStopMessage(result);
      log(message);
      await Promise.race([
        bridge.ctx.telegram.send(message).catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, 5000)),
      ]);
      stopChecking();
      await stop('license');
    },
  });
  const hello = await bridge.ctx.telegram.send('Gatelane online. Tap / or send help to see the commands.');
  if (!hello?.ok) log(`could not reach Telegram yet (${hello?.error ?? 'unknown'}); retrying`);
  await bridge.run();
}

// The ack is a preview. A multi-line add used to be cut at 60 characters, so the
// chat showed the first task and dropped the rest of the list.
export function clipText(text, max = 60) {
  const value = String(text ?? '').trim();
  if (value.length <= max) return value;
  const line = value.indexOf('\n');
  if (line >= 0 && line <= max) return `${value.slice(0, line).trimEnd()}…`;
  return `${value.slice(0, max).trimEnd()}…`;
}

export function ackText(text) {
  return `On it: ${clipText(text, 60)}`;
}

// Inline-button data mapped to the same words the chat accepts. Anything else
// is passed through as text, still only from the allowed chat.
const CALLBACK_COMMANDS = {
  'start-next': 'start next',
  'voice-on': 'voice on',
  'voice-off': 'voice off',
  ship: 'ship it',
  stop: 'stop',
  status: 'status',
  diff: 'diff',
  logs: 'logs',
  proof: 'proof',
  usage: 'usage',
  approved: 'approved',
  retry: 'retry',
  'rework-tests': 'rework fix the failing checks and re-run the gate',
  'rework-review': 'rework review the diff for bugs and edge cases, then re-run the gate',
  'rework-simplify': 'rework simplify the diff and re-run the gate',
};
export function callbackCommand(data) {
  const clean = String(data ?? '').trim();
  if (!clean) return '';
  const numbered = /^start:(\d+)$/.exec(clean);
  if (numbered) return `start ${numbered[1]}`;
  return CALLBACK_COMMANDS[clean] ?? '';
}

const reworkButtons = [
  [
    { text: 'Rework tests', callback_data: 'rework-tests' },
    { text: 'Rework review', callback_data: 'rework-review' },
  ],
  [{ text: 'Rework simplify', callback_data: 'rework-simplify' }],
];

// One-tap follow-ups for the actions that come next, instead of making the user
// type the command. Rework presets cover the common review/fix loops; a custom
// note is still a typed `rework <note>`.
export function replyButtons(reply, kind) {
  const text = String(reply ?? '');
  if (/^That failed/.test(text)) {
    return [[{ text: 'Retry', callback_data: 'retry' }, { text: 'Status', callback_data: 'status' }]];
  }
  if (kind === 'start' || kind === 'rework') {
    if (/^Finished/.test(text)) {
      return [
        [
          { text: 'Ship it', callback_data: 'ship' },
          { text: 'Diff', callback_data: 'diff' },
          { text: 'Proof', callback_data: 'proof' },
        ],
        ...reworkButtons,
        [{ text: 'Status', callback_data: 'status' }],
      ];
    }
    if (/^Stopped/.test(text)) {
      return [
        ...reworkButtons,
        [
          { text: 'Status', callback_data: 'status' },
          { text: 'Logs', callback_data: 'logs' },
        ],
      ];
    }
    if (/^Not starting/.test(text)) {
      return [
        [
          { text: 'Status', callback_data: 'status' },
          { text: 'Logs', callback_data: 'logs' },
        ],
      ];
    }
  }
  if (kind === 'status') {
    return [
      [
        { text: 'Start next', callback_data: 'start-next' },
        { text: 'Stop', callback_data: 'stop' },
      ],
      [
        { text: 'Approved', callback_data: 'approved' },
        { text: 'Usage', callback_data: 'usage' },
      ],
    ];
  }
  if (kind === 'approved') {
    const numbers = [...text.matchAll(/^(\d+)\.\s+/gm)].map((match) => match[1]).slice(0, 3);
    const rows = [];
    if (numbers.length) {
      rows.push(numbers.map((n) => ({ text: `Start ${n}`, callback_data: `start:${n}` })));
    }
    rows.push([
      { text: 'Start next', callback_data: 'start-next' },
      { text: 'Status', callback_data: 'status' },
    ]);
    return rows;
  }
  if (kind === 'usage') {
    return [
      [{ text: 'Status', callback_data: 'status' }],
      [{ text: 'Stop', callback_data: 'stop' }],
    ];
  }
  if (kind === 'logs') {
    return [[{ text: 'Status', callback_data: 'status' }, { text: 'Retry', callback_data: 'retry' }]];
  }
  if (kind === 'ship') {
    if (/^Shipped/.test(text)) {
      return [
        [
          { text: 'Start next', callback_data: 'start-next' },
          { text: 'Status', callback_data: 'status' },
        ],
      ];
    }
    if (/^Not shipping/.test(text)) {
      return [[{ text: 'Diff', callback_data: 'diff' }, { text: 'Status', callback_data: 'status' }]];
    }
  }
  if (kind === 'diff') {
    return [[{ text: 'Ship it', callback_data: 'ship' }, { text: 'Status', callback_data: 'status' }]];
  }
  return null;
}

// Back off after a dropped network, then try Telegram again. Caps at 15s: a
// long outage should not make a recovered link wait a full minute.
export function retryDelayMs(failures) {
  const n = Math.max(1, Number(failures) || 1);
  return Math.min(15_000, 1000 * 2 ** Math.min(n - 1, 4));
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
  main().catch((error) => {
    console.error(`bridge failed: ${error?.stack ?? error}`);
    process.exitCode = 1;
  });
}
