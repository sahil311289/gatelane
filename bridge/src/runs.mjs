// The parts that touch the world: start a task, run the agent, run the gate, and
// ship the branch. Every one takes its side effects from `ctx`, so a test can run
// the whole pipeline against fakes.

import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';

import { agentSpeech, buildClineArgs, buildPrompt, CODE_RULE, runCline } from './cline.mjs';
import { actSessionConfig, connectHub, hubDropped, hubRetryDelayMs, modelFetchReset, readHubLock, runHubTurn } from './hubchat.mjs';
import { evidenceDirFor, postEvidence, prepareEvidenceForBranch, readWatermark, writeWatermark } from './evidence.mjs';
import { asksForUser, handedBackNote, keepGoingLimit, keepGoingPrompt, stripWaiting, WAITING } from './keepgoing.mjs';
import { writeRunLog } from './runlog.mjs';
import { scanForSecrets } from './secrets.mjs';
import { capCheck, recordRun, todayUsage } from './usage.mjs';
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
import { chunkText } from './telegram.mjs';

export async function readRules(values, ctx) {
  if (ctx.readRules) return ctx.readRules(values);
  const repos = workRepos(values);
  const chunks = [];
  for (const repo of repos) {
    try {
      const text = await readFile(join(repo, '.clinerules'), 'utf8');
      if (!text.trim()) continue;
      chunks.push(repos.length > 1 ? `# ${basename(repo)}\n${text.trim()}` : text);
    } catch {
      // a repo with no rules file is normal
    }
  }
  return chunks.join('\n\n');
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

function clineOptions(values, prompt, { timeoutMinutes } = {}) {
  const minutes = Number(timeoutMinutes ?? values.TASK_TIMEOUT_MINUTES ?? 45) || 45;
  return {
    prompt,
    cwd: workspaceCwd(values),
    model: values.CLINE_MODEL || values.OPENROUTER_CODING_MODEL || '',
    provider: values.CLINE_PROVIDER || '',
    apiKey: values.OPENROUTER_API_KEY || '',
    timeoutSeconds: minutes * 60,
    json: values.CLINE_JSON !== 'false',
    extraArgs: (values.CLINE_EXTRA_ARGS || '').split(' ').filter(Boolean),
  };
}

const BUSY = 'Still on the last message. Say stop to end it.';

export function chatTimeoutMinutes(values = {}) {
  const asked = Number(values.CHAT_TIMEOUT_MINUTES);
  const chat = Number.isFinite(asked) && asked > 0 ? asked : 10;
  const task = Number(values.TASK_TIMEOUT_MINUTES);
  const ceiling = Number.isFinite(task) && task > 0 ? task : 45;
  return Math.min(chat, ceiling);
}

export async function runStart(args) {
  if (args.ctx?.state?.agentBusy) return BUSY;
  if (args.ctx?.state) args.ctx.state.agentBusy = true;
  try {
    return await runStartWork(args);
  } finally {
    if (args.ctx?.state) args.ctx.state.agentBusy = false;
    if (args.ctx?.state?.clearActiveOnDone) {
      args.ctx.state.clearActiveOnDone = false;
      await persistTurn(args.ctx, null);
    }
  }
}

// The words the model gets when the process comes back with work still open.
export function resumePrompt({ tasks = [], lastRequest = '', queueFile = '' } = {}) {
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
  const lastRequest = String(active?.text ?? '').trim();
  if (!tasks.length && !active) return null;
  return {
    tasks,
    lastRequest,
    chatId: String(ctx.values?.TELEGRAM_CHAT_ID || active?.chatId || '').trim(),
    queueFile: queueFileOf(ctx.values),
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
  } else {
    const text = String(active.text ?? '').trim().slice(0, 500);
    const chatId = String(active.chatId ?? '').trim();
    ctx.state.active = text || chatId
      ? { chatId, kind: active.kind === 'task' ? 'task' : 'chat', text }
      : null;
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
    return `Not starting: could not fetch the repos: ${error?.message ?? error}`;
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
  const ruleText = await readRules(values, ctx);
  // Media for this run: the queue repo's evidence folder, named after the branch,
  // created and gitignored before the agent starts so it has somewhere to write.
  const evidence = await prepareEvidenceForBranch(values, branch).catch((error) => ({
    dir: evidenceDirFor(values),
    error: error?.message ?? String(error),
  }));
  const prompt = buildPrompt({
    task: parts.summarized ? `${parts.short}\n\n${parts.full}` : entry.text,
    rules: ruleText,
    queueFile: values.QUEUE_FILE || 'README.md',
    branch,
    evidenceDir: evidence.dir,
    gateCommand: gateSummary(values),
    repos,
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

  const run = await (ctx.runCline ?? runCline)({
    args: (ctx.buildArgs ?? buildClineArgs)(clineOptions(values, prompt)),
    cwd: workspaceCwd(values),
    command: values.CLINE_COMMAND || 'cline',
    timeoutMs: Number(values.TASK_TIMEOUT_MINUTES || 45) * 60_000,
    onChild: (child) => {
      if (state) state.childKill = () => child.kill('SIGTERM');
    },
  });
  if (state) state.childKill = null;

  const gate = await runGates(values, ctx);
  if (state) {
    state.openTasks = Math.max(0, (state.openTasks ?? 1) - 1);
    state.lastGate = gate.ok ? 'passed' : 'failed';
    state.running = state.openTasks > 0 ? 'another task' : '';
  }

  const gatePassed = gate.ok || !rules.requireGate;
  let commitNote = '';
  if (run.ok && gatePassed && ctx.git) {
    const queueRel = (values.QUEUE_REPO || '').trim() ? '' : String(values.QUEUE_FILE || 'README.md');
    const groups = ctx.git.changesByRepo?.() ?? null;
    const changed = groups
      ? groups.flatMap((group) => taskChanges(group.lines, group.cwd === values.AGENT_REPO ? queueRel : ''))
      : taskChanges(ctx.git.changedFiles(), queueRel);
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
        } else if (rules.prMode && ctx.git.openPr) {
          const pr = ctx.git.openPr({
            branch,
            base: values.GIT_BASE_BRANCH || 'main',
            title: entry.text.split('\n')[0].slice(0, 70),
            body: `Opened by Gatelane for the task in the queue.\n\nGate: ${values.GATE_COMMAND} passed.`,
            ghCommand: values.GH_COMMAND || 'gh',
          });
          commitNote = pr.ok
            ? `pushed \`${branch}\` and ${pr.reused ? 'reused' : 'opened'} the pull request ${pr.url || `#${pr.number}`}`
            : `pushed \`${branch}\`, but the pull request failed: ${pr.error}`;
        } else {
          const where = committed.repos?.length ? ` in ${committed.repos.join(', ')}` : '';
          commitNote = `pushed \`${branch}\`${where}`;
        }
      } else {
        commitNote = `commit failed: ${committed.error}`;
      }
    } else {
      commitNote = 'no file changes';
    }
  }

  const title = entry.text.split('\n')[0].slice(0, 90);
  const lines = [`${run.ok ? 'Finished' : 'Stopped'}: ${title}`, `Branch \`${branch}\`.`];
  if (commitNote) lines.push(commitNote.endsWith('.') ? commitNote : `${commitNote}.`);
  const perRepo = gate.detail && /: (passed|failed)/.test(gate.detail);
  lines.push(perRepo
    ? `Gate ${gate.ok ? 'passed' : 'failed'}: ${gate.detail}.`
    : `Gate ${gate.ok ? 'passed' : 'failed'}.`);
  if (!run.ok) lines.push(run.timedOut ? 'The agent timed out.' : `The agent stopped (exit ${run.exitCode ?? 'n/a'}).`);
  if (updated.length) lines.push(`Updated ${updated.join(', ')} from ${values.GIT_BASE_BRANCH || 'main'}.`);
  lines.push(run.ok && gate.ok
    ? 'Reply "ship it" to merge, or "rework <note>" to try again.'
    : 'Reply "rework <note>" to try again.');

  const spentAfter = await todaySpend(values, ctx).catch(() => spend);
  const moneyAfter = capState({ spend: spentAfter });
  if (moneyAfter.level === 'soft' || moneyAfter.level === 'near') {
    if (!(await warnedToday(values, moneyAfter.level, ctx))) {
      await markWarned(values, moneyAfter.level, ctx);
      lines.push(moneyAfter.message);
    }
  }
  if (moneyAfter.caps && (moneyAfter.caps.soft > 0 || moneyAfter.caps.hard > 0)) lines.push(describeSpend(spentAfter));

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
  if (evidence.dir && ctx.telegram?.sendPhoto) {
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

function liveReply(telegram) {
  if (!telegram?.send) return { push() {}, tool() {}, async finish() { return false; } };
  let messageId = null;
  let text = '';
  let timer = null;
  let chain = Promise.resolve();
  const flush = () => {
    chain = chain.then(async () => {
      const body = text.trim();
      if (!body) return;
      if (!messageId) {
        // The bubble holds one message. Anything past the first goes out at
        // finish, so the same words are never sent twice.
        const [first] = chunkText(body);
        const sent = await telegram.send(first ?? body);
        messageId = sent?.result?.message_id ?? null;
        return;
      }
      if (telegram.edit) await telegram.edit(messageId, body);
    }).catch(() => {});
    return chain;
  };
  return {
    push(delta) {
      text += String(delta ?? '');
      if (timer) return;
      timer = setTimeout(() => {
        timer = null;
        flush();
      }, 500);
    },
    tool(name) {
      const label = String(name ?? '').trim();
      if (!label || text.includes(label)) return;
      this.push(text.trim() ? `\n${label}\n` : `${label}\n`);
    },
    // A cut-off model reply is not the answer. Drop it before the retry, so the
    // next turn does not grow onto the error text.
    reset() {
      text = '';
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    },
    async finish(finalText) {
      const final = String(finalText ?? '').trim();
      if (final) text = final;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      await flush();
      if (!messageId) return false;
      // A long answer is the whole answer: the bubble keeps the first message and
      // the rest follows as its own messages, in order.
      const chunks = chunkText(text.trim());
      if (chunks.length > 1) {
        if (telegram.edit) await telegram.edit(messageId, chunks[0]);
        for (const chunk of chunks.slice(1)) await telegram.send(chunk);
      }
      return true;
    },
  };
}

export function chatInstruction(values = {}) {
  const repos = workRepos(values);
  const queue = queuePaths(values).file;
  const parts = [
    CODE_RULE,
    'Their latest message is the task. Carry it out, including running the commands that produce the result they asked for.',
    'The queue lists other work. It does not replace, postpone, or narrow what they just asked. If they ask for something the queue calls finished or out of scope, do that thing anyway.',
    `Stop only when you need an answer from them, and then end your message with the line ${WAITING}. A turn that ends without that line is continued for you, so do not stop between the steps of the work you were asked to do.`,
  ];
  if (repos.length) parts.push(`The code is in ${repos.join(', ')}.`);
  if (queue) parts.push(`The queue file is ${queue}.`);
  return parts.join(' ');
}

const MODEL_FETCH_TRIES = 3;

async function runCliChat(ctx, text) {
  const { values } = ctx;
  const sleep = sleepOf(ctx);
  const minutes = Number(values.TASK_TIMEOUT_MINUTES || 45) || 45;
  const prompt = String(text ?? '').trim();
  for (let attempt = 1; attempt <= MODEL_FETCH_TRIES; attempt++) {
    const run = await (ctx.runCline ?? runCline)({
      args: (ctx.buildArgs ?? buildClineArgs)({
        ...clineOptions(values, prompt, { timeoutMinutes: minutes }),
        system: chatInstruction(values),
        act: true,
      }),
      cwd: sessionCwd(values),
      command: values.CLINE_COMMAND || 'cline',
      timeoutMs: minutes * 60_000,
      onChild: (child) => {
        if (ctx.state) ctx.state.childKill = () => child.kill('SIGTERM');
      },
    });
    const speech = agentSpeech(run.output);
    const failure = speech || run.error || '';
    if (modelFetchReset(failure)) {
      if (attempt < MODEL_FETCH_TRIES) {
        const wait = hubRetryDelayMs(attempt);
        ctx.log?.(`model response was cut off; retrying in ${Math.round(wait / 1000)}s`);
        await sleep(wait);
        continue;
      }
      return 'The model connection dropped before the answer arrived. Send that again.';
    }
    if (speech) return speech;
    return run.ok
      ? 'The model finished without a reply of its own.'
      : `Stopped before answering (${run.error || 'no exit code'}).`;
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
  }));
  const sessionId = sessionIdFrom(created);
  if (!sessionId) throw new Error('hub session create returned no session id');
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
      sessionId = live;
    }
  }
  if (!sessionId) sessionId = await openSession(ctx, client);
  else if (ctx.state) {
    ctx.state.clineSessionId = sessionId;
    ctx.state.activeChatId = key;
  }
  return sessionId;
}

async function speakOnSession(ctx, client, sessionId, text, live, delivery, flags) {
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
  return runHubTurn({
    client,
    sessionId,
    prompt: text,
    delivery,
    onText: (delta) => live.push(delta),
    onTool: (name) => {
      if (flags) flags.sawTool = true;
      live.tool(name);
    },
  });
}

export function continueAfterDrop(text) {
  return `The previous session dropped. Continue this work from the repository as it is now.\n\n${text}`;
}

export function steerAfterDrop(text) {
  const said = String(text ?? '').trim();
  const lead = 'The connection dropped. Continue the current work and finish.';
  return said ? `${lead}\n\n${said}` : lead;
}

async function runHubChat(ctx, text, live, flags) {
  const sleep = sleepOf(ctx);
  const budget = Number.isFinite(Number(ctx.hubRetryBudgetMs)) ? Number(ctx.hubRetryBudgetMs) : 10 * 60 * 1000;
  const started = Date.now();
  let hubFailures = 0;
  let modelRetries = 0;
  let replacedSession = false;
  let droppedOnce = false;
  if (ctx.state) {
    ctx.state.hubCancel = false;
    ctx.state.childKill = () => {
      ctx.state.hubCancel = true;
    };
  }
  for (;;) {
    if (ctx.state?.hubCancel || ctx.state?.stopping) return '';
    const client = await ensureHubReady(ctx);
    if (!client) return null;
    const key = chatKey(ctx);
    const sessions = ctx.state ? chatSessions(ctx.state) : {};
    const before = String(sessions[key] ?? '').trim();
    try {
      const sessionId = await ensureSession(ctx, client);
      const reused = Boolean(before && before === sessionId);
      // A replaced session has no memory of the task, so it is told to pick the
      // work up from the repository instead of starting cold.
      const prompt = replacedSession
        ? continueAfterDrop(text)
        : droppedOnce
          ? reused
            ? steerAfterDrop(text)
            : continueAfterDrop(text)
          : text;
      const delivery = droppedOnce && reused ? 'steer' : undefined;
      return await speakOnSession(ctx, client, sessionId, prompt, live, delivery, flags);
    } catch (error) {
      if (ctx.state?.hubCancel || ctx.state?.stopping) return '';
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
  if (!ctx.telegram?.sendPhoto) return 0;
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

async function runConversation(ctx, text) {
  const startedAt = Date.now();
  if (ctx.state) ctx.state.activeChatId = chatKey(ctx);
  const live = liveReply(ctx.telegram);
  const limit = keepGoingLimit(ctx.values);
  const viaHub = !(ctx.skipHub ?? Boolean(ctx.runCline));
  const flags = { sawTool: false };
  let nudges = 0;
  let waiting = false;
  let pending = String(text ?? '').trim();
  let last = '';
  while (pending) {
    const current = pending;
    let speech = null;
    flags.sawTool = false;
    if (viaHub) {
      try {
        speech = await runHubChat(ctx, current, live, flags);
      } catch (error) {
        speech = null;
        ctx.log?.(`hub chat failed: ${error?.message ?? error}`);
      }
    }
    const cancelled = Boolean(ctx.state?.hubCancel || ctx.state?.stopping);
    waiting = asksForUser(speech);
    if (cancelled) last = '';
    else if (speech == null) last = await runCliChat(ctx, current);
    else last = stripWaiting(speech) || 'The model finished without a reply of its own.';
    let next = String(ctx.state?.pendingSteer ?? '').trim();
    if (ctx.state) ctx.state.pendingSteer = '';
    // A turn that did work and then stopped without asking anything is continued,
    // on the same session, until it either asks or runs out of allowance. A local
    // model is free, so there the allowance is unlimited.
    if (!next && viaHub && speech && flags.sawTool && !waiting && !cancelled && nudges < limit) {
      nudges += 1;
      ctx.log?.(`reply asked nothing; keeping it going (${Number.isFinite(limit) ? `${nudges}/${limit}` : `nudge ${nudges}`})`);
      next = keepGoingPrompt();
    }
    pending = next;
  }
  const handedBack = viaHub && !waiting && Number.isFinite(limit) && nudges >= limit && limit > 0;
  if (handedBack) last = `${last}\n\n${handedBackNote}`.trim();
  const shown = await live.finish(last);
  const captured = await postRunMedia(ctx, { sinceMs: startedAt, caption: String(text ?? '').trim().slice(0, 40) });
  const note = captured ? `${captured} screenshot${captured === 1 ? '' : 's'} posted.` : '';
  if (shown) return note;
  return note ? `${last}\n\n${note}` : last;
}

export async function runOneOff({ ctx, text }) {
  const said = String(text ?? '').trim();
  if (!said) return { reply: '' };
  if (ctx.state?.agentBusy) {
    const key = chatKey(ctx);
    const sessionId = chatSessions(ctx.state)[key] || '';
    const queueSteer = () => {
      const prev = String(ctx.state.pendingSteer ?? '').trim();
      ctx.state.pendingSteer = prev ? `${prev}\n${said}` : said;
    };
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
    } else if (!ctx.state.activeChatId || ctx.state.activeChatId === key) {
      queueSteer();
    } else {
      return { reply: 'Still working in another chat. Say stop to end it.' };
    }
    return { reply: 'Steering current task.' };
  }
  if (ctx.state) ctx.state.agentBusy = true;
  return {
    reply: '',
    follow: async () => {
      try {
        if (!ctx.state?.active) {
          await persistTurn(ctx, { chatId: chatKey(ctx), kind: 'chat', text: said });
        }
        return await runConversation(ctx, said);
      } finally {
        if (ctx.state) {
          ctx.state.agentBusy = false;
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
