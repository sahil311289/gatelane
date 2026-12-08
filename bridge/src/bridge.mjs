#!/usr/bin/env node
// The process: load .env, build the pieces, long-poll Telegram, hand each message
// to handleCommand, and run the daily sort when it is due. Cron, systemd or
// launchd just run this file and restart it if it dies.

import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { parseEnv } from './env.mjs';
import { createGit } from './git.mjs';
import { handleCommand, readQueueFile, sortQueue } from './handlers.mjs';
import { createLlm } from './llm.mjs';
import { runGateCommand } from './runs.mjs';
import { createSource } from './sources/index.mjs';
import { createTelegram, readMessage } from './telegram.mjs';
import { dueForAutoUpdate, readRules } from './rules.mjs';
import { parseCommand } from './commands.mjs';
import { alreadyHandled, readState, remember, saveState } from './state.mjs';
import { CHAT_ID_RE } from './validate.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

// Commands that run the agent: they must not block the poll loop.
const LONG_RUNNING = new Set(['start', 'rework', 'message']);

// How often a long run says it is still alive. 0 turns it off.
const HEARTBEAT_MS = Number(process.env.HEARTBEAT_MINUTES ?? 5) * 60_000;

export function loadValues(text) {
  return parseEnv(text).values;
}

export async function loadEnvFile(path = join(ROOT, '.env')) {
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

  async function handle(text) {
    const result = await handleCommand({ text, ctx });
    return result?.reply ?? '';
  }

  return {
    ctx,
    values,
    handle,
    state,

    // One poll. Returns how many messages were handled, so the loop and the
    // tests can both watch progress.
    async poll({ timeoutSeconds = 50, signal } = {}) {
      const fetched = await telegram.updates({ offset: state.offset ?? 0, timeoutSeconds, signal });
      if (!fetched.ok) {
        log(`telegram: ${fetched.error}`);
        return 0;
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
        const longRunning = LONG_RUNNING.has(parseCommand(message.text).kind);
        if (longRunning) {
          // A task can run for minutes. Answer at once and keep polling, so
          // `stop` (and everything else) is still reachable while it works.
          await telegram.send(`On it: ${message.text.slice(0, 60)}`).catch(() => {});
          const startedAt = Date.now();
          const heartbeat = HEARTBEAT_MS > 0
            ? setInterval(() => {
                const minutes = Math.round((Date.now() - startedAt) / 60_000);
                telegram.send(`Still working: ${message.text.slice(0, 40)} (${minutes} min in).`).catch(() => {});
              }, HEARTBEAT_MS)
            : null;
          heartbeat?.unref?.();
          void this.handle(message.text)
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
        await telegram.send(`On it: ${message.text.slice(0, 60)}`).catch(() => {});
        const reply = await this.handle(message.text);
        if (reply) await telegram.send(reply);
        handled += 1;
      }
      await saveState(values, { offset: state.offset ?? 0, seen: state.seen ?? [] }).catch((error) =>
        log(`could not save state: ${error?.message ?? error}`),
      );
      return handled;
    },

    // The automatic update: start the next approved task when the interval has
    // passed and the concurrency rule allows it. Off when AUTO_UPDATE_MINUTES=0.
    async autoUpdateIfDue() {
      const rules = readRules(values);
      const due = dueForAutoUpdate({
        lastRunAt: state.lastRunAt ?? 0,
        everyMinutes: rules.autoUpdateMinutes,
      });
      if (!due.due) return { done: false, reply: due.reason };
      if (state.running) return { done: false, reply: 'a task is already running' };
      const reply = await handle('start next');
      state.lastAutoReply = reply;
      return { done: true, reply };
    },

    // The daily sort, run on a timer rather than on a message.
    async sortIfDue() {
      const queue = await readQueueFile(values);
      if (!queue.ok) return { done: false, reply: queue.error };
      const reply = await sortQueue({ ctx, force: false });
      return { done: !reply.startsWith('Not sorting'), reply };
    },

    async run({ pollSeconds = 50, sortEveryMs = 5 * 60 * 1000 } = {}) {
      const saved = await readState(values);
      state.offset = saved.offset || state.offset || 0;
      state.seen = saved.seen ?? [];
      if (state.offset) log(`resuming at update ${state.offset}`);
      const timer = setInterval(() => {
        this.autoUpdateIfDue()
          .then((result) => {
            if (result.done) return telegram.send(`Auto: ${result.reply}`);
            return null;
          })
          .catch((error) => log(`auto: ${error?.message ?? error}`));
        this.sortIfDue()
          .then((result) => {
            if (result.done) return telegram.send(result.reply);
            return null;
          })
          .catch((error) => log(`sort: ${error?.message ?? error}`));
      }, sortEveryMs);
      timer.unref?.();
      for (;;) {
        await this.poll({ timeoutSeconds: pollSeconds });
      }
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
    try {
      await telegram?.send(`Going down (${signal}). Nothing is lost: reply "status" when I am back.`);
    } catch {
      // the chat is unreachable; the log still has the reason
    }
    if (bridge?.state) {
      bridge.state.running = '';
      bridge.state.childKill = null;
      await saveState(bridge.values ?? {}, {
        offset: bridge.state.offset ?? 0,
        seen: bridge.state.seen ?? [],
      }).catch(() => {});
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
    }),
    git: createGit({ cwd: values.AGENT_REPO }),
    source: built.source,
    log: (line) => console.log(`${new Date().toISOString()} ${line}`),
  });

  installShutdown({ bridge, telegram: bridge.ctx.telegram, log: (line) => console.log(`${new Date().toISOString()} ${line}`) });
  await bridge.ctx.telegram.send('Gatelane online. Reply "help" for the commands.');
  await bridge.run();
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
  main().catch((error) => {
    console.error(`bridge failed: ${error?.stack ?? error}`);
    process.exitCode = 1;
  });
}
