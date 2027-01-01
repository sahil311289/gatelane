// The parts that touch the world: start a task, run the agent, run the gate, and
// ship the branch. Every one takes its side effects from `ctx`, so a test can run
// the whole pipeline against fakes.

import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { compactHistory, emptyLedger, ledgerBlock, ledgerEntry, readLedger, recordLedger, rulesDigest, tokenSavingsEnabled, toolRunnerNote } from './efficiency.mjs';
import { HARNESS_DIR, harnessDirFor, renderHarness } from './harness.mjs';
import { codeGraphNote } from './codegraph.mjs';
import { autoTuneEnabled, maybeStartAutoTune } from './autotune.mjs';
import { reflectionEnabled, reflectAfterTask } from './reflection.mjs';

import { agentSpeech, buildClineArgs, buildPrompt, CODE_RULE, CRON_RULE, extractCliUsage, readJsonLines, runCline, tailOutput } from './cline.mjs';
import { agentBackend, agentCommand, buildHermesArgs, extractHermesUsage, hermesBaseUrl, hermesEnv, hermesReasoning, hermesSessionName, hermesSpeech, hermesUsagePath, parseHermesStream } from './hermes.mjs';
import { actSessionConfig, connectHub, hubDropped, hubRetryDelayMs, modelFetchReset, readHubLock, runHubTurn } from './hubchat.mjs';
import { collectEvidence, evidenceDirFor, postEvidence, prepareEvidenceForBranch, readWatermark, writeWatermark } from './evidence.mjs';
import { asksAQuestion, asksForUser, handedBackNote, keepGoingLimit, keepGoingPrompt, stripWaiting } from './keepgoing.mjs';
import { reasoningEffort } from './reasoning.mjs';
import { buildProofMarkdown, writeProof } from './proof.mjs';
import { writeRunLog } from './runlog.mjs';
import { scanForSecrets } from './secrets.mjs';
import { capCheck, recordCostUsage, recordRun, todayUsage, withUsageFooter } from './usage.mjs';
import { branchNameFor, queueNote, syncNote } from './git.mjs';
import { gateFor, gateSummary, sessionCwd, workRepos, workspaceCwd } from './repo.mjs';
import { syncWorkRepos } from './workspace.mjs';
import { applyOrder, readOrder } from './order.mjs';
import { approvedAt, beginTask, finishTask, inProgressEntries, nextApproved, queueCounts, readQueue, taskParts } from './queue.mjs';
import { canStartAnother, readRules as readWorkflowRules } from './rules.mjs';
import { stampOf } from './sort.mjs';
import { queuePaths, readQueueFile, writeQueueFile } from './handlers.mjs';
import { saveState, stateSnapshot } from './state.mjs';
import { capState, describeSpend, markWarned, todaySpend, warnedToday } from './spend.mjs';
import { splitForTelegram } from './telegram.mjs';
import { specGate } from './spec.mjs';

// The batched tool runner the agent is told about when savings are on.
const TOOL_RUNNER = fileURLToPath(new URL('./toolrun.mjs', import.meta.url));

// The rules block plus where the details live, so a token-savings digest points
// at the right files. Repo rules come first; a harness2-style harness in the
// queue repo's `.gatelane/harness/` follows.
export async function readRulesWithSource(values, ctx) {
  const where = agentBackend(values) === 'hermes' ? '.clinerules/AGENTS.md' : '.clinerules';
  if (ctx.readRules) return { text: await ctx.readRules(values), where };
  const repos = workRepos(values);
  const files = agentBackend(values) === 'hermes' ? ['.clinerules', 'AGENTS.md'] : ['.clinerules'];
  const chunks = [];
  for (const repo of repos) {
    for (const file of files) {
      try {
        const text = await readFile(join(repo, file), 'utf8');
        if (!text.trim()) continue;
        const label = repos.length > 1 ? `${basename(repo)}/${file}` : file;
        chunks.push(`# ${label}\n${text.trim()}`);
      } catch {
        // a repo with no rules file is normal
      }
    }
  }
  const harness = await renderHarness(harnessDirFor(values)).catch(() => '');
  if (harness) chunks.push(harness);
  return { text: chunks.join('\n\n'), where: harness ? `${where} and ${HARNESS_DIR}` : where };
}

export async function readRules(values, ctx) {
  return (await readRulesWithSource(values, ctx)).text;
}

export async function runGateCommand(spec, cwd) {
  if (!spec || !spec.trim() || spec.trim() === 'true') return { ok: true, output: 'no gate' };
  const result = spawnSync(spec, { cwd, shell: true, encoding: 'utf8' });
  return {
    ok: result.status === 0,
    output: `${result.stdout ?? ''}${result.stderr ?? ''}`.trim(),
    status: result.status,
  };
}

function timeoutMinutesOf(raw) {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function clineOptions(values, prompt, { timeoutMinutes } = {}) {
  const minutes = timeoutMinutesOf(timeoutMinutes ?? values.TASK_TIMEOUT_MINUTES);
  return {
    prompt,
    cwd: workspaceCwd(values),
    model: values.CLINE_MODEL || values.OPENROUTER_CODING_MODEL || '',
    provider: values.CLINE_PROVIDER || '',
    apiKey: values.OPENROUTER_API_KEY || '',
    thinking: reasoningEffort(values),
    compaction: clineCompaction(values),
    timeoutSeconds: minutes * 60,
    json: values.CLINE_JSON !== 'false',
    extraArgs: (values.CLINE_EXTRA_ARGS || '').split(' ').filter(Boolean),
  };
}

function hermesOptions(values, prompt, { timeoutMinutes, sessionName = '', usageFile = '', system = '' } = {}) {
  const local = String(values.MODEL_ORDER || 'openrouter').split(',').map((part) => part.trim())[0] === 'local';
  const provider = values.CLINE_PROVIDER || (local ? 'custom' : 'openrouter');
  return {
    prompt,
    model: values.CLINE_MODEL || values.OPENROUTER_CODING_MODEL || values.LOCAL_LLM_MODEL || '',
    provider,
    baseUrl: hermesBaseUrl(values, provider),
    system,
    thinking: hermesReasoning(values),
    sessionName,
    usageFile,
    extraArgs: (values.HERMES_EXTRA_ARGS || values.CLINE_EXTRA_ARGS || '').split(' ').filter(Boolean),
  };
}

// A chat's Hermes session name is stored the first time it is used, so /new
// throws it away and the next message starts a clean Hermes session. A model or
// reasoning change starts a fresh session too, because Hermes binds the launch
// policy to a resumed session. Without state (CLI runs, tests) the name is
// derived from the bot token and chat id.
function hermesSessionFor(ctx, key) {
  const base = hermesSessionName(ctx?.values ?? {}, key);
  if (!ctx?.state) return base;
  if (!ctx.state.hermesSessions || typeof ctx.state.hermesSessions !== 'object' || Array.isArray(ctx.state.hermesSessions)) {
    ctx.state.hermesSessions = {};
  }
  const signature = sessionSignature(ctx.values ?? {});
  let entry = ctx.state.hermesSessions[key];
  if (typeof entry === 'string') entry = { name: entry, signature: '' };
  if (!entry || !entry.name || (entry.signature && entry.signature !== signature)) {
    entry = { name: `${base}-${Date.now().toString(36)}`, signature };
    if (!ctx.state.sessionTurns || typeof ctx.state.sessionTurns !== 'object') ctx.state.sessionTurns = {};
    ctx.state.sessionTurns[key] = 0;
    if (!ctx.state.sessionUsage || typeof ctx.state.sessionUsage !== 'object') ctx.state.sessionUsage = {};
    ctx.state.sessionUsage[key] = blankUsage();
  }
  entry.signature = signature;
  ctx.state.hermesSessions[key] = entry;
  return entry.name;
}

// Same rotation the Cline hub does: a fresh Hermes session with a compact
// handoff, so a long chat does not re-send its whole transcript every turn.
function rotateHermesSession(ctx, key, why) {
  const base = hermesSessionName(ctx?.values ?? {}, key);
  const signature = sessionSignature(ctx.values ?? {});
  if (!ctx.state) return;
  if (!ctx.state.hermesSessions || typeof ctx.state.hermesSessions !== 'object' || Array.isArray(ctx.state.hermesSessions)) {
    ctx.state.hermesSessions = {};
  }
  const previous = ctx.state.hermesSessions?.[key]?.name || '';
  let nextName = `${base}-${Date.now().toString(36)}`;
  if (nextName === previous) nextName = `${base}-${Date.now().toString(36)}r`;
  ctx.state.hermesSessions[key] = { name: nextName, signature };
  if (!ctx.state.sessionTurns || typeof ctx.state.sessionTurns !== 'object') ctx.state.sessionTurns = {};
  ctx.state.sessionTurns[key] = 0;
  if (!ctx.state.sessionUsage || typeof ctx.state.sessionUsage !== 'object') ctx.state.sessionUsage = {};
  ctx.state.sessionUsage[key] = blankUsage();
  ctx.log?.(why);
}

// Recent chat for a fresh Hermes session, inside the token-savings budget when
// savings are on.
function hermesHandoff(ctx) {
  return handoffRaw(ctx);
}

// What a fresh session needs to pick a long task up where it stopped: the
// active request and its latest progress, then the recent chat. Rotation,
// restarts and a later "status update?" all read this instead of a truncated
// last line.
function workStateNote(state) {
  const active = state?.active && typeof state.active === 'object' ? state.active : null;
  const progress = state?.progress && typeof state.progress === 'object' ? state.progress : null;
  const lines = [];
  const task = String(active?.text ?? '').trim();
  if (task) {
    const shown = task.length <= 1500 ? task : `${task.slice(0, 1100)} … ${task.slice(-400)}`;
    lines.push(`Current task: ${shown}`);
  }
  const step = String(progress?.step ?? '').trim();
  const text = String(progress?.text ?? '').replace(/\s+/g, ' ').trim();
  if (step || text) {
    lines.push(`Where it stopped: ${[step, text ? text.slice(-1400) : ''].filter(Boolean).join(' — ')}`);
  }
  return lines.join('\n');
}

function handoffRaw(ctx) {
  const state = ctx?.state ?? {};
  const work = workStateNote(state);
  const history = tokenSavingsEnabled(ctx?.values ?? {})
    ? compactHistory(state.chat, { budget: 1600, freshChars: 2400 })
    : recentHandoff(state);
  return [work, history].filter(Boolean).join('\n');
}

export function clineCompaction(values = {}) {
  const raw = String(values.CLINE_COMPACTION ?? '').trim().toLowerCase();
  if (['basic', 'agentic', 'off'].includes(raw)) return raw;
  return 'basic';
}

export function chatMaxOutputTokens(values = {}) {
  const raw = String(values.CHAT_MAX_OUTPUT_TOKENS ?? '').trim();
  if (!raw) return 16_000;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 16_000;
}

// A single model request that carries more than this many input tokens triggers
// a fresh session on the next message. 0 turns the cap off.
export function sessionMaxInputTokens(values = {}) {
  const raw = String(values.SESSION_MAX_INPUT_TOKENS ?? '').trim();
  if (!raw) return 100_000;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 100_000;
}

// A fresh hub session after this many user turns. A long session re-sends its
// whole transcript on every model call, so one that grows for days is the most
// expensive thing the bridge can do. 0 turns rotation off.
export function sessionMaxTurns(values = {}) {
  const raw = String(values.SESSION_MAX_TURNS ?? '').trim();
  if (!raw) return 25;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : 25;
}

// What a live session was created with. A model or reasoning change starts a
// fresh session instead of silently keeping the old model and its huge transcript.
export function sessionSignature(values = {}) {
  const provider = values.CLINE_PROVIDER || 'openrouter';
  const model = values.CLINE_MODEL || values.OPENROUTER_CODING_MODEL || values.LOCAL_LLM_MODEL || '';
  const spawn = String(values.CHAT_ENABLE_SPAWN ?? '').toLowerCase() === 'true';
  const teams = String(values.CHAT_ENABLE_TEAMS ?? '').toLowerCase() === 'true';
  const compaction = String(values.CHAT_COMPACTION_STRATEGY ?? 'basic').toLowerCase();
  return `${provider}|${model}|${reasoningEffort(values)}|${spawn}|${teams}|${compaction}|v6`;
}

export function blankUsage() {
  return {
    lastInputTokens: 0,
    maxInputTokens: 0,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    reasoningTokens: 0,
    calls: 0,
    updatedAt: '',
  };
}

// `usage.updated` carries the per-call delta (delta.inputTokens is the context
// size of that model request) plus the running totals. We keep the totals per
// chat so /usage can show them and rotation can see how big the context is.
export function recordSessionUsage(state, key, payload) {
  if (!state) return;
  if (!state.sessionUsage || typeof state.sessionUsage !== 'object') state.sessionUsage = {};
  const current = { ...blankUsage(), ...(state.sessionUsage[key] ?? {}) };
  const n = (x) => {
    const v = Number(x);
    return Number.isFinite(v) && v >= 0 ? Math.round(v) : 0;
  };
  const delta = payload?.delta && typeof payload.delta === 'object' ? payload.delta : {};
  const totals = payload?.totals && typeof payload.totals === 'object' ? payload.totals : {};
  const acc = payload?.usage && typeof payload.usage === 'object' ? payload.usage : {};
  const input = n(delta.inputTokens ?? acc.inputTokens ?? totals.inputTokens);
  const output = n(delta.outputTokens ?? acc.outputTokens ?? totals.outputTokens);
  const reasoning = n(delta.reasoningTokenCount ?? acc.reasoningTokens ?? totals.reasoningTokenCount);
  if (input > 0) {
    current.lastInputTokens = input;
    current.maxInputTokens = Math.max(current.maxInputTokens, input);
    current.totalInputTokens += input;
  }
  if (output > 0) current.totalOutputTokens += output;
  if (reasoning > 0) current.reasoningTokens += reasoning;
  if (input || output || reasoning) current.calls += 1;
  current.updatedAt = new Date().toISOString();
  state.sessionUsage[key] = current;
  state.lastUsage = current;
  return current;
}

// Token/cost totals from a CLI run are added to the chat's session usage so
// /usage and rotation see them too. CLI usage events carry totals, so only the
// totals are added; the peak per-call context updates the context watermark.
export function recordCliSessionUsage(state, key, usage) {
  if (!state || !usage?.ok) return null;
  if (!state.sessionUsage || typeof state.sessionUsage !== 'object') state.sessionUsage = {};
  const current = { ...blankUsage(), ...(state.sessionUsage[key] ?? {}) };
  const input = Number(usage.inputTokens) || 0;
  const output = Number(usage.outputTokens) || 0;
  const reasoning = Number(usage.reasoningTokens) || 0;
  const peak = Number(usage.peakInputTokens) || 0;
  current.totalInputTokens += input;
  current.totalOutputTokens += output;
  current.reasoningTokens += reasoning;
  if (peak > 0) {
    current.lastInputTokens = peak;
    current.maxInputTokens = Math.max(current.maxInputTokens, peak);
  }
  current.calls += Number(usage.calls) || 0;
  current.updatedAt = new Date().toISOString();
  state.sessionUsage[key] = current;
  state.lastUsage = current;
  return current;
}

// Today's CLI task usage: task count, tokens and cost. Reset at the first task of
// a new day; shown by /usage and kept in state so it survives restarts.
export function recordTaskUsage(state, usage, now = new Date()) {
  if (!state || !usage?.ok) return null;
  const day = stampOf(now);
  const current =
    state.taskUsage && state.taskUsage.date === day
      ? { ...state.taskUsage }
      : { date: day, tasks: 0, inputTokens: 0, outputTokens: 0, reasoningTokens: 0, peakInputTokens: 0, cost: 0 };
  current.tasks += 1;
  current.inputTokens += Number(usage.inputTokens) || 0;
  current.outputTokens += Number(usage.outputTokens) || 0;
  current.reasoningTokens += Number(usage.reasoningTokens) || 0;
  current.peakInputTokens = Math.max(current.peakInputTokens, Number(usage.peakInputTokens) || 0);
  current.cost += Number(usage.cost) || 0;
  state.taskUsage = current;
  return current;
}

// Recent chat for a handoff when a session is rotated or compacted. It is only
// sent into the fresh session, not on every turn. One exchange is updated in
// place while a long turn keeps going (nudges, retries), and the latest
// assistant state is kept long enough to carry the plan and next steps across
// a rotation or a restart instead of being cut to a single line.
function rememberChat(ctx, userText, replyText) {
  if (!ctx?.state) return;
  const list = Array.isArray(ctx.state.chat) ? [...ctx.state.chat] : [];
  const clean = (value, max) => {
    const text = String(value ?? '').replace(/\s+/g, ' ').trim();
    if (text.length <= max) return text;
    return `${text.slice(0, max - 800)} … ${text.slice(-700)}`;
  };
  const user = clean(userText, 1200);
  const reply = clean(replyText, 2400);
  const last = list.at(-1);
  const prev = list.at(-2);
  if (user && reply && last?.role === 'assistant' && prev?.role === 'user' && prev.text === user) {
    list[list.length - 1] = { role: 'assistant', text: reply };
  } else if (user && reply) {
    list.push({ role: 'user', text: user }, { role: 'assistant', text: reply });
  } else if (user) {
    list.push({ role: 'user', text: user });
  } else if (reply) {
    if (last?.role === 'assistant') list[list.length - 1] = { role: 'assistant', text: reply };
    else list.push({ role: 'assistant', text: reply });
  }
  ctx.state.chat = list.slice(-8);
  if (ctx.values) saveState(ctx.values, stateSnapshot(ctx.state)).catch(() => {});
}

function recentHandoff(state) {
  const chat = Array.isArray(state?.chat) ? state.chat : [];
  return chat
    .filter((turn) => turn && (turn.role === 'user' || turn.role === 'assistant') && String(turn.text ?? '').trim())
    .slice(-4)
    .map((turn) => `${turn.role === 'assistant' ? 'You' : 'User'}: ${String(turn.text).trim().slice(0, 400)}`)
    .join('\n');
}

const BUSY = 'Still on the last message. Say stop to end it.';
// A reply that means "no answer was produced" (timeout, refusal, dropped
// connection, empty turn). The bridge keeps the user's message for /retry when
// it sees one, so a failed turn never loses what was asked.
const FAILURE_REPLY = /^(?:Stopped(?: after \d+ min)? before answering\.|That failed\.|The model connection dropped before the answer arrived\.|The model finished without a reply of its own\.)/i;
export function isFailureReply(text = '') {
  return FAILURE_REPLY.test(String(text ?? '').trim());
}
// A plain "status update?" while work is running should answer with the live
// progress rather than steer the agent and get "Steering current task." back.
const PROGRESS_QUERY = /^(?:\/?status(?:\s+(?:update|check|now))?|status\s+update|update|progress|what(?:'s| is) (?:happening|going on)|how(?:'s| is) (?:it|the work) going|where (?:are|is) (?:you|it|the work)(?: at)?)[?.!]*$/i;

function isProgressQuery(text) {
  return PROGRESS_QUERY.test(String(text ?? '').trim());
}

export function chatTimeoutMinutes(values = {}) {
  const asked = Number(values.CHAT_TIMEOUT_MINUTES);
  const chat = Number.isFinite(asked) && asked > 0 ? asked : 0;
  const task = Number(values.TASK_TIMEOUT_MINUTES);
  const ceiling = Number.isFinite(task) && task > 0 ? task : 0;
  if (!chat) return ceiling;
  if (!ceiling) return chat;
  return Math.min(chat, ceiling);
}

// How often a running turn or task posts a new "Still working" message so the
// chat notifies the user and keeps a visible trail of progress. 0 turns it off.
// Read from the .env values first (previous code only read process.env, so the
// setting in the bridge .env never took effect). Fractions are allowed so tests
// do not have to wait minutes.
export function heartbeatIntervalMs(values = {}) {
  const raw = String(values.HEARTBEAT_MINUTES ?? process.env.HEARTBEAT_MINUTES ?? '').trim().toLowerCase();
  if (!raw) return 5 * 60_000;
  if (['off', 'false', 'no', 'disabled'].includes(raw)) return 0;
  const minutes = Number(raw);
  if (!Number.isFinite(minutes)) return 5 * 60_000;
  if (minutes <= 0) return 0;
  return Math.max(50, Math.round(minutes * 60_000));
}

export async function runStart(args) {
  if (args.ctx?.state?.agentBusy) return BUSY;
  if (args.ctx?.state) {
    args.ctx.state.agentBusy = true;
    args.ctx.state.busyKind = 'task';
  }
  try {
    return await runStartWork(args);
  } finally {
    if (args.ctx?.state) {
      args.ctx.state.agentBusy = false;
      if (args.ctx.state.busyKind === 'task') args.ctx.state.busyKind = '';
    }
    if (args.ctx?.state?.clearActiveOnDone) {
      args.ctx.state.clearActiveOnDone = false;
      await persistTurn(args.ctx, null);
    }
  }
}

// The words the model gets when the process comes back with work still open.
export function resumePrompt({ tasks = [], lastRequest = '', queueFile = '', progress = null } = {}) {
  const lines = ['The bridge restarted. Look at the current unfinished task and resume it.'];
  const file = String(queueFile ?? '').trim();
  if (file) lines.push('', `The queue file is ${file}.`);
  const titles = [];
  for (const task of tasks) {
    const title = taskParts(typeof task === 'string' ? task : '').short;
    if (title) titles.push(title);
  }
  if (titles.length === 1) lines.push('', `In progress: ${titles[0]}`);
  else if (titles.length > 1) {
    lines.push('', 'In progress:');
    titles.forEach((title, index) => lines.push(`${index + 1}. ${title}`));
  }
  const last = String(lastRequest ?? '').trim();
  if (last) lines.push('', `The last request was: ${last}`);
  const stoppedStep = String(progress?.step ?? '').trim();
  const stoppedText = String(progress?.text ?? '').replace(/\s+/g, ' ').trim();
  const where = [stoppedStep, stoppedText ? stoppedText.slice(-700) : ''].filter(Boolean).join(' — ');
  if (where) lines.push('', `Where it stopped: ${where}`);
  lines.push(
    '',
    'Continue that work from where it stopped. If it is already finished and only waiting for the user, say so and stop. Leave every other task where it is, and leave this one in progress until the user marks it done.',
  );
  return lines.join('\n');
}

// What a fresh process should hand the model. An in-progress queue task counts,
// and so does a turn that was still running when the process stopped. Jira's
// list is the approved search, so an interrupted turn is what resumes there.
export async function unfinishedOnRestart(ctx) {
  const active = ctx.state?.active && typeof ctx.state.active === 'object' ? ctx.state.active : null;
  const tasks = await inProgressTasks(ctx);
  let lastRequest = String(active?.text ?? '').trim();
  // A previous resume prompt stored as the active turn is not new work; reading
  // it back would resume the resume prompt in a loop on every restart.
  if (/^The bridge restarted\. Look at the current unfinished task and resume it\./.test(lastRequest)) {
    lastRequest = '';
  }
  if (!tasks.length && !lastRequest) return null;
  return {
    tasks,
    lastRequest,
    chatId: String(ctx.values?.TELEGRAM_CHAT_ID || active?.chatId || '').trim(),
    queueFile: queueFileOf(ctx.values),
    progress: ctx.state?.progress ?? null,
  };
}

function queueFileOf(values = {}) {
  const root = String(values?.QUEUE_REPO || '').trim() || String(values?.AGENT_REPO || '').trim();
  if (!root) return '';
  return queuePaths(values).file || '';
}

async function inProgressTasks(ctx) {
  const source = ctx.source;
  if (source?.name === 'github' && source.list) {
    try {
      const listed = await source.list({ status: 'inProgress' });
      if (!listed?.ok) {
        ctx.log?.(`could not read in-progress issues: ${listed?.error ?? 'unknown'}`);
        return [];
      }
      return (listed.tasks ?? []).map((task) => String(task.title || task.id || '').trim()).filter(Boolean);
    } catch (error) {
      ctx.log?.(`could not read in-progress issues: ${error?.message ?? error}`);
      return [];
    }
  }
  if (source?.name === 'jira') return [];
  try {
    const queue = await readQueueFile(ctx.values, ctx);
    if (!queue.ok) return [];
    const running = inProgressEntries(queue.text);
    if (!running.ok) return [];
    return running.entries.map((entry) => entry.text);
  } catch (error) {
    ctx.log?.(`could not read the queue: ${error?.message ?? error}`);
    return [];
  }
}

// Remember a turn that has not finished, so a restart can hand it back to the
// model. A shutdown sets `stopping` first: the turn's own cleanup must not
// wipe that record on the way down.
async function persistTurn(ctx, active) {
  if (!ctx?.state) return;
  if (active == null && ctx.state.stopping) return;
  if (active == null) {
    ctx.state.active = null;
    ctx.state.progress = null;
  } else {
    const text = String(active.text ?? '').trim();
    const chatId = String(active.chatId ?? '').trim();
    ctx.state.active = text || chatId
      ? { chatId, kind: active.kind === 'task' ? 'task' : 'chat', text }
      : null;
    // A fresh turn starts a fresh bubble; only a resumed turn keeps the old
    // progress record from the state file.
    ctx.state.progress = null;
  }
  if (!ctx.values) return;
  await saveState(ctx.values, stateSnapshot(ctx.state)).catch((error) => {
    ctx.log?.(`could not save state: ${error?.message ?? error}`);
  });
}

async function runStartWork({ ctx, target, note = '', rework = false, automatic = false }) {
  const { values, state, source } = ctx;
  const startedAt = Date.now();
  const startedAtRef = { value: startedAt };
  const rules = readWorkflowRules(values);
  const allowed = canStartAnother({ rules, openTasks: state?.openTasks ?? 0, target });
  if (!allowed.ok) return `Not starting: ${allowed.reason}.`;

  // Daily caps: tasks and agent minutes, counted in the queue repo so a restart
  // does not reset them.
  const usage = await todayUsage(values, ctx);
  const cap = capCheck({ rules, usage });
  if (!cap.ok) return `Not starting: ${cap.reason}. Raise the cap in make wizard, or wait until tomorrow.`;

  // The money limit: what the provider says this key spent today. 0 means no
  // limit, and a local model costs nothing, so this is free there.
  const spend = await todaySpend(values, ctx).catch(() => null);
  const money = capState({ spend });
  if (money.level === 'hard') {
    return `Not starting: ${money.message} Nothing was started and the queue is as it was.`;
  }
  const parallel = (state?.openTasks ?? 0) > 0;

  // A dirty tree used to stop the task. It does not: the model works on what is
  // there. Set ALLOW_DIRTY_TREE=false to bring the refusal back.
  if (ctx.git && !allowDirtyTree(values)) {
    const dirty = dirtyPaths(ctx, values);
    if (dirty.length) {
      return `Not starting: the work repo has uncommitted changes (${dirty.slice(0, 5).join(', ')}). Commit or stash first, or leave ALLOW_DIRTY_TREE unset.`;
    }
  }

  let synced = { repos: [] };
  try {
    synced = await Promise.resolve((ctx.syncRepos ?? syncWorkRepos)(values));
  } catch (error) {
    ctx.log?.(`could not fetch the repos: ${error?.message ?? error}`);
    return 'Not starting: could not fetch the repos.';
  }
  const blocked = (synced.repos ?? []).filter((repo) => !repo.skipped && (!repo.ok || (repo.held && !allowDirtyTree(values))));
  if (blocked.length) return `Not starting: ${blocked.map((repo) => syncNote(repo)).join('; ')}.`;
  const updated = (synced.repos ?? []).filter((repo) => repo.updated).map((repo) => repo.name);

  const queue = await readQueueFile(values, ctx);
  if (!queue.ok) return queue.error;

  let entry;
  if (source) {
    const listed = await source.list({ status: 'approved' });
    if (!listed.ok) return `Could not read the tasks: ${listed.error}`;
    // Today's sort order, if the sort has run; otherwise the provider's own order.
    const ordered = applyOrder(listed.tasks ?? [], await readOrder(values, ctx));
    const pick = target === 'next' ? ordered[0] : ordered[Number(target) - 1];
    if (!pick) return target === 'next' ? 'No approved tasks there.' : `There is no approved task ${target}.`;
    entry = { text: `**${pick.title}** ${pick.url}`.trim(), remote: pick };
  } else {
    const pick = target === 'next' ? nextApproved(queue.text) : approvedAt(queue.text, Number(target));
    if (!pick.ok) return pick.error;
    entry = pick.entry;
  }

  // A task that names a spec file cannot start until that spec is ready.
  const specCheck = await specGate(values, entry.text);
  if (!specCheck.ok) return `Not starting: ${specCheck.reason}.`;

  const parts = taskParts(entry.text);
  const branch = branchNameFor(values.BRANCH_PREFIX, parts.short || entry.text);
  let queuePushed = '';
  if (!source) {
    const moved = beginTask(queue.text, entry, `Started ${stampOf(new Date())} on \`${branch}\`.`);
    if (!moved.ok) return moved.error;
    const saved = await writeQueueFile(values, moved.text, { commitMessage: `queue: start ${parts.short}`.slice(0, 72) });
    queuePushed = queueNote(saved.published);
  } else {
    const claimed = await source.claim(entry.remote);
    if (!claimed.ok) return `Could not move the task to in progress: ${claimed.error}`;
  }
  if (state) {
    state.openTasks = (state.openTasks ?? 0) + 1;
    state.running = (parts.short || entry.text).split('\n')[0].slice(0, 80);
    state.lastRunAt = Date.now();
    state.lastRunAutomatic = automatic;
    state.lastBranch = branch;
  }

  const repos = workRepos(values);
  const ruleBook = await readRulesWithSource(values, ctx);
  const ruleText = ruleBook.text;
  // Token savings: a rulebook is disclosed as a digest of its own rule leads
  // (TOKEN_SAVINGS=off sends all of it), and state from earlier runs is injected
  // from the ledger instead of being kept in a conversation.
  const lean = tokenSavingsEnabled(values);
  const ledger = lean ? await readLedger(values, ctx) : emptyLedger();
  // Media for this run: the queue repo's evidence folder, named after the branch,
  // created and gitignored before the agent starts so it has somewhere to write.
  const evidence = await prepareEvidenceForBranch(values, branch).catch((error) => ({
    dir: evidenceDirFor(values),
    error: error?.message ?? String(error),
  }));
  const prompt = buildPrompt({
    task: parts.summarized ? `${parts.short}\n\n${parts.full}` : entry.text,
    rules: lean ? rulesDigest(ruleText, { where: ruleBook.where }) : ruleText,
    queueFile: values.QUEUE_FILE || 'README.md',
    branch,
    evidenceDir: evidence.dir,
    gateCommand: gateSummary(values),
    repos,
    workingState: lean ? ledgerBlock(ledger) : '',
    toolNote: lean ? toolRunnerNote(TOOL_RUNNER) : '',
    codeGraph: codeGraphNote(repos),
    extra: note || (rework ? 'The user asked for a rework of this task.' : ''),
    picked: true,
  });

  if (ctx.git) {
    const branchResult = ctx.git.ensureBranch({ branch, base: values.GIT_BASE_BRANCH || 'main' });
    if (!branchResult.ok) {
      if (state) state.running = '';
      return `Could not create \`${branch}\`: ${branchResult.error}`;
    }
  }

  await persistTurn(ctx, {
    chatId: chatKey(ctx),
    kind: 'task',
    text: (parts.short || entry.text).split('\n')[0],
  });
  if (state) state.clearActiveOnDone = true;
  const progress = taskProgress(ctx, parts.short || entry.text);

  const backend = agentBackend(values);
  const hermes = backend === 'hermes';
  const usageFile = hermes ? hermesUsagePath() : '';
  const args = hermes
    ? (ctx.buildArgs ?? buildHermesArgs)(hermesOptions(values, prompt, { usageFile }))
    : (ctx.buildArgs ?? buildClineArgs)(clineOptions(values, prompt));
  const run = await (ctx.runCline ?? runCline)({
    args,
    cwd: workspaceCwd(values),
    command: agentCommand(values, backend),
    label: backend,
    timeoutMs: timeoutMinutesOf(values.TASK_TIMEOUT_MINUTES) * 60_000,
    mergeStderr: !hermes,
    env: hermes ? hermesEnv(values) : process.env,
    onOutput: (chunk) => progress.output(chunk),
    onChild: (child) => {
      if (state) state.childKill = () => child.kill('SIGTERM');
    },
  });
  if (state) state.childKill = null;
  let cliUsage;
  if (hermes) {
    const fromFile = await extractHermesUsage(usageFile);
    const fromStream = parseHermesStream(run.output).usage;
    cliUsage = fromFile.ok ? fromFile : fromStream;
  } else {
    cliUsage = extractCliUsage(run.output);
  }
  if (cliUsage.ok) {
    recordTaskUsage(ctx.state, cliUsage);
    await recordCostUsage(values, { ...cliUsage, tasks: 1 }).catch(() => {});
  }

  const gate = await runGates(values, ctx);
  if (state) {
    state.openTasks = Math.max(0, (state.openTasks ?? 1) - 1);
    state.lastGate = gate.ok ? 'passed' : 'failed';
    state.running = state.openTasks > 0 ? 'another task' : '';
  }

  const gatePassed = gate.ok || !rules.requireGate;
  const proofGateCommand = gateSummary(values);
  const proofModel =
    values.CLINE_MODEL || values.OPENROUTER_CODING_MODEL || values.LOCAL_LLM_MODEL || '';
  const queueRel = (values.QUEUE_REPO || '').trim() ? '' : String(values.QUEUE_FILE || 'README.md');
  const groups = ctx.git?.changesByRepo?.() ?? null;
  const changed = ctx.git
    ? (groups
        ? groups.flatMap((group) => taskChanges(group.lines, group.cwd === values.AGENT_REPO ? queueRel : ''))
        : taskChanges(ctx.git.changedFiles(), queueRel))
    : [];
  const changedNames = groups
    ? groups.flatMap((group) =>
        taskChanges(group.lines, group.cwd === values.AGENT_REPO ? queueRel : '').map(
          (line) => `${group.name}: ${changedPath(line)}`,
        ),
      )
    : changed.map((line) => changedPath(line));
  const evidenceItems = evidence.dir
    ? await collectEvidence(evidence.dir, { limit: 20 }).catch(() => [])
    : [];
  const buildRunProof = (commit = '') =>
    buildProofMarkdown({
      task: parts.full || entry.text,
      branch,
      commit,
      gateCommand: proofGateCommand,
      gatePassed: gate.ok,
      gateOutput: gate.output,
      files: changedNames,
      evidence: evidenceItems.map((item) => item.rel || item.name),
      model: proofModel,
      durationSeconds: Math.max(0, Math.round((Date.now() - startedAt) / 1000)),
    });
  let proofMarkdown = '';
  let commitNote = '';
  if (run.ok && gatePassed && ctx.git) {
    const scanFiles = groups
      ? groups.flatMap((group) => taskChanges(group.lines, group.cwd === values.AGENT_REPO ? queueRel : '')
          .map((line) => ({ path: join(group.cwd, changedPath(line)) })))
      : changed.map((line) => ({ path: changedPath(line) }));
    let secretProblem = '';
    if (changed.length && values.BLOCK_SECRET_COMMITS !== 'false') {
      const scan = await scanForSecrets(scanFiles);
      if (!scan.ok) secretProblem = `${scan.path} ${scan.reason}`;
    }
    if (secretProblem) {
      commitNote = `not committed: ${secretProblem}. Remove it, or set BLOCK_SECRET_COMMITS=false.`;
    } else if (changed.length) {
      const subject = entry.text.split('\n')[0].slice(0, 70);
      const message = rules.conventionalCommits ? `feat: ${subject}` : subject;
      const committed = ctx.git.commit(message);
      if (committed.ok) {
        const pushed = ctx.git.push({ remote: values.GIT_REMOTE || 'origin', branch });
        if (!pushed.ok) {
          commitNote = `committed, push failed: ${pushed.error}`;
        } else {
          const commitSha = ctx.git.headSha?.() || '';
          proofMarkdown = buildRunProof(commitSha);
          if (rules.prMode && ctx.git.openPr) {
            const pr = ctx.git.openPr({
              branch,
              base: values.GIT_BASE_BRANCH || 'main',
              title: entry.text.split('\n')[0].slice(0, 70),
              body: proofMarkdown,
              ghCommand: values.GH_COMMAND || 'gh',
            });
            commitNote = pr.ok
              ? `pushed \`${branch}\` and ${pr.reused ? 'reused' : 'opened'} the pull request ${pr.url || `#${pr.number}`}`
              : `pushed \`${branch}\`, but the pull request failed: ${pr.error}`;
            const statusCheck = !['false', '0', 'no', 'off'].includes(
              String(values.PR_STATUS_CHECK ?? '').trim().toLowerCase(),
            );
            if (pr.ok && statusCheck && ctx.git.setCommitStatus) {
              const status = ctx.git.setCommitStatus({
                sha: commitSha,
                state: gate.ok ? 'success' : 'failure',
                context: 'gatelane/gate',
                description: `${gate.ok ? 'Gate passed' : 'Gate failed'}: ${proofGateCommand}`,
                targetUrl: pr.url || '',
                ghCommand: values.GH_COMMAND || 'gh',
              });
              if (!status.ok && status.error) {
                commitNote += ` (GitHub status check failed: ${status.error})`;
              }
            }
          } else {
            const where = committed.repos?.length ? ` in ${committed.repos.join(', ')}` : '';
            commitNote = `pushed \`${branch}\`${where}`;
          }
        }
      } else {
        commitNote = `commit failed: ${committed.error}`;
      }
    } else {
      commitNote = 'no file changes';
    }
  }
  if (!proofMarkdown) proofMarkdown = buildRunProof(ctx.git?.headSha?.() || '');
  // Leave the state the next run needs in the ledger, outside any conversation.
  if (lean) {
    await recordLedger(values, ledgerEntry({
      task: entry.text,
      branch,
      gate: gate.ok,
      commit: ctx.git?.headSha?.() || '',
      files: changedNames,
      note: commitNote,
    }), ctx);
  }
  await writeProof(values, branch, proofMarkdown).catch((error) => {
    ctx.log?.(`could not save proof: ${error?.message ?? error}`);
    return null;
  });

  const title = entry.text.split('\n')[0].slice(0, 90);
  const lines = [`${run.ok ? 'Finished' : 'Stopped'}: ${title}`, `Branch \`${branch}\`.`];
  if (commitNote) lines.push(commitNote.endsWith('.') ? commitNote : `${commitNote}.`);
  const perRepo = gate.detail && /: (passed|failed)/.test(gate.detail);
  lines.push(perRepo
    ? `Gate ${gate.ok ? 'passed' : 'failed'}: ${gate.detail}.`
    : `Gate ${gate.ok ? 'passed' : 'failed'}.`);
  if (!run.ok) lines.push(run.timedOut ? 'The agent timed out.' : `The agent stopped (exit ${run.exitCode ?? 'n/a'}).`);
  if (updated.length) lines.push(`Updated ${updated.join(', ')} from ${values.GIT_BASE_BRANCH || 'main'}.`);
  if ((values.NOTIFY_GATES ?? 'true') !== 'false' && gate.output && gate.output !== 'no gate') {
    const tail = tailOutput(gate.output, 12);
    if (tail) lines.push('', 'Gate output:', '```', tail.slice(0, 1500), '```');
  }
  const summary = (hermes ? hermesSpeech(run.output) : agentSpeech(run.output)).trim();
  if (summary) {
    lines.push('', summary.length > 1500 ? `${summary.slice(0, 1500)}\n… (full log: logs)` : summary);
  }
  if (cliUsage.ok && (cliUsage.inputTokens || cliUsage.outputTokens)) {
    const fmt = (n) => Number(n || 0).toLocaleString('en-US');
    lines.push(
      `Tokens: ${fmt(cliUsage.inputTokens)} in · ${fmt(cliUsage.outputTokens)} out` +
        (cliUsage.reasoningTokens ? ` (${fmt(cliUsage.reasoningTokens)} reasoning)` : '') +
        (cliUsage.cost ? ` · $${Number(cliUsage.cost).toFixed(4)}` : ''),
    );
  }
  lines.push(run.ok && gate.ok
    ? 'Reply "ship it" to merge, or "rework <note>" to try again.'
    : 'Reply "rework <note>" to try again.');
  await progress.stop();
  if (ctx) ctx.taskBubble = progress.bubbleId();

  // One cheap reflection call turns this run into at most one durable rule.
  // The full harness2 loop is only started in the background after a failed
  // gate or a rework, at most once per AUTO_TUNE_HOURS.
  let harnessNote = '';
  if (reflectionEnabled(values)) {
    const reflected = await (ctx.reflectTask ?? reflectAfterTask)({
      values,
      llm: ctx.llm,
      task: entry.text,
      gate,
      speech: summary,
      changed: changedNames,
      rework,
      log: ctx.log,
    }).catch((error) => ({ applied: false, reason: error?.message ?? String(error) }));
    if (reflected?.applied) harnessNote = `Harness updated: added a rule to ${reflected.file}.`;
  }
  let autoTuneNote = '';
  if (autoTuneEnabled(values) && (!gate.ok || rework)) {
    const started = await (ctx.startAutoTune ?? maybeStartAutoTune)({
      values,
      ctx,
      task: entry.text,
      gatePassed: gate.ok,
      rework,
    }).catch((error) => ({ started: false, reason: error?.message ?? String(error) }));
    if (started?.started) {
      autoTuneNote = 'Started a background harness tune for this run (results in .gatelane/tune).';
    }
  }

  const spentAfter = await todaySpend(values, ctx).catch(() => spend);
  const moneyAfter = capState({ spend: spentAfter });
  if (moneyAfter.level === 'soft' || moneyAfter.level === 'near') {
    if (!(await warnedToday(values, moneyAfter.level, ctx))) {
      await markWarned(values, moneyAfter.level, ctx);
      lines.push(moneyAfter.message);
    }
  }
  if (moneyAfter.caps && (moneyAfter.caps.soft > 0 || moneyAfter.caps.hard > 0)) lines.push(describeSpend(spentAfter));
  if (harnessNote) lines.push(harnessNote);
  if (autoTuneNote) lines.push(autoTuneNote);

  let reply = lines.join('\n');

  const minutes = (Date.now() - (startedAtRef.value || Date.now())) / 60_000;
  await recordRun(values, { minutes }, ctx);

  const logged = await writeRunLog(values, {
    task: entry.text,
    agent: run.output,
    gate: `${gate.ok ? 'passed' : 'failed'} - ${gate.output || ''}`,
    git: commitNote,
    reply: lines.join('\n'),
  });
  // The full agent log, including token counts, stays in the run log. `logs` sends it.

  // Screenshots the agent left in this branch's evidence folder go to the chat.
  if (evidence.dir && (ctx.telegram?.sendPhoto || ctx.telegram?.sendVideo)) {
    const posted = await postRunMedia(ctx, {
      dir: evidence.dir,
      sinceMs: startedAt,
      caption: `${entry.text.split('\n')[0].slice(0, 60)} · ${branch}`,
    });
    if (posted) reply += `\n${posted} screenshot${posted === 1 ? '' : 's'} posted.`;
  }

  if (parallel) reply = `Ran in parallel (${state?.openTasks ?? 0} still open).\n${reply}`;

  if (source && entry.remote && run.ok && gatePassed) {
    const done = await source.complete(entry.remote, {
      summary: lines.join('\n'),
      branch,
      gates: `${values.GATE_COMMAND} ${gate.ok ? 'passed' : 'failed'}`,
    });
    if (!done.ok) reply += `\n\nCould not update the task: ${done.error}`;
  }
  reply += `\n\n${await queueSummary(ctx)}`;
  if (queuePushed) reply += queuePushed;
  return reply;
}

async function queueSummary(ctx) {
  if (ctx.source?.list) {
    const listed = await ctx.source.list({ status: 'approved' });
    if (!listed.ok) return `Could not read the queue: ${listed.error}`;
    return `approved there: ${listed.tasks?.length ?? 0}`;
  }
  const queue = await readQueueFile(ctx.values, ctx);
  if (!queue.ok) return queue.error;
  const counts = queueCounts(queue.text);
  if (!counts.ok) return counts.error;
  return `approved ${counts.approved} · in progress ${counts.inProgress} · done ${counts.done} · backlog ${counts.backlog}`;
}

// One bubble that grows while the turn runs. The first text goes out after a
// short beat (so the user sees something), edits are coalesced to at most one
// every ~1.1s so Telegram's per-chat limit is not hit, and the tool activity is
// carried as a dim status line until the final answer replaces it.
const LIVE_EDIT_MS = 1100;
const LIVE_TICK_MS = 5000;
const LIVE_START_MS = 2500;

function cleanStatusNote(value, max = 110) {
  const clean = String(value ?? '').replace(/\s+/g, ' ').replace(/[*_`~[\]()#>]/g, '').trim();
  return clean.length > max ? `…${clean.slice(-max)}` : clean;
}

function shortNote(value, max = 52) {
  const clean = String(value ?? '').replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function tailNote(value, max = 90) {
  const clean = String(value ?? '').replace(/\s+/g, ' ').trim();
  return clean.length > max ? `…${clean.slice(-max)}` : clean;
}

// Turn a tool call into one short line a person can read at a glance on a
// phone ("reading bridge/src/runs.mjs", "running npm test"). Never the raw
// arguments or tool output: the live bubble is a progress signal, not a log.
export function toolActivity(name, input) {
  const raw = String(name ?? '').trim();
  const tool = raw.toLowerCase().replace(/^.*[./:]/, '');
  const args = input && typeof input === 'object' ? input : {};
  const pick = (...keys) => {
    for (const key of keys) {
      const value = args[key];
      if (typeof value === 'string' && value.trim()) return value.trim();
    }
    return '';
  };
  const command = pick('command', 'cmd', 'script');
  const path = pick('path', 'file_path', 'file', 'target', 'filename');
  const pattern = pick('pattern', 'query', 'q');
  const url = pick('url', 'href');
  let label;
  if (/^(terminal|bash|shell|run_command|run|exec|execute|command)$/.test(tool)) {
    label = command ? `running ${shortNote(command.split('\n')[0])}` : 'running a command';
  } else if (/^(read_file|read|view_file|cat)$/.test(tool)) {
    label = path ? `reading ${shortNote(path)}` : 'reading a file';
  } else if (/^(write_file|write|create_file|save_file)$/.test(tool)) {
    label = path ? `writing ${shortNote(path)}` : 'writing a file';
  } else if (/^(patch|edit_file|edit|replace|multiedit|apply_patch)$/.test(tool)) {
    label = path ? `editing ${shortNote(path)}` : 'editing a file';
  } else if (/^(search_files|grep|rg|ripgrep|search)$/.test(tool)) {
    label = pattern ? `searching for "${shortNote(pattern, 38)}"` : 'searching files';
  } else if (/^(glob|find_files|list_dir|list_files|ls)$/.test(tool)) {
    label = 'finding files';
  } else if (/^web_search$/.test(tool)) {
    label = pattern ? `searching the web for "${shortNote(pattern, 38)}"` : 'searching the web';
  } else if (/^(web_extract|fetch|fetch_url|open_url)$/.test(tool)) {
    label = url ? `reading ${shortNote(url.replace(/^https?:\/\//, ''), 46)}` : 'reading a web page';
  } else if (/^(delegate_task|subagent|spawn_agent)$/.test(tool)) {
    label = 'delegating a subtask';
  } else if (/^(execute_code|run_code)$/.test(tool)) {
    label = 'running code';
  } else if (/^(browser_exec|browser|computer_use)$/.test(tool)) {
    label = 'using the browser';
  } else if (/^(todo_list|plan)$/.test(tool)) {
    label = 'updating the plan';
  } else if (/^(vision_analyze|analyze_image)$/.test(tool)) {
    label = 'looking at an image';
  } else {
    label = shortNote(raw.replace(/[_-]+/g, ' '), 52) || 'working';
  }
  return shortNote(label, 86);
}

function reasoningSnippet(payload) {
  const raw = payload?.accumulated ?? payload?.text ?? payload?.reasoning ?? payload?.delta ?? '';
  return cleanStatusNote(raw);
}

function elapsedLabel(startedAt) {
  const seconds = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

function saveProgress(ctx, progress) {
  if (!ctx?.state) return;
  ctx.state.progress = progress || null;
  if (!ctx.values) return;
  saveState(ctx.values, stateSnapshot(ctx.state)).catch((error) => {
    ctx.log?.(`could not save progress: ${error?.message ?? error}`);
  });
}

function liveReply(telegram, { replyTo = 0, ctx = null, resume = null, title = '', request = '' } = {}) {
  if (!telegram?.send) {
    return {
      push() {},
      tool() {},
      reasoning() {},
      status() {},
      reset() {},
      summary() { return ''; },
      async finish() { return false; },
    };
  }
  const resumed = Boolean(resume && typeof resume === 'object');
  const taskTitle = String(
    title || (resumed ? resume.title ?? '' : '') || (ctx?.state?.active?.kind === 'task' ? ctx.state.active.text ?? '' : ''),
  )
    .split('\n')[0]
    .trim()
    .slice(0, 60);
  const requestLabel = String(
    request || (resumed ? resume.title ?? '' : '') || ctx?.state?.active?.text || '',
  )
    .split('\n')[0]
    .trim()
    .slice(0, 60);
  const timing = ctx?.liveTiming && typeof ctx.liveTiming === 'object' ? ctx.liveTiming : {};
  const editMs = Number(timing.editMs) >= 0 ? Number(timing.editMs) : LIVE_EDIT_MS;
  const tickMs = Number(timing.tickMs) > 0 ? Number(timing.tickMs) : LIVE_TICK_MS;
  const startMs = Number(timing.startMs) > 0 ? Number(timing.startMs) : LIVE_START_MS;
  let messageId = resumed && Number(resume.bubbleId) > 0 ? Number(resume.bubbleId) : null;
  let text = resumed && typeof resume.text === 'string' ? resume.text : '';
  let status = resumed ? String(resume.step ?? resume.status ?? '') : '';
  let timer = null;
  let chain = Promise.resolve();
  let lastEditAt = 0;
  let startedAt = resumed && Number(resume.startedAt) > 0 ? Number(resume.startedAt) : Date.now();
  let stepCount = resumed ? Math.max(0, Number(resume.stepCount) || 0) : 0;
  let lastReasoning = '';
  let heartbeat = null;
  let notifier = null;
  let starter = null;
  let lastSavedAt = 0;
  let done = false;
  let warned = '';

  const progressRecord = () => ({
    kind: taskTitle ? 'task' : 'chat',
    chatId: String(ctx?.chatId ?? ctx?.state?.active?.chatId ?? '').trim(),
    bubbleId: Number(messageId) || 0,
    title: taskTitle,
    stepCount,
    step: status,
    text: text.slice(-2000),
    startedAt,
  });
  const persistProgress = (force = false) => {
    if (!ctx) return;
    if (!messageId) return;
    const now = Date.now();
    if (!force && now - lastSavedAt < 1000) return;
    lastSavedAt = now;
    saveProgress(ctx, progressRecord());
  };
  // The live bubble always carries the elapsed clock and current step, so it
  // never looks frozen even while the model streams a long answer or thinks.
  const statusLine = () => `_${status || 'Working…'} · ${elapsedLabel(startedAt)}_`;
  const draft = () => {
    const full = text.trim();
    if (full.length <= 2500) return full;
    // Keep the clock/step line visible: Telegram edits show the first chunk, so
    // a huge draft would otherwise hide the status at the end.
    return `${full.slice(0, 1750)}…\n…${full.slice(-700)}`;
  };
  const subject = () => {
    if (taskTitle) {
      const snippet = text.trim() ? cleanStatusNote(tailNote(text, 90), 90) : '';
      const detail = status
        ? `${status}${snippet ? ` · "${snippet}"` : ''}`
        : snippet
          ? `"${snippet}"`
          : '';
      return `Working on: ${taskTitle} · ${elapsedLabel(startedAt)}${detail ? `\n_${detail}_` : ''}`;
    }
    const body = draft();
    if (!body) return statusLine();
    return `${body}\n\n${statusLine()}`;
  };
  const progressSummary = () => {
    const what = taskTitle || requestLabel;
    const lines = [];
    if (taskTitle) {
      lines.push(`Working on: ${taskTitle} · ${elapsedLabel(startedAt)}`);
      if (status) lines.push(status);
      const snippet = text.trim() ? cleanStatusNote(tailNote(text, 90), 90) : '';
      if (snippet) lines.push(snippet);
      return lines.join('\n');
    }
    lines.push(`Still working${what ? `: ${shortNote(what, 60)}` : ''} · ${elapsedLabel(startedAt)}`);
    lines.push(status || 'Working…');
    return lines.join('\n');
  };
  const warn = (message) => {
    if (!message || message === warned) return;
    warned = message;
    ctx?.log?.(message);
  };
  const flush = () => {
    chain = chain.then(async () => {
      const flooded = Number(telegram?.floodRemaining?.() ?? 0);
      if (flooded > 0) {
        // Telegram said "retry after N": do not keep calling it every few
        // seconds (that only lengthens the flood wait); try again later.
        schedule(Math.min(60_000, Math.max(1_000, flooded)));
        return;
      }
      const body = subject().trim();
      if (!body) return;
      if (!messageId) {
        const [first] = splitForTelegram(body);
        const sent = await telegram.send(first ?? body, { replyTo });
        messageId = sent?.result?.message_id ?? null;
        lastEditAt = Date.now();
        if (!sent?.ok) warn(`live status send failed: ${sent?.error ?? 'unknown error'}`);
        persistProgress(true);
        return;
      }
      if (Date.now() - lastEditAt < editMs) {
        // A quick tool step can arrive right after the previous edit; keep the
        // pending update instead of dropping it, so the step is never missed.
        schedule(editMs - (Date.now() - lastEditAt));
        return;
      }
      if (telegram.edit) {
        const edited = await telegram.edit(messageId, body);
        lastEditAt = Date.now();
        if (edited && edited.ok === false) {
          const error = String(edited.error ?? 'unknown error');
          if (/message to edit not found|message can't be edited|message not found/i.test(error)) {
            // The old bubble was deleted or can no longer be edited: replace it
            // with a fresh status message instead of silently stopping updates.
            warn(`live status bubble was gone (${error}); posting a new one`);
            messageId = null;
            lastSavedAt = 0;
            schedule(0);
          } else {
            warn(`live status edit failed: ${error}`);
          }
        }
        persistProgress();
      }
    }).catch((error) => {
      warn(`live status update failed: ${error?.message ?? error}`);
    });
    return chain;
  };
  const schedule = (ms = 400) => {
    startTimers();
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      flush();
    }, ms);
    timer.unref?.();
  };
  const sendHeartbeat = () => {
    if (done || !telegram?.send) return;
    if (Number(telegram?.floodRemaining?.() ?? 0) > 0) return;
    const body = `${progressSummary()}`.trim();
    if (!body) return;
    const send = async () => {
      if (done) return;
      const message = await withUsageFooter(ctx?.values ?? {}, body).catch(() => body);
      if (done) return;
      const sent = await telegram.send(message).catch((error) => ({ ok: false, error: error?.message ?? String(error) }));
      if (sent && sent.ok === false) warn(`status update failed: ${sent.error ?? 'unknown error'}`);
    };
    void send();
  };
  function startTimers() {
    if (!starter && !messageId && !status && !text.trim()) {
      // A turn can spend a while thinking before its first tool call. Show a
      // small bubble then, and refresh the elapsed time so it never looks dead.
      starter = setTimeout(() => {
        starter = null;
        if (!text.trim() && !status) status = 'Working…';
        schedule(0);
      }, startMs);
      starter.unref?.();
    }
    if (!heartbeat) {
      heartbeat = setInterval(() => {
        if (!done && (status || messageId || text.trim())) schedule(0);
      }, tickMs);
      heartbeat.unref?.();
    }
    if (!notifier) {
      const every = heartbeatIntervalMs(ctx?.values ?? {});
      if (every > 0) {
        notifier = setInterval(() => {
          if (!done) sendHeartbeat();
        }, every);
        notifier.unref?.();
      }
    }
  }
  startTimers();
  if (resumed && messageId) schedule(0);

  const api = {
    push(delta) {
      const add = String(delta ?? '');
      if (!add) return;
      // Keep the current step and elapsed clock while the answer streams; the
      // old code cleared the status here, which froze the bubble on partial text.
      text += add;
      schedule();
    },
    tool(name, input) {
      const hasInput = input && typeof input === 'object' && Object.keys(input).length > 0;
      const label = cleanStatusNote(
        hasInput ? toolActivity(name, input) : String(name ?? '').replace(/_/g, ' '),
        90,
      ).trim();
      if (!label) return;
      stepCount += 1;
      status = `Step ${stepCount}: ${label}${label.endsWith('…') ? '' : '…'}`;
      schedule(300);
    },
    reasoning(payload) {
      const snippet = reasoningSnippet(payload);
      if (snippet) lastReasoning = snippet;
      if (text.trim()) return;
      status = lastReasoning ? `Thinking: ${lastReasoning}…` : status || 'Thinking…';
      schedule(0);
    },
    status(note) {
      status = cleanStatusNote(note, 140);
      if (status) schedule(300);
    },
    summary() {
      return progressSummary();
    },
    // A cut-off model reply is not the answer. Drop it before the retry, so the
    // next turn does not grow onto the error text. The elapsed clock and step
    // count belong to the turn, not just the attempt, so they stay.
    reset() {
      text = '';
      status = '';
      stepCount = 0;
      lastReasoning = '';
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    },
    // A new message arrived while this turn is running. Move the live status
    // under it so the user never has to scroll up, leave a pointer in the old
    // bubble, and keep editing the newest bubble until the turn ends or asks
    // for the user.
    async retarget(replyToId) {
      const target = Number(replyToId) || 0;
      if (!target || done) return false;
      chain = chain.then(async () => {
        if (done || target === replyTo) return;
        const oldId = messageId;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        messageId = null;
        replyTo = target;
        lastEditAt = 0;
        lastSavedAt = 0;
        if (oldId && telegram.edit) {
          const pointer = taskTitle
            ? `Working on: ${taskTitle} · moved to the newest message ↓`
            : 'Still working — status is in the newest message ↓';
          await telegram.edit(oldId, pointer).catch(() => {});
        }
        const body = subject().trim();
        if (!body) return;
        const [first] = splitForTelegram(body);
        const sent = await telegram.send(first ?? body, { replyTo });
        messageId = sent?.result?.message_id ?? null;
        lastEditAt = Date.now();
        persistProgress(true);
      }).catch(() => {});
      return chain;
    },
    async finish(finalText, { cancelled = false } = {}) {
      done = true;
      if (ctx && ctx.activeProgress === api) ctx.activeProgress = null;
      const final = String(finalText ?? '').trim() || (cancelled ? 'Stopped.' : '');
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (starter) {
        clearTimeout(starter);
        starter = null;
      }
      if (heartbeat) {
        clearInterval(heartbeat);
        heartbeat = null;
      }
      if (notifier) {
        clearInterval(notifier);
        notifier = null;
      }
      await chain.catch(() => {});
      if (!final) return false;
      text = final;
      status = '';
      const chunks = splitForTelegram(final);
      const buttons = typeof ctx?.voiceButtons === 'function' ? ctx.voiceButtons() : null;
      const remember = (id) => {
        try {
          ctx?.noteReply?.(id, final);
        } catch {
          // the button fallback still works without the in-memory map
        }
      };
      if (!messageId) {
        const sent = await telegram.send(chunks[0] ?? final, {
          replyTo,
          ...(chunks.length === 1 && buttons ? { buttons } : {}),
        });
        let lastSent = sent;
        for (let i = 1; i < chunks.length; i += 1) {
          lastSent = await telegram.send(chunks[i], {
            ...(i === chunks.length - 1 && buttons ? { buttons } : {}),
          });
        }
        remember(lastSent?.result?.message_id ?? sent?.result?.message_id);
        return Boolean(sent?.ok);
      }
      if (telegram.edit) {
        await telegram.edit(messageId, chunks[0] ?? final, chunks.length === 1 && buttons ? { buttons } : {});
      }
      let lastSent = { result: { message_id: messageId } };
      for (let i = 1; i < chunks.length; i += 1) {
        lastSent = await telegram.send(chunks[i], {
          ...(i === chunks.length - 1 && buttons ? { buttons } : {}),
        });
      }
      remember(lastSent?.result?.message_id ?? messageId);
      return true;
    },
  };
  if (ctx) ctx.activeProgress = api;
  return api;
}

// A small progress bubble for a task run: it appears shortly after the task
// starts, shows the current tool step and elapsed time, and is edited in place
// every few seconds. Never raw JSON or tool output; the final reply comes
// separately.
function taskProgress(ctx, title) {
  const telegram = ctx.telegram;
  if (!telegram?.send || !telegram?.edit) {
    return {
      output() {},
      stop() {},
      bubbleId() { return null; },
      summary() { return ''; },
      async finish() { return false; },
      async retarget() { return false; },
    };
  }
  const label = String(title ?? '').split('\n')[0].slice(0, 60);
  const started = Date.now();
  let messageId = null;
  let replyTo = Number(ctx?.replyTo ?? ctx?.messageId) || 0;
  let stopped = false;
  let step = '';
  let lastText = '';
  let narration = '';
  let stepCount = 0;
  let buffer = '';
  let timer = null;
  let drawTimer = null;
  let firstTimer = null;
  let lastSent = '';
  let lastSavedAt = 0;
  let chain = Promise.resolve();
  const persistProgress = (force = false) => {
    if (!ctx?.state) return;
    const now = Date.now();
    if (!force && now - lastSavedAt < 1000) return;
    lastSavedAt = now;
    saveProgress(ctx, {
      kind: 'task',
      chatId: String(ctx.chatId ?? ctx.state.active?.chatId ?? '').trim(),
      bubbleId: Number(messageId) || 0,
      title: label,
      stepCount,
      step,
      text: lastText,
      startedAt: started,
    });
  };
  persistProgress(true);
  const scheduleDraw = (ms = 500) => {
    if (!timer || drawTimer) return;
    drawTimer = setTimeout(() => {
      drawTimer = null;
      void draw();
    }, ms);
    drawTimer.unref?.();
  };
  const consumeLine = (rawLine) => {
    const line = String(rawLine ?? '').trim();
    if (!line.startsWith('{')) return;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    // Hermes `--format stream-json`: one tool_use when a tool starts (with its
    // input), then text deltas as it writes the answer.
    if (parsed?.type === 'tool_use') {
      const name = String(parsed.name ?? parsed.toolName ?? '').trim();
      if (name) {
        stepCount += 1;
        step = `Step ${stepCount}: ${cleanStatusNote(toolActivity(name, parsed.input), 90)}`;
        persistProgress(true);
        scheduleDraw(300);
      }
      return;
    }
    if (parsed?.type === 'text' && typeof parsed.text === 'string' && parsed.text.trim()) {
      narration = tailNote(`${narration} ${parsed.text}`, 90);
      lastText = cleanStatusNote(narration, 90);
      persistProgress();
      scheduleDraw(1200);
      return;
    }
    if (parsed?.type !== 'agent_event' && parsed?.type !== 'say') return;
    const inner = parsed.event && typeof parsed.event === 'object' ? parsed.event : parsed;
    const kind = String(inner?.type ?? '');
    const contentType = String(inner?.contentType ?? '');
    if (contentType === 'text' && kind === 'content_start' && inner?.text) {
      lastText = cleanStatusNote(inner.text, 90);
      scheduleDraw(600);
    }
    const tool = String(inner?.toolName ?? inner?.name ?? '');
    if (tool && (kind === 'tool' || kind.includes('tool'))) {
      stepCount += 1;
      step = `Step ${stepCount}: ${cleanStatusNote(
        toolActivity(tool, inner?.input ?? inner?.inputs ?? inner?.arguments),
        90,
      )}`;
      persistProgress(true);
      scheduleDraw(300);
    }
  };
  const body = () => {
    const detail = step
      ? `${step}${lastText ? ` · "${lastText}${lastText.length >= 90 ? '…' : ''}"` : ''}`
      : lastText
        ? `${lastText}${lastText.length >= 90 ? '…' : ''}`
        : '';
    return `Working on: ${label} · ${elapsedLabel(started)}${detail ? `\n_${detail}_` : ''}`;
  };
  const draw = () => {
    chain = chain.then(async () => {
      if (stopped) return;
      const text = body();
      if (messageId && text === lastSent) return;
      if (!messageId) {
        const sent = await telegram.send(text, replyTo ? { replyTo } : undefined);
        messageId = sent?.result?.message_id ?? null;
        persistProgress(true);
      } else {
        await telegram.edit(messageId, text);
        persistProgress();
      }
      lastSent = text;
    }).catch(() => {});
    return chain;
  };
  timer = setInterval(() => void draw(), 5000);
  timer.unref?.();
  firstTimer = setTimeout(() => void draw(), 2000);
  firstTimer.unref?.();
  const api = {
    output(chunk) {
      buffer += String(chunk ?? '');
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        consumeLine(line);
      }
      if (buffer.length > 50_000) buffer = buffer.slice(-10_000);
    },
    async retarget(replyToId) {
      const target = Number(replyToId) || 0;
      if (!target || stopped) return false;
      chain = chain.then(async () => {
        if (stopped || target === replyTo) return;
        const oldId = messageId;
        if (drawTimer) clearTimeout(drawTimer);
        drawTimer = null;
        messageId = null;
        replyTo = target;
        lastSent = '';
        if (oldId) {
          await telegram.edit(oldId, `Working on: ${label} · moved to the newest message ↓`).catch(() => {});
        }
        const text = body();
        const sent = await telegram.send(text, { replyTo });
        messageId = sent?.result?.message_id ?? null;
        lastSent = text;
        persistProgress(true);
      }).catch(() => {});
      return chain;
    },
    async stop() {
      stopped = true;
      if (ctx && ctx.activeProgress === api) ctx.activeProgress = null;
      if (timer) clearInterval(timer);
      timer = null;
      if (drawTimer) clearTimeout(drawTimer);
      drawTimer = null;
      if (firstTimer) clearTimeout(firstTimer);
      firstTimer = null;
      await chain.catch(() => {});
    },
    bubbleId() {
      return messageId;
    },
    summary() {
      const detail = [step, lastText ? `"${lastText}"` : ''].filter(Boolean).join(' · ');
      return `Working on: ${label} · ${elapsedLabel(started)}${detail ? `\n${detail}` : ''}`;
    },
    async finish(text) {
      stopped = true;
      if (ctx && ctx.activeProgress === api) ctx.activeProgress = null;
      if (timer) clearInterval(timer);
      timer = null;
      if (drawTimer) clearTimeout(drawTimer);
      drawTimer = null;
      if (firstTimer) clearTimeout(firstTimer);
      firstTimer = null;
      await chain.catch(() => {});
      if (!messageId) return false;
      const result = await telegram.edit(messageId, text || `Finished: ${label}`).catch(() => null);
      return Boolean(result?.ok);
    },
  };
  if (ctx) ctx.activeProgress = api;
  return api;
}

export function chatInstruction(values = {}) {
  const repos = workRepos(values);
  const queue = queuePaths(values).file;
  const parts = [
    CODE_RULE,
    CRON_RULE,
    'Their latest message is the task. Carry it out, including running the commands that produce the result they asked for.',
    'The queue lists other work. It does not replace, postpone, or narrow what they just asked. If they ask for something the queue calls finished or out of scope, do that thing anyway.',
    'Keep chat messages short: report what changed and the result instead of pasting whole files, diffs, or command output. Read only the files you need and do not re-read work already in context.',
  ];
  if (repos.length) parts.push(`The code is in ${repos.join(', ')}.`);
  if (queue) parts.push(`The queue file is ${queue}.`);
  const base = parts.join(' ');
  return tokenSavingsEnabled(values) ? `${base}\n\n${toolRunnerNote(TOOL_RUNNER)}` : base;
}

const MODEL_FETCH_TRIES = 3;

// A message whose fresh sessions keep crossing SESSION_MAX_INPUT_TOKENS is not
// failed. After this many mid-turn rotations the session that is running is
// allowed to finish the turn; Cline's own compaction keeps its context bounded.
const MAX_CONTEXT_ROTATIONS = 3;

async function runCliChat(ctx, text, { live = null, flags = null } = {}) {
  const { values } = ctx;
  const sleep = sleepOf(ctx);
  const minutes = chatTimeoutMinutes(values);
  const backend = agentBackend(values);
  const hermes = backend === 'hermes';
  const key = chatKey(ctx);
  let prompt = String(text ?? '').trim();
  if (hermes && ctx.state) {
    const maxTurns = sessionMaxTurns(values);
    const turns = Number(ctx.state.sessionTurns?.[key] ?? 0);
    const maxInput = sessionMaxInputTokens(values);
    const usage = ctx.state.sessionUsage?.[key];
    const overInput = maxInput > 0 && Number(usage?.maxInputTokens ?? 0) >= maxInput;
    const overTurns = maxTurns > 0 && turns >= maxTurns;
    if (overInput || overTurns) {
      rotateHermesSession(
        ctx,
        key,
        overInput
          ? `hermes session context reached ${usage.maxInputTokens} input tokens (cap ${maxInput}); starting a fresh one`
          : `hermes session reached ${maxTurns} turns; starting a fresh one`,
      );
      // Same handoff the Cline hub uses: an LLM summary of the compacted
      // recent chat when a model is available, the compact longest-kept turns
      // otherwise. The fresh session starts with enough context to continue.
      const handoff = await buildHandoff(ctx).catch(() => hermesHandoff(ctx));
      prompt = continueAfterRotate(prompt, handoff);
    }
  }
  let chatSystem = chatInstruction(values);
  if (hermes) {
    // --ignore-rules skips Hermes's own AGENTS.md/memory injection so the
    // rulebook is not paid for twice. Put the repo rules back into the chat
    // prompt, as a digest when savings are on, so chat still follows them.
    const ruleBook = await readRulesWithSource(values, ctx).catch(() => ({ text: '', where: '.clinerules/AGENTS.md' }));
    if (ruleBook.text.trim()) {
      const shown = tokenSavingsEnabled(values)
        ? rulesDigest(ruleBook.text, { where: ruleBook.where })
        : ruleBook.text;
      chatSystem = `${chatSystem}\n\n# Project rules (from .clinerules/AGENTS.md)\n${shown}`;
    }
    const graph = codeGraphNote(workRepos(values));
    if (graph) chatSystem = `${chatSystem}\n\n# Code graph\n${graph}`;
  }
  const noteHermesTurn = () => {
    if (!hermes || !ctx.state) return;
    if (!ctx.state.sessionTurns || typeof ctx.state.sessionTurns !== 'object') ctx.state.sessionTurns = {};
    ctx.state.sessionTurns[key] = (Number(ctx.state.sessionTurns[key]) || 0) + 1;
    if (ctx.values) saveState(ctx.values, stateSnapshot(ctx.state)).catch(() => {});
  };
  let sessionRestarted = false;
  for (let attempt = 1; attempt <= MODEL_FETCH_TRIES; attempt++) {
    let streamBuffer = '';
    const onOutput = hermes
      ? (chunk) => {
          streamBuffer += String(chunk ?? '');
          let newline;
          while ((newline = streamBuffer.indexOf('\n')) >= 0) {
            const line = streamBuffer.slice(0, newline).trim();
            streamBuffer = streamBuffer.slice(newline + 1);
            if (!line.startsWith('{')) continue;
            try {
              const event = JSON.parse(line);
              if (event?.type === 'text' && typeof event.text === 'string' && event.text) {
                live?.push?.(event.text);
                continue;
              }
              if (event?.type !== 'tool_use') continue;
              const name = String(event.name ?? event.toolName ?? 'tool').trim() || 'tool';
              if (flags) flags.sawTool = true;
              live?.tool?.(name, event.input);
            } catch {
              // a partial or non-event line
            }
          }
        }
      : undefined;
    const usageFile = hermes ? hermesUsagePath() : '';
    const args = hermes
      ? (ctx.buildArgs ?? buildHermesArgs)(
          hermesOptions(values, prompt, {
            timeoutMinutes: minutes,
            system: chatSystem,
            sessionName: hermesSessionFor(ctx, key),
            usageFile,
          }),
        )
      : (ctx.buildArgs ?? buildClineArgs)({
          ...clineOptions(values, prompt, { timeoutMinutes: minutes }),
          system: chatInstruction(values),
          thinking: reasoningEffort(values),
          act: true,
        });
    const run = await (ctx.runCline ?? runCline)({
      args,
      cwd: sessionCwd(values),
      command: agentCommand(values, backend),
      label: backend,
      timeoutMs: minutes * 60_000,
      mergeStderr: !hermes,
      env: hermes ? hermesEnv(values) : process.env,
      onOutput,
      onChild: (child) => {
        if (ctx.state) ctx.state.childKill = () => child.kill('SIGTERM');
      },
    });
    if (flags) flags.failed = !run.ok;
    const stream = hermes ? parseHermesStream(run.output) : null;
    if (stream?.sawTool && flags) flags.sawTool = true;
    let cliUsage;
    if (hermes) {
      // The usage file carries the turn's estimated cost and reasoning tokens
      // (stream-json's result event has tokens but no cost); the stream stays
      // as the fallback when the file was not written.
      const fromFile = await extractHermesUsage(usageFile);
      cliUsage = fromFile.ok ? fromFile : stream.usage;
    } else {
      cliUsage = extractCliUsage(run.output);
    }
    if (cliUsage.ok) {
      recordCliSessionUsage(ctx.state, chatKey(ctx), cliUsage);
      await recordCostUsage(values, cliUsage).catch(() => {});
    }
    const speech = hermes ? stream.speech : agentSpeech(run.output);
    const failure = speech || run.error || '';
    // A turn lost in a crash/restart leaves the named Hermes session fenced
    // behind an "unknown" admission: one-shot chat refuses with exit 3 and
    // "Your message was not sent" until the session is discarded. Start a
    // fresh session and send the message again instead of answering every
    // later turn with "Stopped before answering.". Exit 3 is Hermes's refusal
    // code for a named session, so it heals even when the text is missing.
    const refused =
      /Your message was not sent|hermes sessions discard/.test(String(run.output ?? ''))
      || (Number(run.exitCode) === 3 && !speech);
    if (hermes && !sessionRestarted && !run.ok && !run.timedOut && refused) {
      sessionRestarted = true;
      rotateHermesSession(ctx, key, 'hermes session had an unfinished lost turn; starting a fresh one');
      const handoff = await buildHandoff(ctx).catch(() => hermesHandoff(ctx));
      prompt = continueAfterRotate(prompt, handoff);
      continue;
    }
    if (modelFetchReset(failure)) {
      if (attempt < MODEL_FETCH_TRIES) {
        const wait = hubRetryDelayMs(attempt);
        ctx.log?.(`model response was cut off; retrying in ${Math.round(wait / 1000)}s`);
        await sleep(wait);
        continue;
      }
      noteHermesTurn();
      return 'The model connection dropped before the answer arrived. Send that again.';
    }
    noteHermesTurn();
    if (speech) return speech;
    if (!run.ok) ctx.log?.(`agent run failed: ${run.error || 'no exit code'}`);
    // A turn cut off by the chat timeout is not an answer. Rotate the named
    // session so the abandoned tool transcript is not re-sent on every later
    // message (it grows past the input cap and makes each retry slower), and
    // say how long it ran instead of the generic line.
    if (hermes && run.timedOut) {
      const waited = minutes > 0 ? ` after ${minutes} min` : '';
      rotateHermesSession(ctx, key, `chat turn stopped${waited} before answering; starting a fresh session`);
      return `Stopped${waited} before answering. Send that again to continue in a fresh session.`;
    }
    // Local error details stay in the bridge log; the chat gets a plain line.
    return run.ok
      ? 'The model finished without a reply of its own. Send /retry or send that again.'
      : 'Stopped before answering. Send /retry or send that again.';
  }
}

function sleepOf(ctx) {
  return ctx.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
}

function sameLock(left, right) {
  return Boolean(left && right && left.url === right.url && left.authToken === right.authToken);
}

function hubIsOpen(client) {
  if (!client) return false;
  if (typeof client.isOpen !== 'function') return true;
  return client.isOpen();
}

function dropHubClient(ctx) {
  const client = ctx.hubClient;
  ctx.hubClient = null;
  ctx.hubLock = null;
  try {
    client?.close?.();
  } catch {
    // already gone
  }
}

// A live socket is kept. A closed one is dropped so the next turn opens a new
// connection, including after sleep or a Cline hub restart.
export function dropStaleHub(ctx) {
  if (!ctx?.hubClient) return false;
  if (typeof ctx.hubClient.isOpen === 'function' && !ctx.hubClient.isOpen()) {
    dropHubClient(ctx);
    return true;
  }
  return false;
}

function hubWaitAttempts(ctx) {
  if (Number.isInteger(ctx.hubWaitAttempts) && ctx.hubWaitAttempts > 0) return ctx.hubWaitAttempts;
  if (ctx.sawHubLock || ctx.state?.active) return 8;
  return 3;
}

async function ensureHub(ctx) {
  const lock = await (ctx.readHubLock ?? readHubLock)();
  if (!lock) return null;
  ctx.sawHubLock = true;
  const cwd = sessionCwd(ctx.values);
  if (ctx.hubClient && hubIsOpen(ctx.hubClient) && sameLock(ctx.hubLock, lock)) {
    return ctx.hubClient;
  }
  dropHubClient(ctx);
  const client = await (ctx.connectHub ?? connectHub)({
    ...lock,
    WebSocket: ctx.WebSocket,
    cwd,
    workspaceRoot: cwd,
  });
  ctx.hubClient = client;
  ctx.hubLock = lock;
  return client;
}

async function ensureHubReady(ctx) {
  const sleep = sleepOf(ctx);
  const attempts = hubWaitAttempts(ctx);
  for (let i = 0; i < attempts; i++) {
    if (ctx.state?.hubCancel || ctx.state?.stopping) return null;
    try {
      const client = await ensureHub(ctx);
      if (client) return client;
    } catch (error) {
      dropHubClient(ctx);
      ctx.log?.(`hub connect failed: ${error?.message ?? error}`);
      if (!hubDropped(error) && i === attempts - 1) throw error;
    }
    if (i === attempts - 1) return null;
    const wait = hubRetryDelayMs(i + 1);
    ctx.log?.(`hub not ready; retrying in ${Math.round(wait / 1000)}s`);
    await sleep(wait);
  }
  return null;
}

function sessionIdFrom(reply) {
  return String(reply?.payload?.session?.sessionId ?? reply?.payload?.sessionId ?? '').trim();
}

const DEAD_SESSION = new Set(['failed', 'ended', 'closed', 'stopped', 'cancelled', 'canceled']);

// A lookup can still return a session the hub will not accept a message for.
// That is a closed session: the next message opens a new one.
function liveSessionId(reply) {
  const id = sessionIdFrom(reply);
  if (!id) return '';
  const record = reply?.payload?.session ?? reply?.payload ?? {};
  const status = String(record?.status ?? '').trim().toLowerCase();
  if (DEAD_SESSION.has(status)) return '';
  if (record?.ended_at || record?.endedAt) return '';
  return id;
}

function sessionMissing(error) {
  return /session not found/i.test(String(error?.message ?? error ?? ''));
}

function chatKey(ctx) {
  return String(ctx.chatId || ctx.values?.TELEGRAM_CHAT_ID || '').trim() || 'chat';
}

function chatSessions(state) {
  if (!state.sessions || typeof state.sessions !== 'object' || Array.isArray(state.sessions)) state.sessions = {};
  return state.sessions;
}

function rememberSession(ctx, sessionId) {
  const key = chatKey(ctx);
  const sessions = ctx.state ? chatSessions(ctx.state) : {};
  sessions[key] = sessionId;
  if (ctx.state) {
    ctx.state.clineSessionId = sessionId;
    ctx.state.activeChatId = key;
    if (!ctx.state.sessionSignatures || typeof ctx.state.sessionSignatures !== 'object') ctx.state.sessionSignatures = {};
    ctx.state.sessionSignatures[key] = sessionSignature(ctx.values);
  }
  if (ctx.values) {
    saveState(ctx.values, { ...stateSnapshot(ctx.state), sessions }).catch(() => {});
  }
  return sessionId;
}

async function openSession(ctx, client) {
  const { values } = ctx;
  const cwd = sessionCwd(values);
  const created = await client.command('session.create', actSessionConfig({
    cwd,
    workspaceRoot: cwd,
    provider: values.CLINE_PROVIDER || 'openrouter',
    model: values.CLINE_MODEL || values.OPENROUTER_CODING_MODEL || '',
    apiKey: values.OPENROUTER_API_KEY || '',
    systemPrompt: chatInstruction(values),
    reasoningEffort: reasoningEffort(values),
    enableSpawn: String(values.CHAT_ENABLE_SPAWN ?? '').toLowerCase() === 'true',
    enableTeams: String(values.CHAT_ENABLE_TEAMS ?? '').toLowerCase() === 'true',
    maxTokensPerTurn: chatMaxOutputTokens(values),
    compactionMode: values.CHAT_COMPACTION_STRATEGY || 'basic',
    preserveRecentTokens: 8000,
  }));
  const sessionId = sessionIdFrom(created);
  if (!sessionId) throw new Error('hub session create returned no session id');
  if (ctx.state) {
    if (!ctx.state.sessionUsage || typeof ctx.state.sessionUsage !== 'object') ctx.state.sessionUsage = {};
    ctx.state.sessionUsage[chatKey(ctx)] = blankUsage();
  }
  return rememberSession(ctx, sessionId);
}

async function ensureSession(ctx, client) {
  const key = chatKey(ctx);
  const sessions = ctx.state ? chatSessions(ctx.state) : {};
  let sessionId = String(sessions[key] ?? '').trim();
  if (sessionId) {
    let existing = null;
    try {
      existing = await client.command('session.get', undefined, sessionId);
    } catch (error) {
      if (hubDropped(error)) throw error;
      existing = null;
    }
    const live = liveSessionId(existing);
    if (!live) {
      delete sessions[key];
      sessionId = '';
    } else {
      const expectedModel = ctx.values.CLINE_MODEL || ctx.values.OPENROUTER_CODING_MODEL || ctx.values.LOCAL_LLM_MODEL || '';
      const sessionInfo = existing?.payload?.session ?? {};
      const actualModel = String(sessionInfo.model ?? sessionInfo.metadata?.model ?? existing?.payload?.model ?? '').trim();
      if (expectedModel && actualModel && actualModel !== expectedModel) {
        ctx.log?.(`session ${live} uses ${actualModel}; starting a fresh one on ${expectedModel}`);
        delete sessions[key];
        if (ctx.state?.sessionTurns) ctx.state.sessionTurns[key] = 0;
        sessionId = '';
        ctx.sessionRotated = true;
      } else {
        sessionId = live;
        if (ctx.state) {
          if (!ctx.state.sessionSignatures || typeof ctx.state.sessionSignatures !== 'object') ctx.state.sessionSignatures = {};
          if (!ctx.state.sessionSignatures[key]) ctx.state.sessionSignatures[key] = sessionSignature(ctx.values);
        }
      }
    }
  }
  if (!sessionId) sessionId = await openSession(ctx, client);
  else if (ctx.state) {
    ctx.state.clineSessionId = sessionId;
    ctx.state.activeChatId = key;
  }
  return sessionId;
}

async function speakOnSession(ctx, client, sessionId, text, live, delivery, flags, { canRotate = true } = {}) {
  const previous = ctx.state?.childKill;
  if (ctx.state) {
    ctx.state.childKill = () => {
      ctx.state.hubCancel = true;
      try {
        previous?.();
      } catch {
        // the previous killer is gone
      }
      client.command('run.abort', { sessionId }, sessionId, { timeoutMs: 5_000 }).catch(() => {});
    };
  }
  const maxContext = sessionMaxInputTokens(ctx.values);
  const turnUsage = { inputTokens: 0, outputTokens: 0, reasoningTokens: 0, cost: 0, calls: 0 };
  let result;
  try {
    result = await runHubTurn({
    client,
    sessionId,
    prompt: text,
    delivery,
    attachments: flags?.attachments,
    timeoutMs: chatTimeoutMinutes(ctx.values) * 60_000,
    onText: (delta) => live.push(delta),
    onReasoning: (payload) => live.reasoning?.(payload),
    onTool: (name) => {
      if (flags) flags.sawTool = true;
      live.tool(name);
    },
    onUsage: (payload) => {
      recordSessionUsage(ctx.state, chatKey(ctx), payload);
      const delta = payload?.delta && typeof payload.delta === 'object' ? payload.delta : {};
      const totals = payload?.totals && typeof payload.totals === 'object' ? payload.totals : {};
      const acc = payload?.usage && typeof payload.usage === 'object' ? payload.usage : {};
      const n = (x) => {
        const v = Number(x);
        return Number.isFinite(v) && v >= 0 ? v : 0;
      };
      const input = Math.round(n(delta.inputTokens ?? acc.inputTokens ?? totals.inputTokens));
      const output = Math.round(n(delta.outputTokens ?? acc.outputTokens ?? totals.outputTokens));
      const reasoningTokens = Math.round(
        n(delta.reasoningTokenCount ?? acc.reasoningTokens ?? totals.reasoningTokenCount),
      );
      const cost = n(delta.cost ?? acc.cost ?? totals.cost ?? payload?.cost);
      if (input || output || reasoningTokens || cost) {
        turnUsage.inputTokens += input;
        turnUsage.outputTokens += output;
        turnUsage.reasoningTokens += reasoningTokens;
        turnUsage.cost = Number((turnUsage.cost + cost).toFixed(6));
        turnUsage.calls += 1;
      }
    },
      shouldRotate: (payload) => {
        if (!canRotate) return false;
        if (!(maxContext > 0)) return false;
        const usage = ctx.state?.sessionUsage?.[chatKey(ctx)];
        const input = Number(payload?.delta?.inputTokens ?? usage?.lastInputTokens ?? 0);
        if (!(input >= maxContext)) return false;
        live.status?.('Context limit reached: continuing in a fresh session…');
        return true;
      },
    });
  } finally {
    if (ctx.values && (turnUsage.inputTokens || turnUsage.outputTokens || turnUsage.cost || turnUsage.calls)) {
      await recordCostUsage(ctx.values, turnUsage).catch(() => {});
    }
  }
  if (ctx.state) {
    const key = chatKey(ctx);
    if (!ctx.state.sessionTurns || typeof ctx.state.sessionTurns !== 'object') ctx.state.sessionTurns = {};
    ctx.state.sessionTurns[key] = (Number(ctx.state.sessionTurns[key]) || 0) + 1;
    if (ctx.values) saveState(ctx.values, stateSnapshot(ctx.state)).catch(() => {});
  }
  return result;
}

export function continueAfterDrop(text) {
  return `The previous session dropped. Continue this work from the repository as it is now.\n\n${text}`;
}

export function continueAfterRotate(text, history = '') {
  const note = String(history ?? '').trim();
  const recap = note ? `\n\nRecent conversation (for context only; do not repeat it):\n${note}` : '';
  return `This is a fresh session; the previous one was rotated to keep the context small. Continue from the repository as it is now.${recap}\n\n${text}`;
}

export function continueAfterLimit(text) {
  return `The previous turn was stopped at the context limit. Continue the current work from the repository as it is now and finish it; do not redo steps that are already done.\n\n${text}`;
}

export function steerAfterDrop(text) {
  const said = String(text ?? '').trim();
  const lead = 'The connection dropped. Continue the current work and finish.';
  return said ? `${lead}\n\n${said}` : lead;
}

// A cheap summary of the recent chat for a fresh session. The sort model is the
// same DeepSeek with reasoning off, so this costs fractions of a cent; if no
// model is available the raw recent turns are used instead.
async function buildHandoff(ctx) {
  const raw = handoffRaw(ctx);
  if (!raw) return '';
  const llm = ctx.llm;
  if (!llm?.chat) return raw;
  try {
    const answer = await llm.chat({
      forSort: true,
      maxTokens: 400,
      temperature: 0,
      timeoutMs: 20_000,
      messages: [
        {
          role: 'system',
          content:
            'Summarize this short chat and work state for a fresh session in at most 8 compact bullets: current task and where it stopped, decisions, what is done, next steps, open questions. Keep branch names, build numbers, commit ids and commands exact. No preamble.',
        },
        { role: 'user', content: raw },
      ],
    });
    const summary = answer?.ok ? String(answer.text ?? '').trim() : '';
    if (summary) return summary.slice(0, 2000);
  } catch {
    // fall back to the raw recent turns
  }
  return raw;
}

async function runHubChat(ctx, text, live, flags) {
  const sleep = sleepOf(ctx);
  const budget = Number.isFinite(Number(ctx.hubRetryBudgetMs)) ? Number(ctx.hubRetryBudgetMs) : 10 * 60 * 1000;
  const started = Date.now();
  let hubFailures = 0;
  let modelRetries = 0;
  let contextRotations = 0;
  let interruptedAtLimit = false;
  let replacedSession = false;
  let rotatedSession = false;
  let droppedOnce = false;
  let handoffCache;
  if (ctx.state) {
    ctx.state.hubCancel = false;
    ctx.state.childKill = () => {
      ctx.state.hubCancel = true;
    };
  }
  const handoff = async () => {
    if (handoffCache === undefined) handoffCache = await buildHandoff(ctx);
    return handoffCache;
  };
  for (;;) {
    if (ctx.state?.hubCancel || ctx.state?.stopping) return '';
    const client = await ensureHubReady(ctx);
    if (!client) return null;
    const key = chatKey(ctx);
    const sessions = ctx.state ? chatSessions(ctx.state) : {};
    const before = String(sessions[key] ?? '').trim();
    const rotateSession = (why) => {
      delete sessions[key];
      if (ctx.state) {
        if (!ctx.state.sessionTurns || typeof ctx.state.sessionTurns !== 'object') ctx.state.sessionTurns = {};
        ctx.state.sessionTurns[key] = 0;
        if (ctx.state.sessionUsage && typeof ctx.state.sessionUsage === 'object') {
          ctx.state.sessionUsage[key] = blankUsage();
        }
      }
      rotatedSession = true;
      ctx.log?.(why);
    };
    // A long-running session re-sends its whole transcript on every model call.
    // Once it reaches SESSION_MAX_TURNS, start a fresh one with a handoff note.
    // The same happens when the model or reasoning effort changed since the
    // session was created.
    if (ctx.state && !rotatedSession) {
      const maxTurns = sessionMaxTurns(ctx.values);
      const turns = Number(ctx.state.sessionTurns?.[key] ?? 0);
      const signature = sessionSignature(ctx.values);
      const previousSignature = ctx.state.sessionSignatures?.[key];
      const usage = ctx.state.sessionUsage?.[key];
      const maxInputTokens = sessionMaxInputTokens(ctx.values);
      const overContext = maxInputTokens > 0 && Number(usage?.maxInputTokens ?? 0) >= maxInputTokens;
      if (sessions[key] && overContext) {
        rotateSession(`session context reached ${usage.maxInputTokens} input tokens (cap ${maxInputTokens}); starting a fresh one`);
      } else if (sessions[key] && maxTurns > 0 && turns >= maxTurns) {
        rotateSession(`session reached ${maxTurns} turns; starting a fresh one`);
      } else if (sessions[key] && previousSignature && previousSignature !== signature) {
        rotateSession('session model or reasoning changed; starting a fresh one');
      }
    }
    try {
      const sessionId = await ensureSession(ctx, client);
      if (ctx.sessionRotated) {
        rotatedSession = true;
        ctx.sessionRotated = false;
      }
      const reused = Boolean(before && before === sessionId);
      // A replaced or rotated session has no memory of the task, so it is told
      // to pick the work up from the repository instead of starting cold. A
      // rotation also carries a short handoff of the recent chat as context.
      let prompt = text;
      if (interruptedAtLimit) {
        interruptedAtLimit = false;
        prompt = continueAfterLimit(text);
      } else if (rotatedSession) {
        prompt = continueAfterRotate(text, await handoff());
      } else if (replacedSession) {
        prompt = continueAfterDrop(text);
      } else if (droppedOnce) {
        prompt = reused ? steerAfterDrop(text) : continueAfterDrop(text);
      }
      const delivery = droppedOnce && reused ? 'steer' : undefined;
      return await speakOnSession(ctx, client, sessionId, prompt, live, delivery, flags, {
        canRotate: contextRotations < MAX_CONTEXT_ROTATIONS,
      });
    } catch (error) {
      if (ctx.state?.hubCancel || ctx.state?.stopping) return '';
      if (error?.code === 'CONTEXT_ROTATE') {
        contextRotations += 1;
        if (contextRotations > MAX_CONTEXT_ROTATIONS) {
          // The turn was aborted after rotation was already turned off for this
          // message. Carry on in the same session rather than failing it.
          interruptedAtLimit = true;
          continue;
        }
        const usage = ctx.state?.sessionUsage?.[key];
        rotateSession(`session context reached ${usage?.maxInputTokens ?? 'the cap'} input tokens mid-turn; continuing in a fresh session`);
        live.reset?.();
        const last = contextRotations >= MAX_CONTEXT_ROTATIONS;
        live.status?.(
          last
            ? 'Context limit reached: finishing this turn in the fresh session…'
            : 'Context limit reached: continuing in a fresh session…',
        );
        if (last) {
          ctx.log?.(
            `context limit reached ${contextRotations} times in one message; the fresh session will finish the turn without rotating`,
          );
        }
        handoffCache = undefined;
        continue;
      }
      if (error?.code === 'CHAT_TIMEOUT') throw error;
      if (sessionMissing(error) && !replacedSession) {
        replacedSession = true;
        delete sessions[key];
        ctx.log?.('hub session ended; opening a new one');
        continue;
      }
      // The hub is fine. The model accepted the request and then closed the
      // socket while the body was still being read. Send the same prompt again.
      if (modelFetchReset(error)) {
        modelRetries += 1;
        if (modelRetries >= MODEL_FETCH_TRIES) {
          ctx.log?.('model response was cut off; using the cli');
          return null;
        }
        live.reset?.();
        const wait = hubRetryDelayMs(modelRetries);
        ctx.log?.(`model response was cut off; retrying in ${Math.round(wait / 1000)}s`);
        await sleep(wait);
        continue;
      }
      if (hubDropped(error)) {
        droppedOnce = true;
        dropHubClient(ctx);
        hubFailures += 1;
        if (Date.now() - started >= budget) {
          ctx.log?.(`hub still down after ${hubFailures} reconnects; using the cli`);
          return null;
        }
        const wait = hubRetryDelayMs(hubFailures);
        ctx.log?.(`hub dropped; reconnecting in ${Math.round(wait / 1000)}s`);
        await sleep(wait);
        continue;
      }
      throw error;
    }
  }
}

// Every bridge uses this path. A sentence goes to that bot's Cline session, in
// act mode, and stays there. The next sentence continues it. A sentence that
// arrives while it is working is steered into that same turn. The instruction
// for every bot is to do exactly what the user wrote.
// Media the agent saved under the queue repo's evidence folder goes to the chat,
// so nobody has to open a temp folder on the laptop to see it.
async function postRunMedia(ctx, { dir = '', sinceMs = 0, caption = '' } = {}) {
  if (!ctx.telegram?.sendPhoto && !ctx.telegram?.sendVideo) return 0;
  const target = dir || evidenceDirFor(ctx.values);
  if (!target) return 0;
  try {
    // From the last post, not from this turn: a turn killed by a restart posts on
    // the turn after it, instead of losing the image it had just made.
    const mark = await readWatermark(ctx.values);
    const since = mark > 0 ? mark : sinceMs;
    const posted = await postEvidence({ dir: target, sinceMs: since, telegram: ctx.telegram, caption });
    if (posted) await writeWatermark(ctx.values);
    return posted;
  } catch (error) {
    ctx.log?.(`could not post the evidence: ${error?.message ?? error}`);
    return 0;
  }
}

async function runConversation(ctx, text, { replyTo = 0, attachments = null, resume = null } = {}) {
  const startedAt = Date.now();
  if (ctx.state) ctx.state.activeChatId = chatKey(ctx);
  const liveResume = resume && typeof resume === 'object' ? resume : null;
  const title = liveResume?.kind === 'task' ? String(liveResume.title || ctx.state?.active?.text || '') : '';
  const taskText = String(ctx.state?.active?.text ?? '').trim() || String(text ?? '').trim();
  const live = liveReply(ctx.telegram, {
    replyTo: Number(replyTo) || 0,
    ctx,
    resume: liveResume,
    title,
    request: taskText,
  });
  const limit = keepGoingLimit(ctx.values);
  const viaHermes = agentBackend(ctx.values) === 'hermes';
  const viaHub = !viaHermes && !(ctx.skipHub ?? Boolean(ctx.runCline));
  const keepsGoing = viaHub || viaHermes;
  const flags = { sawTool: false, attachments: attachments ?? null };
  let nudges = 0;
  let waiting = false;
  let cancelled = false;
  let failed = false;
  let pending = String(text ?? '').trim();
  let last = '';
  while (pending) {
    const current = pending;
    let speech = null;
    flags.sawTool = false;
    flags.failed = false;
    if (viaHub) {
      try {
        speech = await runHubChat(ctx, current, live, flags);
      } catch (error) {
        if (error?.code === 'CHAT_TIMEOUT') {
          cancelled = true;
          last = `${error.message}. Raise CHAT_TIMEOUT_MINUTES to give a long turn more time, or reply continue.`;
          ctx.log?.(`chat timed out: ${error.message}`);
          break;
        }
        // A hub error that is not a dropped hub (a rejected session config, a
        // programming error) is reported instead of silently starting a cold CLI
        // run that costs tokens again.
        failed = true;
        ctx.log?.(`hub chat failed: ${error?.message ?? error}`);
        // Local error details stay in the bridge log, never in the chat.
        last = 'That failed. Please try again.';
        break;
      }
    }
    cancelled = Boolean(ctx.state?.hubCancel || ctx.state?.stopping);
    if (cancelled) last = '';
    else if (speech == null) last = await runCliChat(ctx, current, { live, flags });
    else last = stripWaiting(speech) || 'The model finished without a reply of its own.';
    // The CLI path (Hermes) returns its answer here, so the waiting marker has
    // to be read from `last` for every backend, not only from the hub's speech.
    const raw = speech == null ? last : speech;
    const clean = stripWaiting(last);
    waiting = asksForUser(raw) || asksForUser(last) || asksAQuestion(clean);
    if (clean) last = clean;
    // Persist this step's answer before another model call can hit the context
    // cap or the bridge can restart; the active exchange is updated in place.
    if (!cancelled && !failed && last) rememberChat(ctx, taskText, last);
    let next = String(ctx.state?.pendingSteer ?? '').trim();
    if (ctx.state) ctx.state.pendingSteer = '';
    // A turn that did work and then stopped without asking anything is continued,
    // on the same session, until it either asks or runs out of allowance. A local
    // model is free, so there the allowance is unlimited.
    if (!next && keepsGoing && (speech || last) && flags.sawTool && !flags.failed && !waiting && !cancelled && nudges < limit) {
      nudges += 1;
      ctx.log?.(`reply asked nothing; keeping it going (${Number.isFinite(limit) ? `${nudges}/${limit}` : `nudge ${nudges}`})`);
      next = keepGoingPrompt();
      flags.attachments = null;
    }
    pending = next;
  }
  const handedBack = keepsGoing && !waiting && !cancelled && Number.isFinite(limit) && nudges >= limit && limit > 0;
  if (handedBack) last = `${last}\n\n${handedBackNote}`.trim();
  if (cancelled && !last) last = '';
  if (!cancelled && !failed && last) rememberChat(ctx, taskText, last);
  // Guardrail: a turn that produced no answer (stopped, refused, dropped, empty)
  // keeps the user's message as the last failed request so /retry can rerun it;
  // a real answer clears an older failure. This is recorded here, where the
  // answer is known, because the live bubble may deliver the text itself.
  if (ctx.state && ctx.values) {
    const asked = String(taskText ?? '').trim();
    const failedTurn = !cancelled && (failed || !last || isFailureReply(last));
    if (failedTurn && asked) {
      ctx.state.lastFailed = { chatId: String(ctx.chatId || ctx.values.TELEGRAM_CHAT_ID || '').trim(), text: asked };
      await saveState(ctx.values, stateSnapshot(ctx.state)).catch(() => {});
    } else if (!cancelled && !failedTurn && ctx.state.lastFailed) {
      ctx.state.lastFailed = null;
      await saveState(ctx.values, stateSnapshot(ctx.state)).catch(() => {});
    }
  }
  // The live bubble is edited directly, not through the bridge's sendText, so
  // the daily usage footer is added here; when the bubble is absent the same
  // text goes back through sendText, which adds it instead.
  const shown = await live.finish(await withUsageFooter(ctx.values, last, { model: ctx.llm?.codingModel || '' }), { cancelled });
  if (last && !cancelled && !failed && typeof ctx.speakReply === 'function') {
    await ctx.speakReply(last, { replyTo: Number(replyTo) || 0 }).catch(() => {});
  }
  const captured = await postRunMedia(ctx, { sinceMs: startedAt, caption: String(text ?? '').trim().slice(0, 40) });
  const note = captured ? `${captured} screenshot${captured === 1 ? '' : 's'} posted.` : '';
  if (shown) return note;
  if (!last && cancelled) return note || 'Stopped.';
  return note ? `${last}\n\n${note}` : last;
}

export async function runOneOff({ ctx, text, resuming = false, progress = null }) {
  const said = String(text ?? '').trim();
  if (!said) return { reply: '' };
  // Capture this turn's reply/media before another message can overwrite ctx.
  const turnReplyTo = Number(ctx.replyTo || ctx.messageId) || 0;
  const turnAttachments = ctx.attachments ?? null;
  if (ctx.state?.agentBusy) {
    if (isProgressQuery(said) && typeof ctx.activeProgress?.summary === 'function') {
      const summary = String(ctx.activeProgress.summary() ?? '').trim();
      if (summary) return { reply: summary };
    }
    const key = chatKey(ctx);
    const sessionId = chatSessions(ctx.state)[key] || '';
    const queueSteer = () => {
      const prev = String(ctx.state.pendingSteer ?? '').trim();
      ctx.state.pendingSteer = prev ? `${prev}\n${said}` : said;
    };
    if (ctx.state.busyKind === 'task') {
      // A task run is a separate CLI agent writing the same working tree. Do
      // not steer a chat session at the same time: queue this as the next chat
      // message and let the bridge hand it over when the task ends.
      queueSteer();
      return { reply: 'A task is running. I queued that for when it finishes.' };
    }
    if (ctx.state.activeChatId && ctx.state.activeChatId !== key) {
      return { reply: 'Still working in another chat. Say stop to end it.' };
    }
    if (ctx.hubClient && sessionId && ctx.state.activeChatId === key) {
      if (typeof ctx.hubClient.isOpen === 'function' && !ctx.hubClient.isOpen()) {
        queueSteer();
      } else {
        try {
          const sent = ctx.hubClient.command('session.send_input', {
            prompt: said,
            mode: 'act',
            delivery: 'steer',
          }, sessionId, { timeoutMs: null });
          Promise.resolve(sent).catch(queueSteer);
        } catch {
          queueSteer();
        }
      }
    } else {
      queueSteer();
    }
    return { reply: 'Steering current task.' };
  }
  if (ctx.state) {
    ctx.state.agentBusy = true;
    ctx.state.busyKind = 'chat';
  }
  return {
    reply: '',
    follow: async () => {
      try {
        if (!ctx.state?.active && !resuming) {
          await persistTurn(ctx, { chatId: chatKey(ctx), kind: 'chat', text: said });
        }
        return await runConversation(ctx, said, {
          replyTo: turnReplyTo,
          attachments: turnAttachments,
          resume: resuming ? progress : null,
        });
      } finally {
        if (ctx.state) {
          ctx.state.agentBusy = false;
          if (ctx.state.busyKind === 'chat') ctx.state.busyKind = '';
          ctx.state.childKill = null;
        }
        await persistTurn(ctx, null);
      }
    },
  };
}

export async function runShip({ ctx }) {
  const { values, git, state } = ctx;
  if (!state?.lastBranch) return 'Nothing finished to ship: start a task first.';
  if (state.lastGate !== 'passed') {
    return `Not shipping: the last run's gate was ${state.lastGate || 'never run'}. Fix it, or rework the task.`;
  }
  const queue = await readQueueFile(values, ctx);
  if (!queue.ok) return queue.error;
  const parsed = readQueue(queue.text);
  if (!parsed.ok) return `queue is missing: ${parsed.missing.join(', ')}`;
  const entry = parsed.blocks.inProgress.entries[0];
  if (!entry) return 'Nothing is in progress to ship.';
  const branch = state.lastBranch;

  const rules = readWorkflowRules(values);
  if (git) {
    if (rules.prMode && git.mergePr) {
      const merged = git.mergePr({ branch, ghCommand: values.GH_COMMAND || 'gh' });
      if (!merged.ok) return `Could not merge the pull request: ${merged.error}`;
    } else {
      const merged = git.merge({
        branch,
        base: values.GIT_BASE_BRANCH || 'main',
        message: `Merge ${branch}: ${entry.text.split('\n')[0].slice(0, 60)}`,
      });
      if (!merged.ok) return `Merge failed: ${merged.error}`;
    }
  }
  const record = rules.prMode
    ? `Done ${stampOf(new Date())}: pull request for \`${branch}\` merged.`
    : `Done ${stampOf(new Date())}: merged \`${branch}\`.`;
  const finished = finishTask(queue.text, entry, record);
  if (!finished.ok) return finished.error;
  const saved = await writeQueueFile(values, finished.text, { commitMessage: 'queue: ship' });
  if (state) {
    state.running = '';
    state.lastBranch = '';
  }
  return `Shipped. \`${branch}\` is merged and the task is in Done.${queueNote(saved.published)}`;
}

function allowDirtyTree(values) {
  const raw = String(values.ALLOW_DIRTY_TREE ?? '').trim().toLowerCase();
  if (raw === 'false' || raw === '0' || raw === 'no' || raw === 'off') return false;
  return true;
}

// `git status --porcelain` lines look like " M src/a.js" or "?? new.txt"; the
// path is everything after the two status columns.
export function changedPath(line) {
  const text = String(line ?? '');
  if (text.length < 4) return text.trim();
  return text.slice(3).trim().replace(/^"(.*)"$/, '$1');
}

// Files the bridge itself writes (the queue note, its .gatelane folder) do not count
// as "your uncommitted work".
function dirtyPaths(ctx, values) {
  const queueRel = (values.QUEUE_REPO || '').trim() ? '' : String(values.QUEUE_FILE || 'README.md');
  if (ctx.git?.changesByRepo) {
    const found = [];
    for (const repo of ctx.git.changesByRepo()) {
      for (const line of repo.lines) {
        const path = changedPath(line);
        if (!path || isBridgeOwned(path, repo.cwd === values.AGENT_REPO ? queueRel : '')) continue;
        found.push(repo.name ? `${repo.name}/${path}` : path);
      }
    }
    return found;
  }
  const lines = ctx.git?.changedFiles?.() ?? [];
  return lines
    .map((line) => changedPath(line))
    .filter((path) => path && !isBridgeOwned(path, queueRel));
}

async function runGates(values, ctx) {
  const run = ctx.runGate ?? runGateCommand;
  const repos = workRepos(values);
  if (repos.length <= 1 || !ctx.git?.changesByRepo) {
    const result = await run(values.GATE_COMMAND, repos[0] || values.AGENT_REPO);
    return { ...result, detail: values.GATE_COMMAND || '(none)' };
  }
  const dirty = ctx.git.changesByRepo().filter((repo) => repo.lines.length);
  if (!dirty.length) return { ok: true, output: 'no changes', detail: 'no repo changes' };
  const parts = [];
  let ok = true;
  for (const repo of dirty) {
    const command = gateFor(values, repo.cwd);
    const result = await run(command, repo.cwd);
    parts.push(`${repo.name}: ${result.ok ? 'passed' : 'failed'} (${command})`);
    if (!result.ok) ok = false;
  }
  return { ok, output: parts.join('\n'), detail: parts.join('; ') };
}

function taskChanges(lines, queueRel) {
  return lines.filter((line) => {
    const path = changedPath(line);
    return path && !isBridgeOwned(path, queueRel);
  });
}

function isBridgeOwned(path, queueRel) {
  const clean = String(path).replace(/^\.\//, '');
  if (queueRel && clean === queueRel) return true;
  return clean.startsWith('.gatelane/') || clean === '.gatelane';
}
