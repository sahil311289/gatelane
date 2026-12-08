// The parts that touch the world: start a task, run the agent, run the gate, and
// ship the branch. Every one takes its side effects from `ctx`, so a test can run
// the whole pipeline against fakes.

import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { buildClineArgs, buildPrompt, runCline, tailOutput } from './cline.mjs';
import { evidenceDirFor, postEvidence } from './evidence.mjs';
import { writeRunLog } from './runlog.mjs';
import { scanForSecrets } from './secrets.mjs';
import { capCheck, recordRun, todayUsage } from './usage.mjs';
import { branchNameFor } from './git.mjs';
import { applyOrder, readOrder } from './order.mjs';
import { approvedAt, beginTask, finishTask, nextApproved } from './queue.mjs';
import { canStartAnother, readRules as readWorkflowRules } from './rules.mjs';
import { stampOf } from './sort.mjs';
import { readQueueFile, writeQueueFile } from './handlers.mjs';

export async function readRules(values, ctx) {
  if (ctx.readRules) return ctx.readRules(values);
  try {
    return await readFile(join(values.AGENT_REPO, '.clinerules'), 'utf8');
  } catch {
    return '';
  }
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

function clineOptions(values, prompt) {
  return {
    prompt,
    cwd: values.AGENT_REPO,
    model: values.CLINE_MODEL || values.OPENROUTER_CODING_MODEL || '',
    provider: values.CLINE_PROVIDER || '',
    apiKey: values.OPENROUTER_API_KEY || '',
    timeoutSeconds: Number(values.TASK_TIMEOUT_MINUTES || 45) * 60,
    json: values.CLINE_JSON !== 'false',
    extraArgs: (values.CLINE_EXTRA_ARGS || '').split(' ').filter(Boolean),
  };
}

export async function runStart({ ctx, target, note = '', rework = false, automatic = false }) {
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

  const branch = branchNameFor(values.BRANCH_PREFIX, entry.text);
  if (!source) {
    const moved = beginTask(queue.text, entry, `Started ${stampOf(new Date())} on \`${branch}\`.`);
    if (!moved.ok) return moved.error;
    await writeQueueFile(values, moved.text, ctx);
  } else {
    const claimed = await source.claim(entry.remote);
    if (!claimed.ok) return `Could not move the task to in progress: ${claimed.error}`;
  }
  if (state) {
    state.openTasks = (state.openTasks ?? 0) + 1;
    state.running = entry.text.split('\n')[0].slice(0, 80);
    state.lastRunAt = Date.now();
    state.lastRunAutomatic = automatic;
    state.lastBranch = branch;
  }

  const ruleText = await readRules(values, ctx);
  const prompt = buildPrompt({
    task: entry.text,
    rules: ruleText,
    queueFile: values.QUEUE_FILE || 'README.md',
    branch,
    gateCommand: values.GATE_COMMAND,
    extra: note || (rework ? 'The user asked for a rework of this task.' : ''),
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
    cwd: values.AGENT_REPO,
    command: values.CLINE_COMMAND || 'cline',
    timeoutMs: Number(values.TASK_TIMEOUT_MINUTES || 45) * 60_000,
    onChild: (child) => {
      if (state) state.childKill = () => child.kill('SIGTERM');
    },
  });
  if (state) state.childKill = null;

  const gate = await (ctx.runGate ?? runGateCommand)(values.GATE_COMMAND, values.AGENT_REPO);
  if (state) {
    state.openTasks = Math.max(0, (state.openTasks ?? 1) - 1);
    state.lastGate = gate.ok ? 'passed' : 'failed';
    state.running = state.openTasks > 0 ? 'another task' : '';
  }

  const gatePassed = gate.ok || !rules.requireGate;
  let commitNote = '';
  if (run.ok && gatePassed && ctx.git) {
    const changed = ctx.git.changedFiles();
    let secretProblem = '';
    if (changed.length && values.BLOCK_SECRET_COMMITS !== 'false') {
      const scan = await scanForSecrets(changed.map((line) => ({ path: changedPath(line) })));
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
          commitNote = `pushed \`${branch}\``;
        }
      } else {
        commitNote = `commit failed: ${committed.error}`;
      }
    } else {
      commitNote = 'no file changes';
    }
  }

  const lines = [
    `${run.ok ? 'Finished' : 'Stopped'}: ${entry.text.split('\n')[0].slice(0, 90)}`,
    `branch: \`${branch}\``,
    `agent: exit ${run.exitCode ?? 'n/a'}${run.timedOut ? ' (timed out)' : ''}`,
    `gate: ${gate.ok ? 'passed' : 'failed'} — ${values.GATE_COMMAND || '(none)'}`,
  ];
  if (commitNote) lines.push(commitNote);
  lines.push('', 'Reply "ship it" to merge, or "rework <note>" to try again.');

  const tail = tailOutput(run.output, 20);
  let reply = lines.join('\n');
  if (tail) reply += `\n\`\`\`\n${tail}\n\`\`\``;

  const minutes = (Date.now() - (startedAtRef.value || Date.now())) / 60_000;
  await recordRun(values, { minutes }, ctx);

  const logged = await writeRunLog(values, {
    task: entry.text,
    agent: run.output,
    gate: `${gate.ok ? 'passed' : 'failed'} - ${gate.output || ''}`,
    git: commitNote,
    reply: lines.join('\n'),
  });
  if (logged.ok) reply += `\nlog: \`${logged.path}\``;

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
  return reply;
}

export async function runOneOff({ ctx, text }) {
  const { values } = ctx;
  const prompt = buildPrompt({
    task: text,
    rules: await readRules(values, ctx),
    gateCommand: values.GATE_COMMAND,
    extra: 'This is a one-off instruction. Do not change the task queue, and do not commit unless asked.',
  });
  const run = await (ctx.runCline ?? runCline)({
    args: (ctx.buildArgs ?? buildClineArgs)(clineOptions(values, prompt)),
    cwd: values.AGENT_REPO,
    command: values.CLINE_COMMAND || 'cline',
    timeoutMs: Number(values.TASK_TIMEOUT_MINUTES || 45) * 60_000,
  });
  const tail = tailOutput(run.output, 20);
  const head = run.ok ? 'Done.' : `Stopped (${run.error || 'see the log'}).`;
  return tail ? `${head}\n\`\`\`\n${tail}\n\`\`\`` : head;
}

export async function runShip({ ctx }) {
  const { values, git, state } = ctx;
  if (!state?.lastBranch) return 'Nothing finished to ship: start a task first.';
  if (state.lastGate !== 'passed') {
    return `Not shipping: the last run's gate was ${state.lastGate || 'never run'}. Fix it, or rework the task.`;
  }
  const queue = await readQueueFile(values, ctx);
  if (!queue.ok) return queue.error;
  const block = /^###\s+In Progress\s*$([\s\S]*?)(?=^###\s)/m.exec(queue.text)?.[1] ?? '';
  const entryLine = block.split('\n').find((l) => /^\d+\.\s+/.test(l));
  if (!entryLine) return 'Nothing is in progress to ship.';
  const entry = { text: entryLine.replace(/^\d+\.\s+/, '') };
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
  await writeQueueFile(values, finished.text, ctx);
  if (state) {
    state.running = '';
    state.lastBranch = '';
  }
  return `Shipped. \`${branch}\` is merged and the task is in Done.`;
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
  const lines = ctx.git?.changedFiles?.() ?? [];
  const queueRel = (values.QUEUE_REPO || '').trim() ? '' : String(values.QUEUE_FILE || 'README.md');
  return lines
    .map((line) => changedPath(line))
    .filter((path) => path && !isBridgeOwned(path, queueRel));
}

function isBridgeOwned(path, queueRel) {
  const clean = String(path).replace(/^\.\//, '');
  if (queueRel && clean === queueRel) return true;
  return clean.startsWith('.gatelane/') || clean === '.gatelane';
}
