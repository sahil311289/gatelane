#!/usr/bin/env node
// The process: load .env, build the pieces, and wait on Telegram. A message in
// the chat is handled as soon as it arrives, and the reply is sent back to that
// chat. A restart resumes an unfinished task. Nothing else runs on a clock.

import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { parseEnv } from './env.mjs';
import { assertExtraSeat, licenseStopMessage, recordLicenseOk, renewSeat, scheduleLicenseCheck, seatDirectory } from './license.mjs';
import { pullQueueRepo, syncNote } from './git.mjs';
import { createWorkspaceGit, syncWorkRepos } from './workspace.mjs';
import { handleCommand, queuePaths } from './handlers.mjs';
import { createLlm } from './llm.mjs';
import { readHealth, routerFor } from './router.mjs';
import { dropStaleHub, resumePrompt, runGateCommand, runOneOff, sessionMaxTurns, unfinishedOnRestart } from './runs.mjs';
import { reasoningEffort } from './reasoning.mjs';
import { createSource } from './sources/index.mjs';
import { createTelegram, readCallback, readMessage } from './telegram.mjs';
import { BOT_COMMANDS, parseCommand } from './commands.mjs';
import { alreadyHandled, readState, remember, saveState, stateSnapshot } from './state.mjs';
import { CHAT_ID_RE } from './validate.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

// Commands that run the agent: they must not block the poll loop.
const LONG_RUNNING = new Set(['start', 'rework']);
// Commands that may call a model (or do a lot of reading) run off the poll loop
// so the next message is still fetched while they work.
const SLOW_COMMANDS = new Set(['approved', 'sort']);
// How often a typing indicator is refreshed. Telegram expires it after ~5s.
const TYPING_MS = 4500;

// How often a long run says it is still alive. 0 turns it off.
const HEARTBEAT_MS = Number(process.env.HEARTBEAT_MINUTES ?? 5) * 60_000;

export function loadValues(text) {
  return parseEnv(text).values;
}

export async function loadEnvFile(path = process.env.GATELANE_ENV || join(ROOT, '.env')) {
  if (!existsSync(path)) return { ok: false, error: `${path} is missing; run make wizard` };
  return { ok: true, values: loadValues(await readFile(path, 'utf8')) };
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

export function createBridge({ values, telegram, llm, git, source, state = {}, log = console.log }) {
  const ctx = { values, telegram, llm, git, source, state, log, runGate: runGateCommand };
  if (!state.sessions || typeof state.sessions !== 'object') state.sessions = {};
  if (!state.sessionSignatures || typeof state.sessionSignatures !== 'object') state.sessionSignatures = {};
  if (!state.sessionTurns || typeof state.sessionTurns !== 'object') state.sessionTurns = {};
  if (!state.sessionUsage || typeof state.sessionUsage !== 'object') state.sessionUsage = {};
  if (!Array.isArray(state.inbox)) state.inbox = [];
  if (!Array.isArray(state.outbox)) state.outbox = [];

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
  const sendText = async (text, { chatId, replyTo = 0, buttons = null } = {}) => {
    const clean = String(text ?? '').trim();
    if (!clean) return { ok: true };
    const to = String(chatId || values.TELEGRAM_CHAT_ID || '').trim();
    let result;
    try {
      result = await telegram.send(clean, { to, replyTo: Number(replyTo) || 0, ...(buttons ? { buttons } : {}) });
    } catch (error) {
      result = { ok: false, error: error?.message ?? String(error) };
    }
    if (result && result.ok === false) {
      state.outbox.push({ chatId: to, replyTo: Number(replyTo) || 0, text: clean.slice(0, 30_000), at: Date.now() });
      state.outbox = state.outbox.slice(-20);
      log(`reply queued (${result.error || 'telegram unreachable'})`);
      await save('outbox');
    }
    return result;
  };

  const flushOutbox = async () => {
    if (!state.outbox.length) return;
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

  const startTyping = () => {
    if (!telegram?.typing) return () => {};
    void Promise.resolve(telegram.typing('typing')).catch(() => {});
    const timer = setInterval(() => void Promise.resolve(telegram.typing('typing')).catch(() => {}), TYPING_MS);
    timer.unref?.();
    return () => clearInterval(timer);
  };

  const botChat = () => String(values.TELEGRAM_CHAT_ID || '').trim();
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
      info.defaultText = `The user sent an attachment, but I could not download it (${downloaded?.error ?? 'unknown error'}).`;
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
    } else {
      info.suffix = savedPath
        ? `\n\nThe user attached a file, saved at ${savedPath}. Read it if it is relevant.`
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
      void Promise.resolve(result.follow())
        .then((more) => (more ? sendText(more, { chatId: ctx.chatId }) : null))
        .catch((error) => sendText(`That failed: ${error?.message ?? error}`, { chatId: ctx.chatId }))
        .finally(() => stopTyping());
    }
    return result?.reply ?? '';
  }

  return {
    ctx,
    values,
    handle,
    state,
    sendText,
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
          const text = callbackCommand(cb.data);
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
      if (!state.inbox.some(isThis)) {
        state.inbox.push({
          updateId,
          messageId: message.id,
          chatId: message.chatId,
          text: message.text,
          ...(message.hasMedia ? { hasMedia: true } : {}),
          update,
        });
        state.inbox = state.inbox.slice(-50);
      }
      const finishInbox = async () => {
        state.inbox = state.inbox.filter((item) => !isThis(item));
        state.seen = remember(state.seen ?? [], update);
        await save('inbox');
      };

      let text = message.text;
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
      const opts = { chatId, messageId, replyTo: messageId, attachments };

      if (LONG_RUNNING.has(kind)) {
        await sendText(ackText(text), { chatId, replyTo: messageId });
        await finishInbox();
        const startedAt = Date.now();
        const heartbeat = HEARTBEAT_MS > 0
          ? setInterval(() => {
              const minutes = Math.max(1, Math.round((Date.now() - startedAt) / 60_000));
              void sendText(`Still working: ${clipText(text, 40)} (${minutes} min in).`, { chatId });
            }, HEARTBEAT_MS)
          : null;
        heartbeat?.unref?.();
        void Promise.resolve()
          .then(() => this.handle(text, opts))
          .then((reply) => (reply ? sendText(reply, { chatId, replyTo: messageId, buttons: replyButtons(reply, kind) }) : null))
          .catch((error) => sendText(`That failed: ${error?.message ?? error}`, { chatId }))
          .finally(async () => {
            if (heartbeat) clearInterval(heartbeat);
            if (telegram.react) void Promise.resolve(telegram.react(messageId, '✅')).catch(() => {});
            // A message that arrived while the task ran was queued for now.
            const queued = String(state.pendingSteer ?? '').trim();
            if (queued) {
              state.pendingSteer = '';
              await save('steer');
              await this.handle(queued, { chatId });
            }
          });
        return true;
      }

      if (SLOW_COMMANDS.has(kind)) {
        void Promise.resolve()
          .then(() => this.handle(text, opts))
          .then((reply) => (reply ? sendText(reply, { chatId, replyTo: messageId, buttons: replyButtons(reply, kind) }) : null))
          .catch((error) => {
            log(`command failed: ${error?.message ?? error}`);
            return sendText(`That failed: ${error?.message ?? error}`, { chatId });
          })
          .finally(() => finishInbox());
        return true;
      }

      try {
        const reply = await this.handle(text, opts);
        if (reply) await sendText(reply, { chatId, replyTo: messageId, buttons: replyButtons(reply, kind) });
      } catch (error) {
        log(`command failed: ${error?.message ?? error}`);
        await sendText(`That failed: ${error?.message ?? error}`, { chatId });
      }
      await finishInbox();
      return true;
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
      state.offset = fetched.offset;
      let handled = 0;
      for (const update of fetched.updates) {
        try {
          if (await this.dispatchUpdate(update)) handled += 1;
        } catch (error) {
          log(`could not handle an update: ${error?.message ?? error}`);
        }
      }
      await save('state');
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
      state.sessionSignatures = saved.sessionSignatures ?? state.sessionSignatures ?? {};
      state.sessionTurns = saved.sessionTurns ?? state.sessionTurns ?? {};
      state.sessionUsage = saved.sessionUsage ?? state.sessionUsage ?? {};
      state.outbox = saved.outbox ?? state.outbox ?? [];
      state.active = saved.active ?? null;
      const leftover = saved.inbox ?? [];
      if (state.offset) log(`resuming at update ${state.offset}`);
      await this.publishCommands();
      // Messages that were fetched but not finished before the restart go first.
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
      await this.resumeUnfinished();
      await flushOutbox();
      let failures = 0;
      for (;;) {
        if (shouldStop()) return;
        try {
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
      if (!pending) return;
      ctx.chatId = pending.chatId || String(values.TELEGRAM_CHAT_ID || '').trim();
      const prompt = resumePrompt(pending);
      log(`resuming unfinished work: ${clipText(pending.lastRequest || pending.tasks?.[0] || 'the open task', 80)}`);
      await sendText('Back up. Looking at the unfinished task.');
      let result;
      try {
        result = await (ctx.startTurn ?? runOneOff)({ ctx, text: prompt });
      } catch (error) {
        log(`could not resume: ${error?.message ?? error}`);
        await sendText(`Could not resume the unfinished task: ${error?.message ?? error}`);
        return;
      }
      if (typeof result?.follow === 'function') {
        void Promise.resolve(result.follow())
          .then((more) => (more ? sendText(more) : null))
          .catch((error) => sendText(`That failed: ${error?.message ?? error}`));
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
}

// Ctrl-C or a service stop should not look like a crash in the chat, and the
// in-memory running marker should not survive into the queue file.
export function installShutdown({ bridge, telegram, exit = (code) => process.exit(code), log = console.log } = {}) {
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
      bridge.state.running = '';
      try {
        bridge.state.childKill?.();
      } catch {
        // the agent was already gone
      }
      bridge.state.childKill = null;
      await saveState(bridge.values ?? {}, stateSnapshot(bridge.state)).catch(() => {});
    }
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
  const values = loaded.values;
  const problems = problemsWith(values);
  if (problems.length) {
    console.error(`Cannot start:\n- ${problems.join('\n- ')}\n\nRun make wizard.`);
    process.exitCode = 1;
    return;
  }

  const built = createSource(values);
  if (!built.ok) {
    console.error(built.error);
    process.exitCode = 1;
    return;
  }

  const bridge = createBridge({
    values,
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
  const stop = installShutdown({ bridge, telegram: bridge.ctx.telegram, log });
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
  ship: 'ship it',
  stop: 'stop',
  status: 'status',
  diff: 'diff',
  logs: 'logs',
  retry: 'retry',
};
export function callbackCommand(data) {
  const clean = String(data ?? '').trim();
  if (!clean) return '';
  return CALLBACK_COMMANDS[clean] ?? '';
}

// One-tap follow-ups for the actions that come next, instead of making the user
// type the command. Rework needs a note, so it stays a typed command.
export function replyButtons(reply, kind) {
  const text = String(reply ?? '');
  if (kind === 'start' || kind === 'rework') {
    if (/^Finished/.test(text)) {
      return [
        [
          { text: 'Ship it', callback_data: 'ship' },
          { text: 'Diff', callback_data: 'diff' },
        ],
        [{ text: 'Status', callback_data: 'status' }],
      ];
    }
    if (/^Stopped|^Not starting/.test(text)) {
      return [[{ text: 'Status', callback_data: 'status' }, { text: 'Logs', callback_data: 'logs' }]];
    }
  }
  if (kind === 'status') {
    return [
      [
        { text: 'Start next', callback_data: 'start-next' },
        { text: 'Stop', callback_data: 'stop' },
      ],
    ];
  }
  if (kind === 'approved') {
    return [
      [
        { text: 'Start next', callback_data: 'start-next' },
        { text: 'Status', callback_data: 'status' },
      ],
    ];
  }
  if (kind === 'ship' && /^Shipped/.test(text)) {
    return [[{ text: 'Status', callback_data: 'status' }]];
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
