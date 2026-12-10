// The parts that touch the world: start a task, run the agent, run the gate, and
// ship the branch. Every one takes its side effects from `ctx`, so a test can run
// the whole pipeline against fakes.

import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';

import { agentSpeech, buildClineArgs, buildPrompt, runCline } from './cline.mjs';
import { evidenceDirFor, postEvidence } from './evidence.mjs';
import { writeRunLog } from './runlog.mjs';
import { scanForSecrets } from './secrets.mjs';
import { capCheck, recordRun, todayUsage } from './usage.mjs';
import { branchNameFor, queueNote, syncNote } from './git.mjs';
import { gateFor, gateSummary, workRepos, workspaceCwd } from './repo.mjs';
import { syncWorkRepos } from './workspace.mjs';
import { applyOrder, readOrder } from './order.mjs';
import { addToSection, approveBacklog, approvedAt, beginTask, finishTask, moveTasks, nextApproved, queueCounts, queueListing, queueSnapshot, readQueue, removeFromSection, replaceTask, taskParts } from './queue.mjs';
import { canStartAnother, readRules as readWorkflowRules } from './rules.mjs';
import { stampOf } from './sort.mjs';
import { readQueueFile, writeQueueFile } from './handlers.mjs';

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
  }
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
  const prompt = buildPrompt({
    task: parts.summarized ? `${parts.short}\n\n${parts.full}` : entry.text,
    rules: ruleText,
    queueFile: values.QUEUE_FILE || 'README.md',
    branch,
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
    const groups = ctx.git.changesByRepo?.() ?? null;
    const changed = groups ? groups.flatMap((group) => group.lines) : ctx.git.changedFiles();
    const scanFiles = groups
      ? groups.flatMap((group) => group.lines.map((line) => ({ path: join(group.cwd, changedPath(line)) })))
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

  // Screenshots the agent left in EVIDENCE_DIR go back to the chat.
  const evidence = evidenceDirFor(values);
  if (evidence && ctx.telegram?.sendPhoto) {
    const posted = await postEvidence({
      dir: evidence,
      sinceMs: startedAt,
      telegram: ctx.telegram,
      caption: entry.text.split('\n')[0].slice(0, 60),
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

const TALK_SYSTEM = [
  'You are Gatelane, in a Telegram conversation. You decide whether the user is talking or asking for work.',
  'Reply with one JSON object and nothing else: {"reply":"plain text for the phone","actions":[]}.',
  'The reply is the conversation. Name the task they mean, what is in progress, what is waiting, and what is related or piling up, when that bears on what they said.',
  'actions is empty when a reply is enough. Any change to the list is an action. No section is off limits: you can add, remove, clear, edit, reorder, or move any item between approved, in progress, done, and backlog.',
  '{"op":"start","number":3} or {"op":"start","number":"next"} runs that approved task.',
  '{"op":"move","from":"done","to":"approved","numbers":[1],"at":1} moves those items. Omit "at" and they go to the bottom. from and to are any sections.',
  '{"op":"reorder","section":"approved","numbers":[2,1]} puts the listed items in that order. Items you leave out stay after them.',
  '{"op":"edit","section":"backlog","number":1,"task":"the new text"} replaces that item.',
  '{"op":"done","section":"backlog","numbers":[1]} moves those items to done from the section you name. It does not merge.',
  '{"op":"approve","numbers":[1]} moves those backlog numbers to the bottom of approved.',
  '{"op":"add","section":"approved","tasks":["one task"]} adds at the bottom. Set "at" to place them somewhere else.',
  '{"op":"clear","section":"backlog"} removes every item in that section. {"op":"remove","section":"done","numbers":[1,2]} removes those numbers.',
  '{"op":"code","task":"what to change or look up"} is for the repository: rules, code, a commit, or a lookup. A list change is one of the actions above.',
  'Numbers are positions in the file listing, top to bottom. Always name the section. Describe what you are about to do. Do not say the list already changed.',
].join(' ');

const SECTION_ALIASES = new Map([
  ['approved', 'approved'],
  ['approve', 'approved'],
  ['backlog', 'backlog'],
  ['in progress', 'inProgress'],
  ['inprogress', 'inProgress'],
  ['done', 'done'],
  ['complete', 'done'],
  ['completed', 'done'],
]);

const SECTION_LABEL = {
  approved: 'approved',
  backlog: 'backlog',
  inProgress: 'in progress',
  done: 'done',
};

const LIST_OPS = new Set(['add', 'done', 'complete', 'approve', 'clear', 'remove', 'move', 'reorder', 'edit']);

export function parseDecision(text) {
  const original = String(text ?? '').trim();
  const raw = original.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start === -1 || end <= start) return { reply: original, actions: [] };
  try {
    const parsed = JSON.parse(raw.slice(start, end + 1));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { reply: original, actions: [] };
    const reply = String(parsed.reply ?? '').trim();
    const actions = Array.isArray(parsed.actions) ? parsed.actions.slice(0, 40) : [];
    return { reply: reply || original, actions };
  } catch {
    return { reply: original, actions: [] };
  }
}

function sectionOf(value) {
  return SECTION_ALIASES.get(String(value ?? '').toLowerCase().replace(/[_-]+/g, ' ').trim()) || '';
}

function positionOf(action) {
  const raw = Number(action?.at ?? action?.index ?? 0);
  return Number.isInteger(raw) && raw > 0 ? raw : 0;
}

function numbersOf(action) {
  const raw = action?.numbers ?? action?.number ?? [];
  const list = Array.isArray(raw) ? raw : [raw];
  return [...new Set(list.map((item) => Number(item)).filter((item) => Number.isInteger(item) && item > 0))];
}

function tasksOf(action) {
  const raw = action?.tasks ?? action?.task ?? [];
  const list = Array.isArray(raw) ? raw : [raw];
  return list.map((item) => String(item ?? '').trim()).filter(Boolean);
}

function startTarget(action) {
  const raw = String(action?.number ?? action?.target ?? 'next').trim().toLowerCase();
  if (!raw || raw === 'next' || raw === 'it') return 'next';
  const number = Number(raw.replace(/^#/, ''));
  return Number.isInteger(number) && number > 0 ? number : 'next';
}

function replyClosesRunning(reply) {
  const text = String(reply ?? '');
  return /mark(?:ing)? the in[-\s]?progress/i.test(text)
    || /in[-\s]?progress task(?: \d+)? (?:as |is )?done/i.test(text);
}

function replyClosesApproved(reply) {
  return /mark(?:ing)? (?:the )?approved/i.test(String(reply ?? ''));
}

function runningNumber(reply) {
  const match = /in[-\s]?progress task (\d+)/i.exec(reply) || /mark(?:ing)? (\d+) in[-\s]?progress/i.exec(reply);
  const number = Number(match?.[1]);
  return Number.isInteger(number) && number > 0 ? number : 1;
}

// The model sometimes narrates the in-progress task and emits a done action
// aimed at the approved list, because that used to be the only done action.
function alignDone(decision) {
  const actions = (decision.actions ?? []).map((action) => ({ ...action }));
  if (!replyClosesRunning(decision.reply) || replyClosesApproved(decision.reply)) return actions;
  let seen = false;
  const aligned = actions.map((action) => {
    const op = String(action?.op ?? '').toLowerCase();
    if (op !== 'done' && op !== 'complete') return action;
    seen = true;
    if (sectionOf(action.section)) return action;
    return { ...action, section: 'inProgress' };
  });
  if (!seen) aligned.push({ op: 'done', section: 'inProgress', numbers: [runningNumber(decision.reply)] });
  return aligned;
}

async function applyImmediate(ctx, actions) {
  const notes = [];
  const immediate = (actions ?? []).filter((action) => LIST_OPS.has(String(action?.op ?? '').toLowerCase()));
  if (!immediate.length) return { notes, changed: false };
  if (String(ctx.values?.TASK_SOURCE || 'file').trim().toLowerCase() !== 'file') {
    return { notes: ['The queue lives in the tracker, so this chat did not edit it.'], changed: false };
  }
  const queue = await readQueueFile(ctx.values, ctx);
  if (!queue.ok) return { notes: [queue.error], changed: false };
  let text = queue.text;
  const stamp = stampOf(new Date());
  let stopRunning = false;
  for (const action of immediate) {
    const op = String(action.op).toLowerCase();
    if (op === 'add') {
      const section = sectionOf(action.section);
      const tasks = tasksOf(action);
      if (!section) {
        notes.push('Skipped an add with no section.');
        continue;
      }
      const added = addToSection(text, section, tasks, positionOf(action));
      if (!added.ok) {
        notes.push(added.error);
        continue;
      }
      text = added.text;
      const place = positionOf(action);
      notes.push(place
        ? `Added ${tasks.length} to ${SECTION_LABEL[section]} at ${place}.`
        : `Added ${tasks.length} to the bottom of ${SECTION_LABEL[section]}.`);
    } else if (op === 'done' || op === 'complete') {
      const section = sectionOf(action.section) || 'approved';
      if (section === 'done') {
        notes.push('That task is already in done.');
        continue;
      }
      const numbers = numbersOf(action);
      const list = !numbers.length && section === 'inProgress' ? [1] : numbers;
      if (!list.length) {
        notes.push(`Name the ${SECTION_LABEL[section]} numbers to mark done.`);
        continue;
      }
      const marked = moveTasks(text, section, 'done', list, { note: `Done ${stamp}: marked done from chat.` });
      if (!marked.ok) {
        notes.push(marked.error);
        continue;
      }
      text = marked.text;
      if (section === 'inProgress') stopRunning = true;
      const label = section === 'inProgress' ? 'in-progress' : SECTION_LABEL[section];
      for (const number of list) notes.push(`Marked ${label} task ${number} done.`);
    } else if (op === 'move' || op === 'reorder') {
      const from = sectionOf(action.from ?? action.section);
      const to = op === 'reorder' ? from : sectionOf(action.to ?? action.section);
      if (!from || !to) {
        notes.push('Skipped a move with no section.');
        continue;
      }
      const moved = moveTasks(text, from, to, numbersOf(action), { at: positionOf(action) });
      if (!moved.ok) {
        notes.push(moved.error);
        continue;
      }
      text = moved.text;
      if (from === 'inProgress' && to !== 'inProgress') stopRunning = true;
      notes.push(from === to
        ? `Reordered ${SECTION_LABEL[from]}.`
        : `Moved ${moved.moved} from ${SECTION_LABEL[from]} to ${SECTION_LABEL[to]}.`);
    } else if (op === 'edit') {
      const section = sectionOf(action.section);
      const number = numbersOf(action)[0];
      const task = tasksOf(action)[0] || String(action.text ?? '').trim();
      if (!section || !number || !task) {
        notes.push('Skipped an edit with no section, number, or text.');
        continue;
      }
      const edited = replaceTask(text, section, number, task);
      if (!edited.ok) {
        notes.push(edited.error);
        continue;
      }
      text = edited.text;
      notes.push(`Rewrote ${SECTION_LABEL[section]} task ${number}.`);
    } else if (op === 'approve') {
      const numbers = numbersOf(action);
      const moved = approveBacklog(text, numbers);
      if (!moved.ok) {
        notes.push(moved.error);
        continue;
      }
      text = moved.text;
      notes.push(`Approved backlog ${numbers.join(', ')} onto the bottom of approved.`);
    } else if (op === 'clear' || op === 'remove') {
      const section = sectionOf(action.section);
      if (!section) {
        notes.push('Skipped a removal with no section.');
        continue;
      }
      const numbers = op === 'clear' ? [] : numbersOf(action);
      const removed = removeFromSection(text, section, numbers);
      if (!removed.ok) {
        notes.push(removed.error);
        continue;
      }
      text = removed.text;
      notes.push(numbers.length
        ? `Removed ${removed.removed} from ${SECTION_LABEL[section]}.`
        : `Cleared ${SECTION_LABEL[section]}.`);
    }
  }
  if (text === queue.text) return { notes, changed: false };
  const saved = await writeQueueFile(ctx.values, text, { commitMessage: 'queue: chat' });
  const pushed = queueNote(saved.published);
  if (pushed) notes.push(pushed.trim());
  if (stopRunning && ctx.state?.running) {
    const kill = ctx.state.childKill;
    ctx.state.running = '';
    ctx.state.agentBusy = false;
    ctx.state.childKill = null;
    try {
      kill?.();
    } catch {
      // The task process is already gone.
    }
  }
  return { notes, changed: true };
}

async function askTalk({ ctx, text, picture, prior }) {
  const history = (prior ?? [])
    .slice(-4)
    .map((turn) => `${turn?.role === 'assistant' ? 'You' : 'User'}: ${String(turn?.text ?? '').trim().slice(0, 600)}`)
    .filter((line) => line.length > 4)
    .join('\n');
  const running = ctx.state?.running ? `Running now: ${ctx.state.running}` : 'Nothing is running.';
  const content = [
    `Queue file: ${ctx.values.QUEUE_FILE || 'README.md'}`,
    running,
    `Queue right now:\n${picture}`,
    history ? `Recent conversation:\n${history}` : '',
    'File order, top to bottom. Action numbers use this list. Done on the phone is newest-first and is not these numbers.',
    await fileListing(ctx),
    `The user says: ${text}`,
  ].filter(Boolean).join('\n\n');
  const messages = [
    { role: 'system', content: TALK_SYSTEM },
    { role: 'user', content },
  ];
  try {
    let answer = await ctx.llm.chat({
      maxTokens: 900,
      temperature: 0.2,
      timeoutMs: 25_000,
      messages,
    });
    let said = answer?.ok ? String(answer.text ?? '').trim() : '';
    if (!said) {
      answer = await ctx.llm.chat({
        maxTokens: 900,
        temperature: 0,
        timeoutMs: 25_000,
        messages,
      });
      said = answer?.ok ? String(answer.text ?? '').trim() : '';
    }
    if (!said) return { ok: false, error: answer?.error || 'empty reply' };
    return { ok: true, text: said };
  } catch (error) {
    return { ok: false, error: error?.message || 'the model call failed' };
  }
}

function rememberChat(state, role, text) {
  const said = String(text ?? '').trim();
  if (!state || !said) return;
  const turns = Array.isArray(state.chat) ? state.chat : [];
  turns.push({ role, text: said.slice(0, 1500) });
  state.chat = turns.slice(-8);
}

async function queuePicture(ctx) {
  const queue = await readQueueFile(ctx.values, ctx);
  if (!queue.ok) return queue.error;
  const cap = readWorkflowRules(ctx.values).maxConcurrentTasks;
  return queueSnapshot(queue.text, { cap });
}

async function fileListing(ctx) {
  const queue = await readQueueFile(ctx.values, ctx);
  if (!queue.ok) return queue.error;
  return queueListing(queue.text);
}

async function runAgentChat({ ctx, text, picture, prior }) {
  if (ctx.state?.agentBusy) return BUSY;
  if (ctx.state) ctx.state.agentBusy = true;
  try {
    const { values } = ctx;
    const minutes = chatTimeoutMinutes(values);
    const prompt = buildPrompt({
      mode: 'chat',
      task: text,
      queueFile: values.QUEUE_FILE || 'README.md',
      queueText: picture,
      history: prior,
      repos: workRepos(values),
    });
    const run = await (ctx.runCline ?? runCline)({
      args: (ctx.buildArgs ?? buildClineArgs)(clineOptions(values, prompt, { timeoutMinutes: minutes })),
      cwd: workspaceCwd(values),
      command: values.CLINE_COMMAND || 'cline',
      timeoutMs: minutes * 60_000,
      onChild: (child) => {
        if (ctx.state) ctx.state.childKill = () => child.kill('SIGTERM');
      },
    });
    const speech = agentSpeech(run.output);
    return speech || (run.ok
      ? 'The model finished without a reply of its own.'
      : `Stopped before answering (${run.error || 'no exit code'}).`);
  } finally {
    if (ctx.state) {
      ctx.state.agentBusy = false;
      ctx.state.childKill = null;
    }
  }
}

// A sentence is a conversation. The model answers from the queue and, when the
// message is work, names the action. The bridge performs it. Repo work still
// goes to the coding agent, after the reply, and only because the model asked.
export async function runOneOff({ ctx, text }) {
  const picture = await queuePicture(ctx);
  const prior = Array.isArray(ctx.state?.chat) ? ctx.state.chat.slice(-6) : [];
  if (!ctx.llm?.chat) {
    if (ctx.state?.agentBusy) return { reply: BUSY };
    return {
      reply: '',
      follow: async () => {
        const body = await runAgentChat({ ctx, text, picture, prior });
        rememberChat(ctx.state, 'user', text);
        rememberChat(ctx.state, 'assistant', body);
        return body;
      },
    };
  }
  const asked = await askTalk({ ctx, text, picture, prior });
  if (!asked.ok) {
    if (ctx.state?.agentBusy) return { reply: `The model did not answer (${asked.error}). ${BUSY}` };
    return {
      reply: `The model did not answer (${asked.error}). The coding agent will take it.`,
      follow: () => runAgentChat({ ctx, text, picture, prior }),
    };
  }
  const decision = parseDecision(asked.text);
  decision.actions = alignDone(decision);
  const applied = await applyImmediate(ctx, decision.actions);
  const fresh = applied.changed ? await queuePicture(ctx) : picture;
  const notes = [...applied.notes];
  let follow = null;
  const start = (decision.actions ?? []).find((action) => String(action?.op ?? '').toLowerCase() === 'start');
  const code = (decision.actions ?? []).find((action) => String(action?.op ?? '').toLowerCase() === 'code');
  const queueEdit = (decision.actions ?? []).some((action) => LIST_OPS.has(String(action?.op ?? '').toLowerCase()));
  if (start) {
    if (ctx.state?.agentBusy) notes.push(BUSY);
    else follow = () => runStart({ ctx, target: startTarget(start) });
  } else if (code && !queueEdit) {
    const task = String(code.task ?? code.text ?? text).trim() || text;
    if (ctx.state?.agentBusy) notes.push(BUSY);
    else follow = () => runAgentChat({ ctx, text: task, picture: fresh, prior });
  }
  const said = [decision.reply, ...notes].filter(Boolean).join('\n');
  rememberChat(ctx.state, 'user', text);
  rememberChat(ctx.state, 'assistant', said);
  return { reply: said, follow };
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

function isBridgeOwned(path, queueRel) {
  const clean = String(path).replace(/^\.\//, '');
  if (queueRel && clean === queueRel) return true;
  return clean.startsWith('.gatelane/') || clean === '.gatelane';
}
