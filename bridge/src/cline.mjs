// Runs the Cline CLI as a child process: the real one, with a timeout that
// actually kills it, and a prompt that fits the job. A picked task gets the
// rulebook, the branch and the gate. A conversation is only the user's words.

import { spawn } from 'node:child_process';

// The instruction every bridge gives its chat session. The user's words are the task.
export const CODE_RULE = 'Do exactly what the user says.';

// Every bridge owns its scheduled work only if it is installed somewhere that
// starts again at boot, not in a timer that dies with the session.
export const CRON_RULE = 'Any cron created in any of the bridges should survive system restarts: install it as a persistent scheduler (launchd, systemd, or the Hermes gateway cron service), never a timer that only lives inside the current session. Any cron created in a bridge reports back to that same bridge: deliver its output to the bridge that created it, never to another bridge.';

export function buildPrompt({ task, rules = '', queueFile = 'README.md', branch = '', gateCommand = '', extra = '', repos = [], picked = false, queueText = '', history = [], mode = 'task', evidenceDir = '', workingState = '', toolNote = '', codeGraph = '' }) {
  if (mode === 'chat') return String(task ?? '').trim();
  const many = Array.isArray(repos) && repos.length > 1;
  const parts = [many
    ? 'You are working across the repositories listed below. Stay inside those folders.'
    : 'You are working in this repository. Follow the project rules exactly.'];
  parts.push('Keep the final summary short: what changed and how it was checked. Do not paste whole files or full logs.');
  parts.push(CRON_RULE);
  if (many) {
    parts.push('', '# Repositories', ...repos.map((repo) => `- \`${repo}\``));
  }
  if (rules.trim()) parts.push('', '# Rules', rules.trim());
  if (queueFile) {
    parts.push(
      '',
      '# The task queue',
      `The queue file is \`${queueFile}\`. It has four sections: Approved for Execution, In Progress, Done, Backlog. Do not reorder it by hand; the bridge does that.`,
    );
  }
  if (branch) parts.push('', `Work on the branch \`${branch}\`. Never commit to the base branch.`);
  if (evidenceDir) {
    parts.push(
      '',
      '# Screenshots and media',
      `Save every screenshot, image, recording or other media file you make into \`${evidenceDir}\`. That folder is named after this branch, it is gitignored, and everything in it is posted to the chat when the run ends. Never leave media in /tmp, a home folder, or the system temp directory: nothing outside that folder reaches the chat.`,
    );
  }
  if (gateCommand) {
    if (String(gateCommand).includes('\n')) {
      parts.push('', 'Before you finish, run the gate in each repository you change and make it pass. A red gate means the task is not done.', gateCommand);
    } else {
      parts.push('', `Before you finish, run \`${gateCommand}\` and make it pass. A red gate means the task is not done.`);
    }
  }
  if (queueText && String(queueText).trim()) parts.push('', '# Queue right now', String(queueText).trim());
  if (String(workingState ?? '').trim()) {
    parts.push('', '# Working state', 'What recent runs left behind, kept outside the conversation. Use it instead of asking again:', String(workingState).trim());
  }
  if (String(toolNote ?? '').trim()) parts.push('', String(toolNote).trim());
  if (String(codeGraph ?? '').trim()) parts.push('', '# Code graph', String(codeGraph).trim());
  if (Array.isArray(history) && history.length) {
    parts.push('', '# Recent conversation');
    for (const turn of history) {
      const who = turn?.role === 'assistant' ? 'You' : 'User';
      const said = String(turn?.text ?? '').trim();
      if (said) parts.push(`${who}: ${said}`);
    }
  }
  if (extra.trim()) parts.push('', '# Note from the user', extra.trim());
  if (picked) {
    parts.push(
      '',
      '# Estimate, then split',
      'Estimate this task before you edit. If it fits in one run, do it whole.',
      'If it does not, split only this task into chunks named A., B., C. Write that list into this task\'s brief. Work them in order, one at a time. Keep going through every chunk until the whole task is done; do not stop while work remains and do not call the task done while a chunk remains. If the brief already names the chunks, continue at the first one that is not done.',
    );
  }
  parts.push('', '# The task', task.trim());
  return parts.join('\n');
}

export function buildClineArgs({
  prompt,
  cwd,
  model = '',
  provider = '',
  apiKey = '',
  system = '',
  thinking = '',
  compaction = '',
  timeoutSeconds = 0,
  json = true,
  autoApprove = true,
  act = false,
  extraArgs = [],
}) {
  const args = [];
  if (cwd) args.push('--cwd', cwd);
  if (provider) args.push('--provider', provider);
  if (model) args.push('--model', model);
  if (apiKey) args.push('--key', apiKey);
  if (system) args.push('--system', system);
  if (thinking) args.push('--thinking', thinking);
  if (compaction) args.push('--compaction', compaction);
  args.push('--auto-approve', autoApprove ? 'true' : 'false');
  if (act) args.push('--act');
  if (json) args.push('--json');
  if (timeoutSeconds > 0) args.push('--timeout', String(timeoutSeconds));
  args.push(...extraArgs);
  args.push(prompt);
  return args;
}

// Resolves once the child exits, and rejects the wait (not the process) on
// timeout after killing the whole group, so a hung agent cannot wedge the bot.
export function runCline({
  args,
  command = process.env.CLINE_COMMAND || 'cline',
  cwd,
  timeoutMs = 0,
  maxOutputBytes = 2_000_000,
  spawnImpl = spawn,
  onOutput,
  onChild,
  env = process.env,
  mergeStderr = true,
  label = '',
} = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnImpl(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      resolve({ ok: false, error: error?.message ?? String(error), output: '', exitCode: null });
      return;
    }
    let output = '';
    let errorOutput = '';
    let timedOut = false;
    const append = (chunk) => {
      if (output.length >= maxOutputBytes) return;
      const text = chunk.toString();
      output += text;
      onOutput?.(text);
    };
    const appendError = (chunk) => {
      if (errorOutput.length >= maxOutputBytes) return;
      errorOutput += chunk.toString();
    };
    onChild?.(child);
    child.stdout?.on('data', append);
    child.stderr?.on('data', mergeStderr ? append : appendError);

    // No default time limit: an agent keeps working until it finishes, asks,
    // or is stopped. A positive timeoutMs is an explicit cap.
    let timer = null;
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill('SIGTERM');
          setTimeout(() => child.kill('SIGKILL'), 5_000);
        } catch {
          // already gone
        }
      }, Math.max(1_000, timeoutMs));
    }

    child.on?.('error', (error) => {
      if (timer) clearTimeout(timer);
      resolve({ ok: false, error: error?.message ?? String(error), output, exitCode: null, timedOut });
    });
    child.on?.('close', (code, signal) => {
      if (timer) clearTimeout(timer);
      const ok = code === 0 && !timedOut;
      const shown = !mergeStderr && !ok && errorOutput ? `${output}${errorOutput}` : output;
      const name = String(label || command.split('/').pop() || 'cline').trim() || 'cline';
      resolve({
        ok,
        output: shown,
        exitCode: code,
        signal,
        timedOut,
        error: timedOut
          ? `stopped after ${Math.round(timeoutMs / 60000)} min`
          : code === 0
            ? ''
            : signal
              ? `the agent was stopped (${signal})`
              : `${name} exited ${code ?? 'without a code'}`,
      });
    });
  });
}

// The last few hundred lines are what a person can read in chat; the full log
// goes to the run directory.
export function tailOutput(output, lines = 40) {
  const all = String(output ?? '').trimEnd().split('\n');
  if (all.length <= lines) return all.join('\n');
  return [`… ${all.length - lines} earlier lines …`, ...all.slice(-lines)].join('\n');
}

// The words the user should read, all of them. Nothing is cut here: the chat
// splits a long answer into as many messages as it needs. Cline's `--json` stream
// mixes tool traces with the message; partial lines are the same message growing,
// so only the last copy of each one is kept. Plain text, when that is all there
// is, is kept as-is.
function pushSpeech(said, text) {
  const clean = String(text ?? '').trim();
  if (!clean || said.at(-1) === clean) return;
  said.push(clean);
}

// Cline 3 prints `{type:"agent_event", event:{...}}`. The final answer is the
// text event, or the summary passed to submit_and_exit when that is all there is.
function takeAgentEvent(event, said, pending) {
  const inner = event?.event;
  if (!inner || typeof inner !== 'object') return pending;
  const kind = String(inner.type ?? '');
  const contentType = String(inner.contentType ?? '');
  if (contentType === 'text' && (kind === 'content_start' || kind === 'content_end')) {
    const text = String(inner.text ?? '').trim();
    if (!text) return pending;
    if (kind === 'content_start') return { ...pending, text, saw: true };
    pushSpeech(said, text);
    return { ...pending, text: '', saw: true };
  }
  const tool = String(inner.toolName ?? inner.name ?? '');
  if (tool === 'submit_and_exit') {
    const summary = String(inner.input?.summary ?? '').trim();
    if (summary) pending.summary = summary;
  }
  return pending;
}

export function agentSpeech(output) {
  const events = readJsonLines(output);
  const said = [];
  let pending = { text: '', saw: false, summary: '' };
  let sawSpeech = false;
  for (const event of events) {
    if (event?.type === 'agent_event') {
      pending = takeAgentEvent(event, said, pending);
      if (pending.saw) sawSpeech = true;
      continue;
    }
    const say = String(event?.say ?? '').toLowerCase();
    const kind = say || (event?.type === 'say' ? 'text' : '');
    if (kind !== 'text' && kind !== 'completion_result') continue;
    const text = String(event?.text ?? event?.content ?? '').trim();
    if (!text) continue;
    sawSpeech = true;
    if (event.partial) {
      pending = { ...pending, text, saw: true };
      continue;
    }
    pending = { ...pending, text: '' };
    pushSpeech(said, text);
  }
  if (pending.text) pushSpeech(said, pending.text);
  let speech = '';
  if (sawSpeech) speech = said.join('\n\n').trim();
  else if (pending.summary) speech = pending.summary;
  else {
    speech = String(output ?? '')
      .split('\n')
      .filter((line) => {
        const trimmed = line.trim();
        return trimmed && !trimmed.startsWith('{');
      })
      .join('\n')
      .trim();
  }
  if (pending.summary && !speech.includes(pending.summary.slice(0, 80))) {
    speech = [speech, pending.summary].filter(Boolean).join('\n\n');
  }
  return speech;
}

// Token/cost totals from a `cline --json` run. Cline 3 emits one `agent_event`
// with `type: "usage"` per model call carrying per-call input/output and running
// totals (`totalInputTokens`, `totalOutputTokens`, `totalCost`). We return the
// final totals, the peak per-call context (for context-cap awareness), and how
// many calls were seen.
export function extractCliUsage(output) {
  const events = readJsonLines(output);
  let saw = false;
  let totals = { inputTokens: 0, outputTokens: 0, cost: 0 };
  let reasoningTokens = 0;
  let peakInputTokens = 0;
  let calls = 0;
  for (const item of events) {
    const body = item?.event && typeof item.event === 'object' ? item.event : item;
    if (!body || typeof body !== 'object') continue;
    const isUsage =
      body.type === 'usage' ||
      item?.type === 'usage' ||
      ('totalInputTokens' in body && 'totalOutputTokens' in body);
    if (!isUsage) continue;
    const totalIn = Number(body.totalInputTokens ?? body.inputTokens ?? 0);
    const totalOut = Number(body.totalOutputTokens ?? body.outputTokens ?? 0);
    if (!Number.isFinite(totalIn) && !Number.isFinite(totalOut)) continue;
    saw = true;
    const perCallIn = Number(body.inputTokens ?? totalIn ?? 0);
    if (Number.isFinite(perCallIn)) peakInputTokens = Math.max(peakInputTokens, perCallIn);
    totals = {
      inputTokens: Number.isFinite(totalIn) ? totalIn : totals.inputTokens,
      outputTokens: Number.isFinite(totalOut) ? totalOut : totals.outputTokens,
      cost: Number(body.totalCost ?? body.cost ?? totals.cost) || totals.cost,
    };
    reasoningTokens += Number(body.reasoningTokenCount ?? 0) || 0;
    calls += 1;
  }
  if (!saw) {
    return { ok: false, inputTokens: 0, outputTokens: 0, reasoningTokens: 0, peakInputTokens: 0, cost: 0, calls: 0 };
  }
  return { ok: true, ...totals, reasoningTokens, peakInputTokens, calls };
}

// `--json` prints one JSON object per line; pull out the human-readable text.
export function readJsonLines(output) {
  const events = [];
  for (const line of String(output ?? '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      events.push(JSON.parse(trimmed));
    } catch {
      // a partially written line is not worth failing the run over
    }
  }
  return events;
}
