#!/usr/bin/env node
// Terminal / CI entry point. The Telegram bridge is one driver of the same
// engine; this is the other. No bot token or polling loop is needed here.

import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { createBridge } from './bridge.mjs';
import { ENV_KEYS, readEnvFile } from './env.mjs';
import { detectGateCommand, findQueueFile, isDirectory, resolveRepoPath } from './detect.mjs';
import { handleCommand } from './handlers.mjs';
import { createLlm } from './llm.mjs';
import { createSource } from './sources/index.mjs';
import { readState } from './state.mjs';
import { withUsageFooter } from './usage.mjs';
import { createWorkspaceGit } from './workspace.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

export const CLI_USAGE = `Gatelane CLI

Usage:
  gatelane run next              run the first approved task
  gatelane run 2                 run approved task 2
  gatelane run "fix the login"   add to approved and run it now
  gatelane status                queue and last gate
  gatelane usage                 persistent usage cost and session tokens (no model call)
  gatelane approved [long]       list approved tasks
  gatelane proof                 print the latest Gatelane proof card
  gatelane ship                  merge the finished branch and mark it done
  gatelane rules                 show the workflow rules

Flags:
  --env PATH      .env file (default: GATELANE_ENV or ./.env)
  --repo PATH     work repo (sets AGENT_REPO)
  --queue PATH    queue repo (sets QUEUE_REPO)
  --file NAME     queue file (sets QUEUE_FILE)
  --gate COMMAND  gate command (default: detected from the repo)
  --base BRANCH   base branch (default: main)
  --model MODEL   coding model
  --no-pr         merge locally instead of opening a pull request
  --no-sync       skip fetching the work repos before a run
`;

export function parseCliArgs(argv = []) {
  let command = '';
  const args = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = String(argv[i] ?? '');
    if (!token) continue;
    if (token === '-h' || token === '--help') {
      flags.help = true;
      continue;
    }
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      const key = (eq >= 0 ? token.slice(2, eq) : token.slice(2)).trim();
      if (eq >= 0) {
        flags[key] = token.slice(eq + 1);
      } else if (argv[i + 1] != null && !String(argv[i + 1]).startsWith('--')) {
        flags[key] = String(argv[i + 1]);
        i += 1;
      } else {
        flags[key] = true;
      }
      continue;
    }
    if (!command) command = token;
    else args.push(token);
  }
  return { command: command || 'help', args, flags };
}

export function applyCliFlags(values = {}, parsed = {}, cwd = process.cwd()) {
  const flags = parsed.flags ?? {};
  const out = { ...values };
  if (flags.repo) out.AGENT_REPO = resolveRepoPath(String(flags.repo), cwd);
  if (flags.queue) out.QUEUE_REPO = resolveRepoPath(String(flags.queue), cwd);
  if (flags.file) out.QUEUE_FILE = String(flags.file);
  if (flags.gate) out.GATE_COMMAND = String(flags.gate);
  if (flags.base) out.GIT_BASE_BRANCH = String(flags.base);
  if (flags.model) {
    out.CLINE_MODEL = String(flags.model);
    out.OPENROUTER_CODING_MODEL = String(flags.model);
  }
  if (flags['no-pr']) out.PR_MODE = 'false';
  if (!String(out.QUEUE_FILE || '').trim()) {
    const queueRoot = String(out.QUEUE_REPO || '').trim() || String(out.AGENT_REPO || '').trim();
    if (queueRoot && isDirectory(queueRoot)) out.QUEUE_FILE = findQueueFile(queueRoot) || 'README.md';
  }
  if (!String(out.GATE_COMMAND || '').trim() && out.AGENT_REPO && isDirectory(out.AGENT_REPO)) {
    out.GATE_COMMAND = detectGateCommand(out.AGENT_REPO);
  }
  if (!String(out.GIT_BASE_BRANCH || '').trim()) out.GIT_BASE_BRANCH = 'main';
  return out;
}

export async function loadCliValues(parsed = {}, { cwd = process.cwd(), env = process.env, envPath: explicitEnv = '' } = {}) {
  const envPath = explicitEnv || parsed.flags?.env || env.GATELANE_ENV || join(ROOT, '.env');
  const read = await readEnvFile(envPath);
  const values = { ...read.values };
  for (const key of ENV_KEYS) {
    if (env[key] != null && String(env[key]).trim() !== '') values[key] = String(env[key]);
  }
  return applyCliFlags(values, parsed, cwd);
}

export function cliProblems(values = {}) {
  const problems = [];
  if (!String(values.AGENT_REPO || '').trim()) {
    problems.push('AGENT_REPO is not set; pass --repo PATH or run make wizard');
  } else if (!existsSync(values.AGENT_REPO) || !isDirectory(values.AGENT_REPO)) {
    problems.push(`AGENT_REPO does not exist: ${values.AGENT_REPO}`);
  }
  if (!(String(values.QUEUE_REPO || '').trim() || String(values.QUEUE_FILE || '').trim())) {
    problems.push('QUEUE_FILE is not set');
  }
  if (!['file', 'github', 'jira'].includes(String(values.TASK_SOURCE || 'file').toLowerCase())) {
    problems.push('TASK_SOURCE must be file, github or jira');
  }
  return problems;
}

export function exitCodeForCli(command, reply) {
  if (!['run', 'ship'].includes(String(command))) return 0;
  const text = String(reply ?? '').trim();
  if (/^(Not starting|Not shipping|Stopped:|Could not|There is no|No approved|Nothing |Merge failed|That failed|Cannot )/i.test(text)) {
    return 1;
  }
  if (/Gate failed/i.test(text)) return 1;
  return 0;
}

function commandForCli(command) {
  switch (command) {
    case 'run':
    case 'start':
      return 'start';
    case 'approved':
      return 'approved';
    case 'status':
    case 'usage':
    case 'rules':
    case 'proof':
    case 'ship':
      return command;
    default:
      return '';
  }
}

export async function runCli({
  argv = process.argv.slice(2),
  values: providedValues = null,
  cwd = process.cwd(),
  env = process.env,
  envPath = '',
  stdout = (line) => process.stdout.write(`${line}\n`),
  stderr = (line) => process.stderr.write(`${line}\n`),
  deps = {},
} = {}) {
  const parsed = parseCliArgs(argv);
  if (parsed.flags.help || parsed.command === 'help') {
    stdout(CLI_USAGE.trimEnd());
    return { code: 0, reply: CLI_USAGE.trimEnd(), command: 'help' };
  }
  const route = commandForCli(parsed.command);
  if (!route) {
    stderr(`Unknown command: ${parsed.command}\n\n${CLI_USAGE.trimEnd()}`);
    return { code: 1, reply: '', command: parsed.command };
  }

  const rawValues = providedValues
    ? applyCliFlags(providedValues, parsed, cwd)
    : await loadCliValues(parsed, { cwd, env, envPath });
  const problems = cliProblems(rawValues);
  if (problems.length) {
    const text = `Cannot run Gatelane:\n- ${problems.join('\n- ')}`;
    stderr(text);
    return { code: 1, reply: text, command: parsed.command };
  }
  const values = rawValues;

  const built = deps.sourceResult ?? createSource(values);
  if (built?.ok === false) {
    stderr(built.error);
    return { code: 1, reply: built.error, command: parsed.command };
  }
  const state = deps.state ?? (await readState(values));
  const log = deps.log ?? ((line) => stderr(`[gatelane] ${line}`));
  const bridge = createBridge({
    values,
    envPath: envPath || process.env.GATELANE_ENV || '',
    telegram: null,
    llm:
      deps.llm ??
      createLlm({
        mode: values.MODEL_ORDER || 'openrouter',
        apiKey: values.OPENROUTER_API_KEY || '',
        codingModel: values.OPENROUTER_CODING_MODEL || '',
        sortModel: values.OPENROUTER_SORT_MODEL || values.OPENROUTER_CODING_MODEL || '',
        localBaseUrl: values.LOCAL_LLM_BASE_URL || '',
        localModel: values.LOCAL_LLM_MODEL || '',
      }),
    git: deps.git ?? createWorkspaceGit({ values, runCommand: deps.runCommand }),
    source: built.source,
    state,
    log,
  });
  if (deps.runCline) bridge.ctx.runCline = deps.runCline;
  if (deps.runGate) bridge.ctx.runGate = deps.runGate;
  if (deps.syncRepos) bridge.ctx.syncRepos = deps.syncRepos;
  if (deps.readRules) bridge.ctx.readRules = deps.readRules;
  if (parsed.flags['no-sync']) bridge.ctx.syncRepos = async () => ({ repos: [] });

  const target = parsed.args.join(' ').trim();
  let texts = [];
  if (route === 'start') {
    if (!target || /^next$/i.test(target)) {
      texts = ['start next'];
    } else if (/^#?\d+$/.test(target)) {
      texts = [`start ${target.replace(/^#/, '')}`];
    } else {
      if (String(values.TASK_SOURCE || 'file').toLowerCase() !== 'file') {
        const text =
          'Direct task text uses the queue file. With a tracker, add the task there first and run `gatelane run next`.';
        stderr(text);
        return { code: 1, reply: text, command: parsed.command };
      }
      const added = await handleCommand({ text: `approved_add_top ${target}`, ctx: bridge.ctx });
      if (!/^Added\b/.test(String(added?.reply ?? '').trim())) {
        const text = added?.reply || 'Could not add the task.';
        stdout(text);
        return { code: 1, reply: text, command: parsed.command };
      }
      texts = ['start next'];
    }
  } else if (route === 'approved') {
    texts = [target.toLowerCase() === 'long' ? 'approved long' : 'approved short'];
  } else if (route === 'ship') {
    texts = ['ship it'];
  } else if (route === 'proof') {
    texts = ['proof'];
  } else {
    texts = [route];
  }

  let reply = '';
  for (const text of texts) {
    const result = await handleCommand({ text, ctx: bridge.ctx });
    reply = String(result?.reply ?? '');
    if (result?.follow) {
      const more = await result.follow();
      if (more) reply = reply ? `${reply}\n\n${more}` : String(more);
    }
  }
  reply = await withUsageFooter(values, reply);
  if (reply) stdout(reply);
  return { code: exitCodeForCli(parsed.command, reply), reply, command: parsed.command };
}

export async function main() {
  const result = await runCli();
  process.exitCode = result.code;
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  main().catch((error) => {
    console.error(error?.stack ?? error);
    process.exitCode = 1;
  });
}

