#!/usr/bin/env node
// The process: load .env, build the pieces, and wait on Telegram. A message in
// the chat is handled as soon as it arrives, and the reply is sent back to that
// chat. A restart resumes an unfinished task. Nothing else runs on a clock.

import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { parseEnv } from './env.mjs';
import { assertExtraSeat, licenseStopMessage, recordLicenseOk, renewSeat, scheduleLicenseCheck, seatDirectory } from './license.mjs';
import { pullQueueRepo, syncNote } from './git.mjs';
import { createWorkspaceGit, syncWorkRepos } from './workspace.mjs';
import { handleCommand } from './handlers.mjs';
import { createLlm } from './llm.mjs';
import { readHealth, routerFor } from './router.mjs';
import { dropStaleHub, resumePrompt, runGateCommand, runOneOff, unfinishedOnRestart } from './runs.mjs';
import { createSource } from './sources/index.mjs';
import { createTelegram, readMessage } from './telegram.mjs';
import { BOT_COMMANDS, parseCommand } from './commands.mjs';
import { alreadyHandled, readState, remember, saveState, stateSnapshot } from './state.mjs';
import { CHAT_ID_RE } from './validate.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

// Commands that run the agent: they must not block the poll loop.
const LONG_RUNNING = new Set(['start', 'rework']);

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

  async function handle(text, { chatId } = {}) {
    ctx.chatId = String(chatId || values.TELEGRAM_CHAT_ID || '').trim();
    const result = await handleCommand({ text, ctx });
    if (typeof result?.follow === 'function') {
      const startedAt = Date.now();
      const heartbeat = HEARTBEAT_MS > 0
        ? setInterval(() => {
            const minutes = Math.max(1, Math.round((Date.now() - startedAt) / 60_000));
            telegram.send(`Still working: ${clipText(text, 40)} (${minutes} min in).`).catch(() => {});
          }, HEARTBEAT_MS)
        : null;
      heartbeat?.unref?.();
      void Promise.resolve(result.follow())
        .then((more) => {
          if (heartbeat) clearInterval(heartbeat);
          if (more) return telegram.send(more);
        })
        .catch((error) => {
          if (heartbeat) clearInterval(heartbeat);
          return telegram.send(`That failed: ${error?.message ?? error}`);
        });
    }
    return result?.reply ?? '';
  }

  return {
    ctx,
    values,
    handle,
    state,

    // One poll. `handled` is how many messages were acted on. `ok: false` means
    // Telegram could not be reached; the run loop waits and tries again.
    async poll({ timeoutSeconds = 50, signal } = {}) {
      const fetched = await telegram.updates({ offset: state.offset ?? 0, timeoutSeconds, signal });
      if (!fetched.ok) {
        log(`telegram: ${fetched.error}`);
        return { ok: false, handled: 0, error: fetched.error || 'telegram unreachable' };
      }
      state.offset = fetched.offset;
      let handled = 0;
      for (const update of fetched.updates) {
        const message = readMessage(update);
        if (!message) continue;
        if (alreadyHandled(state.seen ?? [], update)) {
          log(`skipped a message already handled: ${message.text.slice(0, 40)}`);
          continue;
        }
        state.seen = remember(state.seen ?? [], update);
        if (message.chatId !== String(values.TELEGRAM_CHAT_ID)) {
          log(`ignored a message from chat ${message.chatId}`);
          continue;
        }
        const kind = parseCommand(message.text).kind;
        if (kind === 'message') {
          // The model answers this. Do not send "On it" and wait on a keyword.
          try {
            const reply = await this.handle(message.text, { chatId: message.chatId });
            if (reply) await telegram.send(reply);
          } catch (error) {
            log(`command failed: ${error?.message ?? error}`);
            await telegram.send(`That failed: ${error?.message ?? error}`).catch(() => {});
          }
          handled += 1;
          continue;
        }
        const longRunning = LONG_RUNNING.has(kind);
        if (longRunning) {
          // A task can run for minutes. Answer at once and keep polling, so
          // `stop` (and everything else) is still reachable while it works.
          await telegram.send(ackText(message.text)).catch(() => {});
          const startedAt = Date.now();
          const heartbeat = HEARTBEAT_MS > 0
            ? setInterval(() => {
                const minutes = Math.round((Date.now() - startedAt) / 60_000);
                telegram.send(`Still working: ${clipText(message.text, 40)} (${minutes} min in).`).catch(() => {});
              }, HEARTBEAT_MS)
            : null;
          heartbeat?.unref?.();
          void this.handle(message.text, { chatId: message.chatId })
            .then((reply) => {
              if (heartbeat) clearInterval(heartbeat);
              return reply ? telegram.send(reply) : null;
            })
            .catch((error) => {
              if (heartbeat) clearInterval(heartbeat);
              return telegram.send(`That failed: ${error?.message ?? error}`);
            });
          handled += 1;
          continue;
        }
        await telegram.send(ackText(message.text)).catch(() => {});
        try {
          const reply = await this.handle(message.text, { chatId: message.chatId });
          if (reply) await telegram.send(reply);
        } catch (error) {
          log(`command failed: ${error?.message ?? error}`);
          await telegram.send(`That failed: ${error?.message ?? error}`).catch(() => {});
        }
        handled += 1;
      }
      await saveState(values, stateSnapshot(state)).catch((error) =>
        log(`could not save state: ${error?.message ?? error}`),
      );
      return { ok: true, handled };
    },

    // Wait on the chat. Telegram holds each request open until you send a
    // message, then the reply goes back to the same chat. A dropped network
    // waits and listens again; there is no timer that wakes up to do work.
    async run({ pollSeconds = 50, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), shouldStop = () => false } = {}) {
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
      state.active = saved.active ?? null;
      if (state.offset) log(`resuming at update ${state.offset}`);
      await this.publishCommands();
      await this.resumeUnfinished();
      let failures = 0;
      for (;;) {
        if (shouldStop()) return;
        try {
          const result = await this.poll({ timeoutSeconds: pollSeconds });
          if (!result.ok) {
            failures += 1;
            const wait = retryDelayMs(failures);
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
      await telegram.send('Back up. Looking at the unfinished task.').catch(() => {});
      let result;
      try {
        result = await (ctx.startTurn ?? runOneOff)({ ctx, text: prompt });
      } catch (error) {
        log(`could not resume: ${error?.message ?? error}`);
        await telegram.send(`Could not resume the unfinished task: ${error?.message ?? error}`).catch(() => {});
        return;
      }
      if (typeof result?.follow === 'function') {
        void Promise.resolve(result.follow())
          .then((more) => {
            if (more) return telegram.send(more);
          })
          .catch((error) => telegram.send(`That failed: ${error?.message ?? error}`));
        return;
      }
      if (result?.reply) await telegram.send(result.reply);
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

// Back off after a dropped network, then try Telegram again. Caps at a minute.
export function retryDelayMs(failures) {
  const n = Math.max(1, Number(failures) || 1);
  return Math.min(60_000, 1000 * 2 ** Math.min(n - 1, 6));
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
  main().catch((error) => {
    console.error(`bridge failed: ${error?.stack ?? error}`);
    process.exitCode = 1;
  });
}
