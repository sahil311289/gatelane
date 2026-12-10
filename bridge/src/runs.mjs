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
import { approvedAt, beginTask, finishTask, nextApproved, queueCounts, queueSnapshot, readQueue, taskParts } from './queue.mjs';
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

  // Refuse before anything is written: the queue note and the branch both dirty
  // the tree, and the agent's commit would sweep in whatever else was lying there.
  if (ctx.git && !allowDirtyTree(values)) {
    const dirty = dirtyPaths(ctx, values);
    if (dirty.length) {
      return `Not starting: the work repo has uncommitted changes (${dirty.slice(0, 5).join(', ')}). Commit or stash first, or set ALLOW_DIRTY_TREE=true.`;
    }
  }

  let synced = { repos: [] };
  try {
    synced = await Promise.resolve((ctx.syncRepos ?? syncWorkRepos)(values));
  } catch (error) {
    return `Not starting: could not fetch the repos: ${error?.message ?? error}`;
  }
  const blocked = (synced.repos ?? []).filter((repo) => !repo.skipped && (!repo.ok || repo.held));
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

export async function runOneOff({ ctx, text }) {
  if (ctx.state?.agentBusy) return BUSY;
  if (ctx.state) ctx.state.agentBusy = true;
  try {
    const { values } = ctx;
    const picture = await queuePicture(ctx);
    const prior = Array.isArray(ctx.state?.chat) ? ctx.state.chat.slice(-6) : [];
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
    const body = speech || (run.ok
      ? 'The model finished without a reply of its own.'
      : `Stopped before answering (${run.error || 'no exit code'}).`);
    rememberChat(ctx.state, 'user', text);
    rememberChat(ctx.state, 'assistant', speech || body);
    return `${body}\n\n${picture}`;
  } finally {
    if (ctx.state) {
      ctx.state.agentBusy = false;
      ctx.state.childKill = null;
    }
  }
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
  return raw === 'true' || raw === '1' || raw === 'yes';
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
