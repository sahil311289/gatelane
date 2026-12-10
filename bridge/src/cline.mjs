// Runs the Cline CLI as a child process: the real one, with a timeout that
// actually kills it, and a prompt that fits the job. A picked task gets the
// rulebook, the branch and the gate; a conversation gets a short answer prompt.

import { spawn } from 'node:child_process';

export const CHAT_RULES = [
  'You are talking with the user in Telegram, the way you did when this was a direct chat. You can change this repository, commit when they ask, and look things up. Reply in plain text they can read on a phone.',
  '',
  '# How to answer',
  '- Do the thing they asked. A question gets an answer. A request to change rules, code, or the queue gets that change.',
  '- Look it up online when the answer is not in the repository.',
  '- Edit the queue file when they ask to add, move, or finish a task. Put a new task at the bottom of its section.',
  '- Change rules and code in this repository when they ask. Commit only when they asked you to commit.',
  '- Do not run the project test suite unless they asked for tests. A question, a lookup, or a queue edit is not a build.',
  '- Name what is already done, what is still waiting, and what is piling up, when that bears on what they said.',
  '- Do not repeat the queue counts; the bridge appends them.',
  '- The message you finish with is the reply they will see, so say what you did and what is still open.',
].join('\n');

export function buildPrompt({ task, rules = '', queueFile = 'README.md', branch = '', gateCommand = '', extra = '', repos = [], picked = false, queueText = '', history = [], mode = 'task' }) {
  const chat = mode === 'chat';
  const many = Array.isArray(repos) && repos.length > 1;
  const parts = chat
    ? [CHAT_RULES]
    : [many
      ? 'You are working across the repositories listed below. Stay inside those folders.'
      : 'You are working in this repository. Follow the project rules exactly.'];
  if (many) {
    parts.push('', '# Repositories', ...repos.map((repo) => `- \`${repo}\``));
  }
  // A conversation does not carry the repo's task rulebook. That file is written
  // for a picked task (branch, gate, report); in front of a question it only adds
  // tokens and makes the agent behave as if every message were a build.
  if (!chat && rules.trim()) parts.push('', '# Rules', rules.trim());
  if (queueFile) {
    parts.push(
      '',
      '# The task queue',
      chat
        ? `The queue file is \`${queueFile}\`. Edit it when they ask to add, move, or finish a task. A new task goes at the bottom of its section. Sections are Approved for Execution, In Progress, Done, and Backlog.`
        : `The queue file is \`${queueFile}\`. It has four sections: Approved for Execution, In Progress, Done, Backlog. Do not reorder it by hand; the bridge does that.`,
    );
  }
  if (!chat && branch) parts.push('', `Work on the branch \`${branch}\`. Never commit to the base branch.`);
  if (!chat && gateCommand) {
    if (String(gateCommand).includes('\n')) {
      parts.push('', 'Before you finish, run the gate in each repository you change and make it pass. A red gate means the task is not done.', gateCommand);
    } else {
      parts.push('', `Before you finish, run \`${gateCommand}\` and make it pass. A red gate means the task is not done.`);
    }
  }
  if (queueText && String(queueText).trim()) parts.push('', '# Queue right now', String(queueText).trim());
  if (Array.isArray(history) && history.length) {
    parts.push('', '# Recent conversation');
    // A phone chat only needs the last few turns. Long assistant replies are
    // clipped so yesterday's report cannot crowd out today's question.
    const turns = chat ? history.slice(-4) : history;
    for (const turn of turns) {
      const who = turn?.role === 'assistant' ? 'You' : 'User';
      const said = String(turn?.text ?? '').trim();
      if (said) parts.push(`${who}: ${chat ? said.slice(0, 600) : said}`);
    }
  }
  if (extra.trim()) parts.push('', '# Note from the user', extra.trim());
  if (!chat && picked) {
    parts.push(
      '',
      '# Estimate, then split',
      'Estimate this task before you edit. If it fits in this run, do it whole.',
      'If it does not, split only this task into chunks named A., B., C. Write that list into this task\'s brief. Work them in order, one at a time. Finish the chunk that fits in this run, leave the rest named in the brief, and stop. Do not call the task done while a chunk remains. If the brief already names the chunks, continue at the first one that is not done.',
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
  timeoutSeconds = 0,
  json = true,
  autoApprove = true,
  extraArgs = [],
}) {
  const args = [];
  if (cwd) args.push('--cwd', cwd);
  if (provider) args.push('--provider', provider);
  if (model) args.push('--model', model);
  if (apiKey) args.push('--key', apiKey);
  if (system) args.push('--system', system);
  args.push('--auto-approve', autoApprove ? 'true' : 'false');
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
  timeoutMs = 45 * 60 * 1000,
  maxOutputBytes = 2_000_000,
  spawnImpl = spawn,
  onOutput,
  onChild,
  env = process.env,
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
    let timedOut = false;
    const append = (chunk) => {
      if (output.length >= maxOutputBytes) return;
      const text = chunk.toString();
      output += text;
      onOutput?.(text);
    };
    onChild?.(child);
    child.stdout?.on('data', append);
    child.stderr?.on('data', append);

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGTERM');
        setTimeout(() => child.kill('SIGKILL'), 5_000);
      } catch {
        // already gone
      }
    }, Math.max(1_000, timeoutMs));

    child.on?.('error', (error) => {
      clearTimeout(timer);
      resolve({ ok: false, error: error?.message ?? String(error), output, exitCode: null, timedOut });
    });
    child.on?.('close', (code, signal) => {
      clearTimeout(timer);
      resolve({
        ok: code === 0 && !timedOut,
        output,
        exitCode: code,
        signal,
        timedOut,
        error: timedOut
          ? `stopped after ${Math.round(timeoutMs / 60000)} min`
          : code === 0
            ? ''
            : signal
              ? `the agent was stopped (${signal})`
              : `cline exited ${code ?? 'without a code'}`,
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

// The words the user should read. Cline's `--json` stream mixes tool traces with
// the message; partial lines are the same message growing, so only the last copy
// of each one is kept. Plain text, when that is all there is, is kept as-is.
export function agentSpeech(output, { maxChars = 3500 } = {}) {
  const events = readJsonLines(output);
  const said = [];
  let pending = '';
  let sawSpeech = false;
  for (const event of events) {
    const say = String(event?.say ?? '').toLowerCase();
    const kind = say || (event?.type === 'say' ? 'text' : '');
    if (kind !== 'text' && kind !== 'completion_result') continue;
    const text = String(event?.text ?? event?.content ?? '').trim();
    if (!text) continue;
    sawSpeech = true;
    if (event.partial) {
      pending = text;
      continue;
    }
    pending = '';
    said.push(text);
  }
  if (pending) said.push(pending);
  let speech = '';
  if (sawSpeech) speech = said.join('\n\n').trim();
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
  if (speech.length <= maxChars) return speech;
  return `${speech.slice(0, maxChars).trimEnd()}\n… (logs has the rest)`;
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
