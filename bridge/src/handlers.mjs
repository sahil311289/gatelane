// One message in, one reply out. The loop around it only moves bytes; every side
// effect is passed in through `ctx`, so the whole thing is testable without
// Telegram, git or a model.

import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { HELP, parseCommand } from './commands.mjs';
import { publishQueueFile, queueNote } from './git.mjs';
import { addToSection, approveBacklog, cleanShort, completeApproved, formatTask, needsSummary, queueSnapshot, readQueue, removeFromSection, storeTask, taskParts, writeApproved } from './queue.mjs';
import { describeRules, readRules as readWorkflowRules } from './rules.mjs';
import { dueForSort, lastSortedAt, parseOrderAnswer, readApproved, reorderApproved, stampOf } from './sort.mjs';
import { applyOrder, readOrder, saveOrder } from './order.mjs';
import { listRunLogs, readRunLog, tailLines } from './runlog.mjs';
import { readLatestProof } from './proof.mjs';
import { costUsageLine, describeUsage, readCostUsage, todayUsage } from './usage.mjs';
import { chatMaxOutputTokens, runOneOff, runShip, runStart, sessionMaxInputTokens, sessionMaxTurns } from './runs.mjs';
import { cliMaxOutputTokens } from './cli-config.mjs';
import { reasoningEffort } from './reasoning.mjs';
import { capState, describeSpend, todaySpend } from './spend.mjs';
import { saveState, stateSnapshot } from './state.mjs';
import { ensureInstallId, gatelaneHome, listBridges } from './instances.mjs';
import { runModelSync } from './model-sync.mjs';
import { getAllowance, licenseBase, seatDirectory } from './license.mjs';
import { startBridge } from './daemon.mjs';
import { clarifySpec, draftSpec, newestSpec, planSpec, specReady, specSlug, tasksSpec, writeSpec } from './spec.mjs';
import { voiceReplyConfig, voiceReplyEnabled } from './voice.mjs';

export async function summarizeTask(llm, full) {
  const text = String(full ?? '').trim();
  if (!text) return { ok: false, error: 'empty task' };
  if (!llm?.chat) return { ok: false, error: 'no model' };
  const answer = await llm.chat({
    forSort: true,
    maxTokens: 80,
    temperature: 0,
    messages: [
      {
        role: 'system',
        content:
          'You write a one-line task title. Reply with a single line of at most 12 words. No quotes, no markdown, no explanation.',
      },
      { role: 'user', content: text },
    ],
  });
  if (!answer.ok) return answer;
  const short = cleanShort(answer.text);
  if (!short) return { ok: false, error: 'empty summary' };
  return { ok: true, short, model: answer.model };
}

async function storedTask(llm, full) {
  const body = formatTask(full);
  const summary = await summarizeTask(llm, body);
  const text = storeTask(summary.ok ? summary.short : '', body);
  return { text, short: summary.ok ? summary.short : taskParts(text).short };
}

// Tasks already in the queue with no saved title get one the next time the
// short list is shown, and the queue file keeps it.
async function rememberShorts(ctx, queueText) {
  const parsed = readQueue(queueText);
  if (!parsed.ok || !ctx.llm?.chat) return { text: queueText, changed: false };
  let changed = false;
  const entries = [];
  for (const entry of parsed.blocks.approved.entries) {
    if (!needsSummary(entry.text)) {
      entries.push(entry);
      continue;
    }
    const parts = taskParts(entry.text);
    const summary = await summarizeTask(ctx.llm, parts.full);
    if (!summary.ok) {
      entries.push(entry);
      continue;
    }
    const stored = storeTask(summary.short, parts.full);
    if (stored !== entry.text) changed = true;
    entries.push({ ...entry, text: stored });
  }
  if (!changed) return { text: queueText, changed: false };
  const written = writeApproved(queueText, entries);
  if (!written.ok) return { text: queueText, changed: false };
  return { text: written.text, changed: true };
}

export async function approvedListText(ctx, { long = false } = {}) {
  if (sourceKind(ctx) !== 'file' && ctx.source?.list) {
    const listed = await ctx.source.list({ status: 'approved' });
    if (!listed.ok) return `Could not read the approved list: ${listed.error}`;
    const ordered = applyOrder(listed.tasks ?? [], await readOrder(ctx.values, ctx));
    return formatApproved(
      ordered.map((task) => {
        const title = task.title || task.id;
        const body = String(task.body ?? '').trim();
        return long && body ? `${title}\n${body}` : title;
      }),
      { long },
    );
  }
  const queue = await readQueueFile(ctx.values, ctx);
  if (!queue.ok) return queue.error;
  let text = queue.text;
  let note = '';
  if (!long) {
    const remembered = await rememberShorts(ctx, text);
    if (remembered.changed) {
      const saved = await writeQueueFile(ctx.values, remembered.text, { commitMessage: 'queue: titles' });
      text = remembered.text;
      note = queueNote(saved.published);
    }
  }
  const parsed = readQueue(text);
  if (!parsed.ok) return `queue is missing: ${parsed.missing.join(', ')}`;
  return formatApproved(
    parsed.blocks.approved.entries.map((entry) => entry.text),
    { long },
  ) + note;
}

const SECTION_LABEL = {
  approved: 'Approved',
  backlog: 'Backlog',
  done: 'Done',
  inProgress: 'In progress',
};

function sectionEntries(parsed, section) {
  const entries = parsed.blocks[section]?.entries ?? [];
  if (section !== 'inProgress') return entries;
  return entries.filter((entry) => {
    const text = entry.text.trim();
    return text && text !== 'Nothing in progress.';
  });
}

function formatSection(section, texts) {
  const label = SECTION_LABEL[section] || section;
  if (!texts.length) return `${label} is empty.`;
  const lines = [`${label} (${texts.length})`];
  for (let i = 0; i < texts.length; i += 1) {
    lines.push(`${i + 1}. ${clipWords(taskParts(texts[i]).short)}`);
  }
  return lines.join('\n');
}

async function sectionListText(ctx, section) {
  if (section === 'approved') return approvedListText(ctx, { long: false });
  if (sourceKind(ctx) !== 'file' && section === 'backlog' && ctx.source?.listBacklog) {
    const listed = await ctx.source.listBacklog();
    if (!listed.ok) return `Could not read the backlog: ${listed.error}`;
    return formatSection('backlog', (listed.tasks ?? []).map((task) => task.title || task.id));
  }
  if (sourceKind(ctx) !== 'file') {
    return `${SECTION_LABEL[section] || section} is kept in the queue file. This bridge reads ${sourceKind(ctx)}.`;
  }
  const queue = await readQueueFile(ctx.values, ctx);
  if (!queue.ok) return queue.error;
  const parsed = readQueue(queue.text);
  if (!parsed.ok) return `queue is missing: ${parsed.missing.join(', ')}`;
  return formatSection(section, sectionEntries(parsed, section).map((entry) => entry.text));
}

async function sectionAddReply({ ctx, command }) {
  const task = formatTask(command.task);
  const section = command.section;
  const label = (SECTION_LABEL[section] || section).toLowerCase();
  const place = command.top ? 'top' : 'bottom';
  if (!task) return `${command.top ? `${label}_add_top` : `${label}_add`} needs the task text.`;
  if (sourceKind(ctx) !== 'file') {
    if (section !== 'approved' && section !== 'backlog') {
      return `${sourceKind(ctx)} can add to the backlog or to approved. In progress and done fill in when a task runs.`;
    }
    const missing = needsTrackerSupport(ctx, 'add', ctx.source?.create);
    if (missing) return missing;
    const created = await ctx.source.create({
      title: taskParts(task).short,
      body: task,
      approve: section === 'approved',
    });
    if (!created.ok) return `Could not create it: ${created.error}`;
    return `Added to the ${place} of ${label}: ${created.task?.id || created.key || 'the tracker'}.`;
  }
  const queue = await readQueueFile(ctx.values, ctx);
  if (!queue.ok) return queue.error;
  const added = addToSection(queue.text, section, [task], command.top ? 1 : 0);
  if (!added.ok) return added.error;
  const saved = await writeQueueFile(ctx.values, added.text, { commitMessage: `queue: add to ${label}`.slice(0, 72) });
  return `Added to the ${place} of ${label}.\n${taskParts(task).short}${queueNote(saved.published)}`;
}

function clipWords(text, max = 12) {
  const words = String(text ?? '').replace(/\s+/g, ' ').trim().split(' ').filter(Boolean);
  if (words.length <= max) return words.join(' ');
  return `${words.slice(0, max).join(' ')}…`;
}

function formatApproved(texts, { long = false } = {}) {
  if (!texts.length) return 'Approved list is empty.';
  const lines = [`Approved (${texts.length})`];
  texts.forEach((text, i) => {
    const parts = taskParts(text);
    const body = long ? parts.full : clipWords(parts.short);
    const [first, ...rest] = String(body).split('\n');
    lines.push(`${i + 1}. ${first}`);
    for (const line of rest) if (line.trim()) lines.push(`   ${line.trim()}`);
  });
  return lines.join('\n');
}

export function queuePaths(values) {
  const root = values.QUEUE_REPO && values.QUEUE_REPO.trim() ? values.QUEUE_REPO : values.AGENT_REPO;
  return { root, file: join(root, values.QUEUE_FILE || 'README.md') };
}

export async function readQueueFile(values, { read = readFile } = {}) {
  const { file } = queuePaths(values);
  try {
    return { ok: true, text: await read(file, 'utf8'), file };
  } catch (error) {
    return { ok: false, error: `cannot read ${file}: ${error?.message ?? error}`, file };
  }
}

export async function writeQueueFile(values, text, { write = writeFile, commitMessage = 'queue: update' } = {}) {
  const { file } = queuePaths(values);
  await write(file, text);
  let published = { ok: true, skipped: true };
  try {
    published = publishQueueFile(values, commitMessage);
  } catch (error) {
    published = { ok: false, error: error?.message ?? String(error) };
  }
  return { ok: true, file, published };
}

// The spec-kit pipeline in chat: /specify writes a spec, /clarify asks or takes
// answers, /plan and /tasks fill it in, and /implement turns a ready spec into a
// queued task and starts it. Each stage refuses to skip the one before it.
async function specReply({ ctx, command }) {
  const { values, llm } = ctx;
  const stage = command.stage;
  const note = String(command.text ?? '').trim();

  if (stage === 'specify') {
    if (!note) return 'Specify what you are building: /specify <one or two sentences>.';
    if (!llm?.chat) return 'No model configured, so no spec was written.';
    const drafted = await draftSpec(llm, note);
    if (!drafted.ok) return `Could not write the spec: ${drafted.error}`;
    const slug = specSlug(drafted.doc.title || note);
    const saved = await writeSpec(values, slug, drafted.doc);
    if (!saved.ok) return saved.error;
    const questions = saved.doc.openQuestions;
    const lines = [`Spec written: ${saved.name} (stage: ${saved.doc.stage})`];
    if (questions.length) {
      lines.push(`${questions.length} open question${questions.length === 1 ? '' : 's'}:`);
      questions.forEach((q, i) => lines.push(`${i + 1}. ${q}`));
      lines.push('', 'Answer with /clarify <answers>, or go on with /plan.');
    } else {
      lines.push('No open questions. Next: /plan.');
    }
    return lines.join('\n');
  }

  const current = await newestSpec(values);
  if (!current.ok) return current.error;
  const doc = current.doc;
  const name = current.name;

  if (stage === 'clarify') {
    if (!llm?.chat) return 'No model configured, so the spec was left as it is.';
    const updated = await clarifySpec(llm, doc, note);
    if (!updated.ok) return `Could not update the spec: ${updated.error}`;
    const merged = { ...updated.doc, plan: doc.plan, tasks: doc.tasks };
    const saved = await writeSpec(values, current.slug, merged);
    if (!saved.ok) return saved.error;
    const questions = saved.doc.openQuestions;
    const lines = [`Spec updated: ${saved.name} (stage: ${saved.doc.stage})`];
    if (questions.length) {
      lines.push(`${questions.length} open question${questions.length === 1 ? '' : 's'} left:`);
      questions.forEach((q, i) => lines.push(`${i + 1}. ${q}`));
      lines.push('', 'Answer with /clarify <answers>.');
    } else {
      lines.push('No open questions remain. Next: /plan.');
    }
    return lines.join('\n');
  }

  if (stage === 'plan') {
    if (doc.openQuestions.length) {
      const count = doc.openQuestions.length;
      const lines = [`Not planning yet: ${name} has ${count} open question${count === 1 ? '' : 's'}:`];
      doc.openQuestions.forEach((q, i) => lines.push(`${i + 1}. ${q}`));
      lines.push('', 'Answer with /clarify <answers>.');
      return lines.join('\n');
    }
    if (!llm?.chat) return 'No model configured, so no plan was written.';
    const planned = await planSpec(llm, doc, note);
    if (!planned.ok) return `Could not write the plan: ${planned.error}`;
    const saved = await writeSpec(values, current.slug, { ...doc, plan: planned.text });
    if (!saved.ok) return saved.error;
    return [`Plan written to ${saved.name} (stage: ${saved.doc.stage})`, '', saved.doc.plan, '', 'Next: /tasks.'].join('\n');
  }

  if (stage === 'tasks') {
    if (!doc.plan) return `Not writing tasks yet: ${name} has no plan. Run /plan first.`;
    if (!llm?.chat) return 'No model configured, so no task list was written.';
    const broken = await tasksSpec(llm, doc, note);
    if (!broken.ok) return `Could not write the tasks: ${broken.error}`;
    const saved = await writeSpec(values, current.slug, { ...doc, tasks: broken.tasks });
    if (!saved.ok) return saved.error;
    const lines = [`Tasks written to ${saved.name} (stage: ${saved.doc.stage})`];
    saved.doc.tasks.forEach((task, i) => lines.push(`${i + 1}. ${task.text}`));
    lines.push('', 'Next: /implement.');
    return lines.join('\n');
  }

  const ready = specReady(doc);
  if (!ready.ok) return `Not implementing yet: ${ready.reason}.`;
  const queue = await readQueueFile(values, ctx);
  if (!queue.ok) return queue.error;
  const parsed = readQueue(queue.text);
  if (!parsed.ok) return `queue is missing: ${parsed.missing.join(', ')}`;
  const index = parsed.blocks.approved.entries.length + 1;
  const body = [
    `Implement the spec at \`${name}\`.`,
    '',
    'Requirements:',
    ...doc.requirements.map((item) => `- ${item}`),
    '',
    'Tasks:',
    ...doc.tasks.map((task) => `- [${task.done ? 'x' : ' '}] ${task.text}`),
  ].join('\n');
  const stored = storeTask(`Implement spec: ${doc.title}`, body);
  const added = addToSection(queue.text, 'approved', [stored], 0);
  if (!added.ok) return added.error;
  const saved = await writeQueueFile(values, added.text, {
    commitMessage: `queue: implement ${current.slug}`.slice(0, 72),
  });
  const started = await runStart({ ctx, target: index });
  return `Added spec task #${index} and started it.${queueNote(saved.published)}\n\n${started}`;
}

export async function handleCommand({ text, ctx }) {
  const command = parseCommand(text);
  const { values } = ctx;

  switch (command.kind) {
    case 'empty':
      return { reply: '' };
    case 'help':
      return { reply: HELP };
    case 'approved':
      return { reply: await approvedListText(ctx, { long: command.detail === 'long' }) };
    case 'section':
      return { reply: await sectionListText(ctx, command.section) };
    case 'sectionAdd':
      return { reply: await sectionAddReply({ ctx, command }) };
    case 'status':
      return { reply: await statusReply({ ctx }) };
    case 'usage':
      return { reply: await usageReply({ ctx }) };
    case 'voice':
      return voiceControlReply({ ctx, command });
    case 'newSession':
      return newSessionReply({ ctx });
    case 'compact':
      return compactReply({ ctx });
    case 'retry': {
      const last = ctx.state?.lastFailed;
      if (!last?.text) return { reply: 'Nothing to retry.' };
      return runOneOff({ ctx, text: last.text });
    }
    case 'rules':
      return {
        reply: `${describeRules(readWorkflowRules(values))}\n\nChange any of it: run ${'`'}make wizard${'`'} again; it shows these values and lets you keep or change each one.`,
      };
    case 'approve':
      return approveReply({ ctx, command });
    case 'done':
      return doneReply({ ctx, command });
    case 'remove':
      return removeReply({ ctx, command });
    case 'add':
      return addReply({ ctx, command });
    case 'sort':
      return { reply: await sortQueue({ ctx, force: true }) };
    case 'start':
      return { reply: await runStart({ ctx, target: command.target }) };
    case 'rework':
      return { reply: await runStart({ ctx, target: 'next', note: command.note, rework: true }) };
    case 'spec':
      return { reply: await specReply({ ctx, command }) };
    case 'ship':
      return { reply: await runShip({ ctx }) };
    case 'stop':
      return stopReply({ ctx });
    case 'logs':
      return { reply: await logsReply({ ctx, asFile: command.asFile }) };
    case 'proof': {
      const proof = await readLatestProof(ctx.values);
      if (!proof.ok) return { reply: proof.error };
      if (command.asFile && ctx.telegram?.sendDocument) {
        const sent = await ctx.telegram.sendDocument({
          filename: proof.name,
          content: proof.text,
          caption: 'Latest Gatelane proof.',
        });
        return { reply: sent?.ok ? `Sent ${proof.name}.` : `Could not send it: ${sent?.error ?? 'unknown error'}` };
      }
      return { reply: proof.text };
    }
    case 'bridges':
      return { reply: await bridgesReply({ ctx, command }) };
    case 'modelSync':
      return { reply: await modelSyncReply(ctx) };
    case 'files': {
      const files = ctx.git?.changedFiles?.() ?? [];
      return { reply: files.length ? files.join('\n') : 'No changes on this branch.' };
    }
    case 'diff': {
      const diff = ctx.git?.diff?.() ?? '';
      if (!diff) return { reply: 'No diff to show.' };
      return { reply: diff.length > 3500 ? `${diff.slice(0, 3500)}\n… (truncated)` : diff };
    }
    case 'unknown':
      return { reply: `${command.hint}\n\n${HELP}` };
    default:
      return runOneOff({ ctx, text: command.text ?? text });
  }
}

async function voiceControlReply({ ctx, command }) {
  const mode = String(command.mode || 'status').toLowerCase();
  const { values } = ctx;
  if (mode === 'on' || mode === 'off') {
    if (ctx.state) ctx.state.voiceReply = mode === 'on';
    if (ctx.values && ctx.state) await saveState(ctx.values, stateSnapshot(ctx.state)).catch(() => {});
    return {
      reply:
        mode === 'on'
          ? 'Voice replies are on. Answers come as text and as a voice note, spoken on this machine with no paid service. Tap "Text only" under any answer or say "voice off" to stop.'
          : 'Voice replies are off. Answers come as text; tap "Voice reply" under any answer for a voice note, or "Voice on" (or say "voice on") to hear every answer too.',
    };
  }
  if (mode === 'test') {
    if (typeof ctx.speakReply !== 'function') return { reply: 'Voice replies are not available on this bridge.' };
    const sent = await ctx.speakReply('Voice replies are working. Answers are read aloud on this machine.', {
      chatId: ctx.chatId,
      force: true,
    });
    if (sent?.ok) return { reply: 'Sent a test voice note.' };
    ctx.log?.(`voice note failed: ${sent?.error || 'speech synthesis failed'}`);
    return { reply: 'Could not send a voice note.' };
  }
  const config = voiceReplyConfig(values);
  const on = voiceReplyEnabled(values, ctx.state);
  const voice = config.voice ? `, voice ${config.voice}` : '';
  return {
    reply: `Voice replies are ${on ? 'on' : 'off'} (local text-to-speech via ${config.binary}${voice}; no paid service). Every answer carries a voice option button: "Voice reply" for one message, "Voice on" for text plus voice on every answer, and "Text only" to switch back. Say "voice on" or "voice off" too.`,
  };
}

async function modelSyncReply(ctx) {
  const sync = ctx.runModelSync ?? runModelSync;
  let result;
  try {
    result = await sync({
      values: ctx.values,
      envPath: ctx.envPath || '',
      queueRoot: String(ctx.values?.QUEUE_REPO || ctx.values?.AGENT_REPO || '').trim(),
      force: true,
    });
  } catch (error) {
    return `Model sync failed: ${error?.message ?? error}`;
  }
  if (!result?.ok) return `Model sync failed: ${result?.error ?? 'unknown error'}`;
  if (result.skipped) return `Not syncing: ${result.reason}.`;
  if (result.model) ctx.llm?.setModels?.({ codingModel: result.model, sortModel: result.model });
  return result.message || `Model sync: using ${result.model}.`;
}

// Everything below works on the queue file. When a tracker is the source, the same
// commands go to the tracker instead, and a provider that cannot do something says
// so rather than editing a file nobody reads.
function sourceKind(ctx) {
  return String(ctx.values.TASK_SOURCE || 'file').toLowerCase();
}

function needsTrackerSupport(ctx, what, fn) {
  return sourceKind(ctx) !== 'file' && !fn
    ? `${what} is not available for ${sourceKind(ctx)} yet.`
    : '';
}

async function logsReply({ ctx, asFile = false }) {
  const logs = await listRunLogs(ctx.values);
  if (!logs.length) return 'No run logs yet.';
  const newest = logs[0];
  const read = await readRunLog(newest.path);
  if (!read.ok) return read.error;
  if (asFile && ctx.telegram?.sendDocument) {
    const sent = await ctx.telegram.sendDocument({
      filename: newest.name,
      content: read.text,
      caption: `${logs.length} log(s) kept; this is the newest.`,
    });
    return sent?.ok ? `Sent ${newest.name}.` : `Could not send it: ${sent?.error ?? 'unknown error'}`;
  }
  return `Newest of ${logs.length} log(s): ${newest.name}

\`\`\`
${tailLines(read.text, 60)}
\`\`\``;
}

// Every bridge on this machine, and the one you name started. The license service
// says how many may run. `MAX_BRIDGES` can only lower that number.
async function bridgesReply({ ctx, command }) {
  const allowed = await bridgeLimit(ctx);
  const read = ctx.listBridges ?? listBridges;
  let bridges;
  try {
    bridges = await read({
      dir: ctx.bridgesDir || gatelaneHome(),
      freeEnvPath: ctx.freeEnvPath,
    });
  } catch (error) {
    return `Could not list the bridges: ${error?.message ?? error}`;
  }
  if (!command.enable) return describeBridges(bridges, allowed);

  const start = ctx.startBridge ?? startBridge;
  if (command.enable === 'all') return enableAllBridges({ bridges, allowed, start });

  const number = command.enable;
  const picked = bridges[number - 1];
  if (!picked) return `There is no bridge ${number}.\n\n${describeBridges(bridges, allowed)}`;
  if (picked.running) {
    const pid = picked.pid ? ` (pid ${picked.pid})` : '';
    return `Bridge ${number} (${picked.name}) is already running${pid}.`;
  }
  const started = ensureStarted(start, picked);
  if (!started.ok) return `Could not start bridge ${number}: ${started.error}`;
  const pid = started.pid ? ` (pid ${started.pid})` : '';
  const back = started.persistent ? ' It starts again at login.' : ' It will not come back after a restart.';
  return `Bridge ${number} (${picked.name}) is up${pid}.${back}`;
}

// "enable all" is one message instead of one per bridge: it starts every bridge
// this machine is allowed to run and says what happened to each. A bridge above
// MAX_BRIDGES is named and left down, never silently skipped.
function enableAllBridges({ bridges, allowed, start }) {
  const lines = [`${bridges.length} of ${allowed} bridges set up here; bringing them all up.`];
  let startedCount = 0;
  let runningCount = 0;
  bridges.forEach((bridge, i) => {
    const number = i + 1;
    if (number > allowed) {
      lines.push(`${number}. ${bridge.name} was left down: this machine may run ${allowed}.`);
      return;
    }
    const started = ensureStarted(start, bridge);
    if (!started.ok) {
      lines.push(`${number}. ${bridge.name} could not start: ${started.error}`);
      return;
    }
    const pid = started.pid ? ` (pid ${started.pid})` : '';
    if (started.already) {
      runningCount += 1;
      lines.push(`${number}. ${bridge.name} was already running${pid}.`);
      return;
    }
    startedCount += 1;
    lines.push(`${number}. ${bridge.name} is up${pid}.`);
    if (!started.persistent) lines.push('   It will not come back after a restart.');
  });
  if (startedCount) lines.push(`${startedCount} started; ${runningCount} already answering.`);
  else if (runningCount) lines.push('Nothing had to start: every bridge this machine may run was already up.');
  return lines.join('\n');
}

// The server cap is the permission. The local number cannot raise it. When the
// server cannot be asked, only the free bridge may be started from chat.
async function bridgeLimit(ctx) {
  const local = readWorkflowRules(ctx.values).maxBridges;
  if (!ctx.enforceServerCap) return local;
  try {
    const installId = await ensureInstallId(ctx.seatDir || seatDirectory());
    const allowance = await getAllowance(licenseBase(ctx.values), installId, ctx.fetchImpl);
    if (!allowance.ok) return 1;
    return Math.min(local, allowance.maxBridges || 1 + allowance.allowedExtra);
  } catch {
    return 1;
  }
}

function ensureStarted(start, bridge) {
  if (bridge.running) return { ok: true, already: true, pid: bridge.pid };
  try {
    return start({ id: bridge.id, envFile: bridge.envPath }) ?? { ok: false, error: 'no answer from the starter' };
  } catch (error) {
    return { ok: false, error: error?.message ?? String(error) };
  }
}

function describeBridges(bridges, allowed) {
  const running = bridges.filter((bridge) => bridge.running).length;
  const lines = [`${bridges.length} of ${allowed} bridges set up here; ${running} answering.`];
  bridges.forEach((bridge, i) => {
    const state = bridge.running ? `running${bridge.pid ? ` (pid ${bridge.pid})` : ''}` : 'not started';
    const repo = bridge.repo ? ` · ${bridge.repo.split('/').filter(Boolean).pop()}` : '';
    const bot = bridge.bot ? ` · bot ${bridge.bot}` : '';
    lines.push(`${i + 1}. ${bridge.name} · ${state}${repo}${bot}`);
  });
  if (bridges.length < allowed) {
    const left = allowed - bridges.length;
    lines.push(`Room for ${left} more: run make wizard and pick "Add another bridge".`);
  }
  if (bridges.length > allowed) {
    lines.push(`That is more than the ${allowed} this machine may run. Drop one, or add a seat.`);
  }
  lines.push('Reply "enable N" to start one, or "enable all" to start every one that is not running.');
  return lines.join('\n');
}

function bridgeChatKey(ctx) {
  return String(ctx.chatId || ctx.values?.TELEGRAM_CHAT_ID || '').trim() || 'chat';
}

// `/new` drops this chat's session so the next message starts with an empty
// transcript. Nothing in the repository or the queue is touched.
async function newSessionReply({ ctx }) {
  const key = bridgeChatKey(ctx);
  const had = Boolean(ctx.state?.sessions?.[key]);
  if (ctx.state) {
    if (ctx.state.sessions) delete ctx.state.sessions[key];
    if (ctx.state.sessionSignatures) delete ctx.state.sessionSignatures[key];
    if (ctx.state.sessionTurns) ctx.state.sessionTurns[key] = 0;
    if (ctx.state.sessionUsage) delete ctx.state.sessionUsage[key];
    if (ctx.state.hermesSessions) delete ctx.state.hermesSessions[key];
    if (Array.isArray(ctx.state.chat)) ctx.state.chat = [];
    if (ctx.state.clineSessionId) ctx.state.clineSessionId = '';
  }
  if (ctx.values && ctx.state) {
    await saveState(ctx.values, stateSnapshot(ctx.state)).catch(() => {});
  }
  return {
    reply: had
      ? 'Fresh chat session. The next message starts with no old context.'
      : 'No old session was kept. The next message starts fresh.',
  };
}

// `/compact` keeps the session but marks it for rotation on the next message.
// The rotation carries a short recap of the last couple of exchanges instead of
// the whole transcript, which is the cheap version of a compaction summary.
async function compactReply({ ctx }) {
  const key = bridgeChatKey(ctx);
  if (!ctx.state?.sessions?.[key]) {
    return { reply: 'Nothing to compact: the next message starts a fresh session.' };
  }
  if (!ctx.state.sessionSignatures || typeof ctx.state.sessionSignatures !== 'object') {
    ctx.state.sessionSignatures = {};
  }
  ctx.state.sessionSignatures[key] = 'compact';
  if (ctx.state.sessionTurns) ctx.state.sessionTurns[key] = 0;
  if (ctx.values && ctx.state) {
    await saveState(ctx.values, stateSnapshot(ctx.state)).catch(() => {});
  }
  return {
    reply: 'Compacting: the next message starts a fresh session with a short recap of the recent chat.',
  };
}

async function usageReply({ ctx }) {
  const key = bridgeChatKey(ctx);
  const model =
    ctx.values.CLINE_MODEL || ctx.values.OPENROUTER_CODING_MODEL || ctx.values.LOCAL_LLM_MODEL || '(not set)';
  const turns = Number(ctx.state?.sessionTurns?.[key] ?? 0);
  const maxTurns = sessionMaxTurns(ctx.values);
  const maxInput = sessionMaxInputTokens(ctx.values);
  const backend = String(ctx.values.AGENT_CLI ?? '').trim().toLowerCase() === 'cline' ? 'cline' : 'hermes';
  const currentSession =
    backend === 'hermes'
      ? ctx.state?.hermesSessions?.[key]?.name || ''
      : ctx.state?.sessions?.[key] || '';
  const lines = [
    `agent: ${backend}`,
    `model: ${model}`,
    `reasoning effort: ${reasoningEffort(ctx.values)}`,
    `sort model: ${ctx.values.OPENROUTER_SORT_MODEL || model} (reasoning off)`,
    `max output: ${chatMaxOutputTokens(ctx.values).toLocaleString('en-US')} chat · ${cliMaxOutputTokens(ctx.values).toLocaleString('en-US')} CLI tokens per call`,
    `session turns: ${turns}${maxTurns > 0 ? ` / ${maxTurns}` : ' (no rotation)'}`,
    `session: ${currentSession || 'no session yet'}`,
  ];
  const usage = ctx.state?.sessionUsage?.[key];
  if (usage) {
    const last = Number(usage.lastInputTokens ?? 0);
    const biggest = Number(usage.maxInputTokens ?? 0);
    const totalIn = Number(usage.totalInputTokens ?? 0);
    const totalOut = Number(usage.totalOutputTokens ?? 0);
    const reasoning = Number(usage.reasoningTokens ?? 0);
    if (last || biggest || totalIn || totalOut) {
      lines.push(
        `context: ${last.toLocaleString('en-US')} input tokens now` +
          (maxInput > 0 ? ` (rotates at ${maxInput.toLocaleString('en-US')}; high watermark ${biggest.toLocaleString('en-US')})` : ' (no rotation cap)'),
      );
      lines.push(
        `session total: ${totalIn.toLocaleString('en-US')} in / ${totalOut.toLocaleString('en-US')} out` +
          (reasoning ? ` (${reasoning.toLocaleString('en-US')} reasoning)` : '') +
          ` over ${Number(usage.calls ?? 0)} model call(s)`,
      );
    }
  }
  const taskUsage = ctx.state?.taskUsage;
  if (taskUsage && taskUsage.date === stampOf(new Date())) {
    const fmt = (n) => Number(n || 0).toLocaleString('en-US');
    lines.push(
      `tasks today: ${taskUsage.tasks} · ${fmt(taskUsage.inputTokens)} in / ${fmt(taskUsage.outputTokens)} out` +
        (taskUsage.reasoningTokens ? ` (${fmt(taskUsage.reasoningTokens)} reasoning)` : '') +
        (taskUsage.cost ? ` · $${Number(taskUsage.cost).toFixed(4)}` : ''),
    );
  }
  lines.push(costUsageLine(await readCostUsage(ctx.values)));
  const spend = await todaySpend(ctx.values, ctx).catch(() => null);
  if (spend) {
    const state = capState({ spend });
    lines.push(describeSpend(spend));
    if (state.level === 'hard' || state.level === 'soft' || state.level === 'near') lines.push(state.message);
  }
  return lines.join('\n');
}

async function statusReply({ ctx }) {
  const kind = String(ctx.values.TASK_SOURCE || 'file').toLowerCase();
  if (ctx.source) {
    const listed = await ctx.source.list({ status: 'approved' });
    const lines = [`tasks from: ${kind}`];
    if (!listed.ok) lines.push(`could not read them: ${listed.error}`);
    else {
      lines.push(`approved there: ${listed.tasks.length}`);
      for (const task of listed.tasks.slice(0, 3)) lines.push(`- ${task.title || task.id}`);
    }
    if (ctx.state?.running) lines.push(`running: ${ctx.state.running}`);
    if (typeof ctx.activeProgress?.summary === 'function') {
      const live = String(ctx.activeProgress.summary() ?? '').trim();
      if (live) lines.push(live);
    }
    if (ctx.state?.lastGate) lines.push(`last gate: ${ctx.state.lastGate}`);
    lines.push(costUsageLine(await readCostUsage(ctx.values)));
    return lines.join('\n');
  }
  const queue = await readQueueFile(ctx.values, ctx);
  if (!queue.ok) return queue.error;
  const lines = [
    queueSnapshot(queue.text, { cap: readWorkflowRules(ctx.values).maxConcurrentTasks }),
  ];
  if (ctx.state?.running) lines.push(`running: ${ctx.state.running}`);
  if (typeof ctx.activeProgress?.summary === 'function') {
    const live = String(ctx.activeProgress.summary() ?? '').trim();
    if (live) lines.push(live);
  }
  if (ctx.state?.lastGate) lines.push(`last gate: ${ctx.state.lastGate}`);
  lines.push(describeUsage(await todayUsage(ctx.values, ctx), readWorkflowRules(ctx.values)));
  lines.push(costUsageLine(await readCostUsage(ctx.values)));
  const sorted = lastSortedAt(queue.text);
  lines.push(sorted ? `last sort: ${sorted}` : 'never sorted');
  return lines.join('\n');
}

async function approveReply({ ctx, command }) {
  if (sourceKind(ctx) !== 'file') {
    const missing = needsTrackerSupport(ctx, 'approve', ctx.source?.approve);
    if (missing) return { reply: missing };
    if (!ctx.source?.listBacklog) return { reply: `approve needs a backlog list, which ${sourceKind(ctx)} does not have here.` };
    const backlog = await ctx.source.listBacklog();
    if (!backlog.ok) return { reply: `Could not read the backlog: ${backlog.error}` };
    const picked = [];
    for (const number of command.numbers) {
      const task = backlog.tasks[number - 1];
      if (task) picked.push(task);
    }
    if (!picked.length) return { reply: 'None of those backlog numbers exist there.' };
    const moved = [];
    for (const task of picked) {
      const result = await ctx.source.approve(task);
      if (!result.ok) return { reply: `Approved ${moved.length} then stopped: ${result.error}` };
      moved.push(task.title || task.id);
    }
    return { reply: `Approved in ${sourceKind(ctx)}: ${moved.join(', ')}. Reply "start next" to run one.` };
  }
  const queue = await readQueueFile(ctx.values, ctx);
  if (!queue.ok) return { reply: queue.error };
  const result = approveBacklog(queue.text, command.numbers);
  if (!result.ok) return { reply: result.error };
  const saved = await writeQueueFile(ctx.values, result.text, { commitMessage: 'queue: approve' });
  return { reply: `Approved ${command.numbers.join(', ')}. Reply "start next" to run it.${queueNote(saved.published)}` };
}

// `done 1` (or "mark 1 as done") closes an approved task that is already built,
// without starting a run or creating a branch.
async function doneReply({ ctx, command }) {
  if (sourceKind(ctx) !== 'file') {
    const missing = needsTrackerSupport(ctx, 'done', ctx.source?.complete);
    if (missing) return { reply: missing };
    if (!ctx.source?.list) return { reply: `done needs an approved list, which ${sourceKind(ctx)} does not have here.` };
    const listed = await ctx.source.list({ status: 'approved' });
    if (!listed.ok) return { reply: `Could not read the approved list: ${listed.error}` };
    const task = (listed.tasks ?? [])[command.number - 1];
    if (!task) return { reply: `There is no approved task ${command.number} there.` };
    const completed = await ctx.source.complete(task, {
      summary: 'Marked done from chat.',
      branch: '',
      gates: '',
    });
    if (!completed.ok) return { reply: `Could not mark it done: ${completed.error}` };
    return { reply: `Marked approved task ${command.number} done in ${sourceKind(ctx)}: ${task.title || task.id}.` };
  }
  const queue = await readQueueFile(ctx.values, ctx);
  if (!queue.ok) return { reply: queue.error };
  const result = completeApproved(queue.text, command.number, `Done ${stampOf(new Date())}: marked done from chat.`);
  if (!result.ok) return { reply: result.error };
  const saved = await writeQueueFile(ctx.values, result.text, { commitMessage: 'queue: done' });
  return { reply: `Marked approved task ${command.number} done.${queueNote(saved.published)}` };
}

// `delete 3` removes numbered tasks from a queue section without calling a
// model. It changes the queue file only; a tracker source is left alone.
async function removeReply({ ctx, command }) {
  if (sourceKind(ctx) !== 'file') {
    return { reply: `Deleting tasks from chat works on the queue file; ${sourceKind(ctx)} was not changed.` };
  }
  const queue = await readQueueFile(ctx.values, ctx);
  if (!queue.ok) return { reply: queue.error };
  const result = removeFromSection(queue.text, command.section, command.numbers);
  if (!result.ok) return { reply: result.error };
  const label = (SECTION_LABEL[command.section] || command.section).toLowerCase();
  const saved = await writeQueueFile(ctx.values, result.text, {
    commitMessage: `queue: delete from ${label}`.slice(0, 72),
  });
  return { reply: `Deleted ${result.removed} task(s) from ${label} (${command.numbers.join(', ')}).${queueNote(saved.published)}` };
}

function addedTasks(command) {
  const tasks = (command.tasks?.length ? command.tasks : [command.task]).map((task) => String(task ?? '').trim()).filter(Boolean);
  const section = command.section || (command.approve ? 'approved' : 'backlog');
  return { tasks, section };
}

function addedLine(item) {
  return item.short || taskParts(item.text).short;
}

function describeAdded({ section, stored, pushed }) {
  const titles = stored.map(addedLine).filter(Boolean);
  if (stored.length <= 1) {
    const title = titles[0] ? `\n${titles[0]}` : '';
    if (section === 'approved') return `Added and approved. Reply "start next" to run it.${title}${pushed}`;
    if (section === 'inProgress') return `Added to in progress.${title}${pushed}`;
    if (section === 'done') return `Added to done.${title}${pushed}`;
    return `Added to the backlog. Reply "approve N" when you want it run.${title}${pushed}`;
  }
  const list = titles.map((title, i) => `${i + 1}. ${title}`).join('\n');
  if (section === 'approved') return `Added ${stored.length} to approved. Reply "start next" to run the first.\n${list}${pushed}`;
  if (section === 'inProgress') return `Added ${stored.length} to in progress.\n${list}${pushed}`;
  if (section === 'done') return `Added ${stored.length} to done.\n${list}${pushed}`;
  return `Added ${stored.length} to the backlog. Reply "approve N" when you want one run.\n${list}${pushed}`;
}

async function addReply({ ctx, command }) {
  const { tasks, section } = addedTasks(command);
  if (!tasks.length) return { reply: 'add needs the task text, e.g. "add fix the login"' };

  if (sourceKind(ctx) !== 'file') {
    if (section !== 'approved' && section !== 'backlog') {
      return { reply: `${sourceKind(ctx)} can add to the backlog or to approved. In progress and done fill in when a task runs.` };
    }
    const missing = needsTrackerSupport(ctx, 'add', ctx.source?.create);
    if (missing) return { reply: missing };
    const made = [];
    for (const task of tasks) {
      const stored = await storedTask(ctx.llm, task);
      const parts = taskParts(stored.text);
      const created = await ctx.source.create({
        title: parts.short,
        body: parts.summarized || parts.full !== parts.short ? parts.full : '',
        approve: section === 'approved',
      });
      if (!created.ok) {
        const prefix = made.length ? `Created ${made.length}, then stopped: ` : 'Could not create it: ';
        return { reply: `${prefix}${created.error}` };
      }
      made.push(created.task?.id || created.key || 'the tracker');
    }
    if (made.length === 1) {
      return {
        reply: section === 'approved'
          ? `Created ${made[0]} and approved it. Reply "start next" to run it.`
          : `Created ${made[0]} in the backlog. Reply "approve N" when you want it run.`,
      };
    }
    return {
      reply: section === 'approved'
        ? `Created ${made.length} and approved them: ${made.join(', ')}. Reply "start next" to run one.`
        : `Created ${made.length} in the backlog: ${made.join(', ')}. Reply "approve N" when you want one run.`,
    };
  }

  const queue = await readQueueFile(ctx.values, ctx);
  if (!queue.ok) return { reply: queue.error };
  const stored = [];
  for (const task of tasks) stored.push(await storedTask(ctx.llm, task));
  const added = addToSection(queue.text, section, stored.map((item) => item.text));
  if (!added.ok) return { reply: added.error };
  const saved = await writeQueueFile(ctx.values, added.text, { commitMessage: 'queue: add' });
  return { reply: describeAdded({ section, stored, pushed: queueNote(saved.published) }) };
}

function stopReply({ ctx }) {
  if (!ctx.state?.childKill) return { reply: 'Nothing is running.' };
  ctx.state.childKill();
  return { reply: 'Stopped.' };
}

// `sort now`: read the approved list, ask the sorting model for an order, and
// write it back.
export async function sortQueue({ ctx, force = false }) {
  const { values, llm } = ctx;
  if (sourceKind(ctx) !== 'file') return sortTracker({ ctx, force });
  const queue = await readQueueFile(values, ctx);
  if (!queue.ok) return queue.error;
  const due = force
    ? { due: true }
    : dueForSort({ lastSortStamp: lastSortedAt(queue.text), sortTime: values.SORT_TIME });
  if (!due.due) return `Not sorting: ${due.reason}.`;

  const { entries } = readApproved(queue.text);
  if (entries.length < 2) return 'Nothing to sort: fewer than two approved tasks.';
  if (!llm) return 'No model configured, so the queue was left alone.';

  const list = entries.map((e, i) => `${i + 1}. ${e.text.split('\n')[0]}`).join('\n');
  const answer = await llm.chat({
    forSort: true,
    messages: [
      {
        role: 'system',
        content:
          'You order a software backlog. Reply with the task numbers in the order they should be done, best first, as a comma separated list and nothing else. Judge by value, risk, and what blocks what.',
      },
      { role: 'user', content: list },
    ],
  });
  if (!answer.ok) return `Sort failed: ${answer.error}`;
  const order = parseOrderAnswer(answer.text, entries.length);
  const sorted = reorderApproved(queue.text, order);
  if (!sorted.ok) return sorted.error;
  let pushed = '';
  if (sorted.changed) {
    const saved = await writeQueueFile(values, sorted.text, { commitMessage: 'queue: sort' });
    pushed = queueNote(saved.published);
  }
  return `Sorted ${entries.length} approved tasks with ${answer.model}.${pushed}`;
}

// Trackers cannot be re-ordered by API (GitHub has no issue order; Jira priority
// is too coarse), so the sort records today's order and `start next` follows it.
async function sortTracker({ ctx, force }) {
  const { values, llm, source } = ctx;
  if (!source?.list) return `Not sorting: ${sourceKind(ctx)} has no task list here.`;
  const kind = sourceKind(ctx);

  const order = await readOrder(values, ctx);
  const today = stampOf(new Date());
  if (!force && order.date === today) return 'Not sorting: already sorted today.';

  const listed = await source.list({ status: 'approved' });
  if (!listed.ok) return `Not sorting: could not read ${kind}: ${listed.error}`;
  const tasks = listed.tasks ?? [];
  if (tasks.length < 2) return 'Nothing to sort: fewer than two approved tasks.';
  if (!llm) return 'No model configured, so the order was left alone.';

  const list = tasks.map((task, i) => `${i + 1}. ${task.title || task.id}`).join('\n');
  const answer = await llm.chat({
    forSort: true,
    messages: [
      {
        role: 'system',
        content:
          'You order a software backlog. Reply with the task numbers in the order they should be done, best first, as a comma separated list and nothing else. Judge by value, risk, and what blocks what.',
      },
      { role: 'user', content: list },
    ],
  });
  if (!answer.ok) return `Sort failed: ${answer.error}`;

  const indexes = parseOrderAnswer(answer.text, tasks.length);
  const ordered = [
    ...indexes.map((i) => tasks[i]),
    ...tasks.filter((_, i) => !indexes.includes(i)),
  ];
  const saved = await saveOrder(values, ordered.map((task) => task.id), ctx);
  if (!saved.ok) return `Sorted, but could not record it: ${saved.error}`;
  return `Sorted ${tasks.length} approved ${kind} tasks with ${answer.model}; "start next" follows that order today.`;
}
