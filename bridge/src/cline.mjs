// Runs the Cline CLI as a child process: the real one, with a timeout that
// actually kills it, and a prompt that carries the rules and the task.

import { spawn } from 'node:child_process';

export function buildPrompt({ task, rules = '', queueFile = 'README.md', branch = '', gateCommand = '', extra = '', repos = [], picked = false }) {
  const many = Array.isArray(repos) && repos.length > 1;
  const parts = [
    many
      ? 'You are working across the repositories listed below. Stay inside those folders.'
      : 'You are working in this repository. Follow the project rules exactly.',
  ];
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
  if (gateCommand) {
    if (String(gateCommand).includes('\n')) {
      parts.push('', 'Before you finish, run the gate in each repository you change and make it pass. A red gate means the task is not done.', gateCommand);
    } else {
      parts.push('', `Before you finish, run \`${gateCommand}\` and make it pass. A red gate means the task is not done.`);
    }
  }
  if (extra.trim()) parts.push('', '# Note from the user', extra.trim());
  if (picked) {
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
        error: timedOut ? `stopped after ${Math.round(timeoutMs / 60000)} min` : code === 0 ? '' : `cline exited ${code}`,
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
