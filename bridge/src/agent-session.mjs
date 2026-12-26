#!/usr/bin/env node
// Runs one headless agent turn for the harness2 tuning sidecar: either a
// Gatelane task prompt (with repo rules and the queue repo's harness) or a raw
// mission prompt for a proposal session. The bridge itself never imports this.

import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { agentSpeech, buildClineArgs, buildPrompt, extractCliUsage, readJsonLines, runCline } from './cline.mjs';
import { readEnvFile } from './env.mjs';
import { agentBackend, agentCommand, buildHermesArgs, hermesBaseUrl, hermesEnv, hermesReasoning, parseHermesStream } from './hermes.mjs';
import { reasoningEffort } from './reasoning.mjs';
import { clineCompaction, readRules } from './runs.mjs';
import { codeGraphNote } from './codegraph.mjs';

const MAX_OUTPUT_BYTES = 4_000_000;

function splitArgs(value) {
  return String(value ?? '').split(' ').filter(Boolean);
}

function timeoutMinutesOf(raw) {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function backendModel(values) {
  return values.CLINE_MODEL || values.OPENROUTER_CODING_MODEL || values.LOCAL_LLM_MODEL || '';
}

export function buildSessionArgs(values = {}, { prompt, cwd, timeoutMinutes } = {}) {
  const backend = agentBackend(values);
  const minutes = timeoutMinutesOf(timeoutMinutes ?? values.TASK_TIMEOUT_MINUTES);
  const model = backendModel(values);
  if (backend === 'hermes') {
    const local = String(values.MODEL_ORDER || 'openrouter').split(',').map((part) => part.trim())[0] === 'local';
    const provider = values.CLINE_PROVIDER || (local ? 'custom' : 'openrouter');
    const args = buildHermesArgs({
      prompt,
      model,
      provider,
      baseUrl: hermesBaseUrl(values, provider),
      thinking: hermesReasoning(values),
      extraArgs: splitArgs(values.HERMES_EXTRA_ARGS || values.CLINE_EXTRA_ARGS),
    });
    return {
      backend,
      model,
      command: agentCommand(values, backend),
      args,
      env: hermesEnv(values),
      mergeStderr: false,
      label: 'hermes',
    };
  }
  const args = buildClineArgs({
    prompt,
    cwd,
    model,
    provider: values.CLINE_PROVIDER || '',
    apiKey: values.CLINE_API_KEY || values.OPENROUTER_API_KEY || '',
    thinking: reasoningEffort(values),
    compaction: clineCompaction(values),
    timeoutSeconds: minutes * 60,
    json: values.CLINE_JSON !== 'false',
    autoApprove: true,
    extraArgs: splitArgs(values.CLINE_EXTRA_ARGS),
  });
  return {
    backend,
    model,
    command: agentCommand(values, backend),
    args,
    env: process.env,
    mergeStderr: true,
    label: 'cline',
  };
}

function clip(value, max = 4000) {
  const text = String(value ?? '').trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function eventLine(event, kind, tool) {
  const say = String(event?.say ?? '').toLowerCase();
  const type = String(kind || (event?.type === 'say' ? 'text' : '')).toLowerCase();
  if (type === 'tool_use' || type === 'tool' || type === 'tool_call') {
    return tool ? `[ACTION] ${tool}` : '';
  }
  if (type === 'tool_result' || type === 'observation') {
    const body = clip(event?.output ?? event?.result ?? event?.text ?? event?.content);
    return body ? `[OBSERVATION] ${body}` : '';
  }
  if (type === 'text' || type === 'assistant' || type === 'result' || say === 'completion_result') {
    const body = clip(event?.text ?? event?.content);
    return body ? `[ASSISTANT] ${body}` : '';
  }
  return '';
}

// Readable [ACTION]/[OBSERVATION]/[ASSISTANT] transcript from either CLI's
// stream, falling back to the final answer when the stream has no events.
export function buildTrajectory({ backend, output, speech = '', error = '' }) {
  const lines = [];
  const push = (line) => {
    if (!line) return;
    if (lines.at(-1) !== line) lines.push(line);
  };
  if (backend === 'hermes') {
    for (const raw of String(output ?? '').split('\n')) {
      const line = raw.trim();
      if (!line.startsWith('{')) continue;
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }
      if (!event || typeof event !== 'object' || typeof event.type !== 'string') continue;
      const tool = String(event.name ?? event.toolName ?? event.tool ?? '').trim();
      const rendered = eventLine(event, event.type, tool);
      if (rendered) push(rendered);
    }
  } else {
    for (const item of readJsonLines(output)) {
      const inner = item?.event && typeof item.event === 'object' ? item.event : item;
      if (!inner || typeof inner !== 'object') continue;
      const kind = String(inner.type ?? item?.type ?? '');
      const tool = String(inner.toolName ?? inner.name ?? inner.tool ?? '').trim();
      if (kind === 'tool' || kind === 'tool_call' || kind === 'tool_use' || kind.includes('tool')) {
        push(tool ? `[ACTION] ${tool}` : '');
        continue;
      }
      if (kind === 'tool_result' || kind === 'observation') {
        const rendered = eventLine(inner, kind, tool);
        if (rendered) push(rendered);
        continue;
      }
      const text = String(inner.text ?? inner.content ?? '').trim();
      if (text && (String(inner.contentType ?? '') === 'text' || ['text', 'say', 'completion_result'].includes(kind.toLowerCase()))) {
        push(`[ASSISTANT] ${clip(text)}`);
      }
    }
  }
  if (!lines.length && speech) push(`[ASSISTANT] ${clip(speech)}`);
  if (error) push(`[ERROR] ${error}`);
  return lines.join('\n') || '(no trajectory events)';
}

export async function runSession({
  envPath,
  mode = 'raw',
  promptFile = '',
  taskFile = '',
  cwd,
  queueRepo = '',
  gate = '',
  timeoutMinutes,
  outputFile = '',
  trajectoryFile = '',
} = {}) {
  const loaded = envPath ? await readEnvFile(envPath) : { values: {} };
  const values = { ...loaded.values };
  if (queueRepo) values.QUEUE_REPO = queueRepo;
  if (cwd) {
    values.AGENT_REPO = cwd;
    values.AGENT_REPOS = cwd;
  }
  if (!values.QUEUE_REPO && cwd) values.QUEUE_REPO = cwd;
  if (!values.QUEUE_FILE) values.QUEUE_FILE = 'QUEUE.md';
  if (gate) values.GATE_COMMAND = gate;
  let prompt;
  if (mode === 'task') {
    const task = await readFile(taskFile || promptFile, 'utf8');
    const rules = await readRules(values, {});
    prompt = buildPrompt({
      task,
      rules,
      queueFile: values.QUEUE_FILE,
      branch: '',
      evidenceDir: '',
      gateCommand: values.GATE_COMMAND || '',
      repos: cwd ? [cwd] : [],
      codeGraph: codeGraphNote(cwd ? [cwd] : []),
      picked: true,
    });
  } else {
    prompt = await readFile(promptFile, 'utf8');
  }
  const session = buildSessionArgs(values, { prompt, cwd, timeoutMinutes });
  const minutes = timeoutMinutesOf(timeoutMinutes ?? values.TASK_TIMEOUT_MINUTES);
  const run = await runCline({
    args: session.args,
    cwd,
    command: session.command,
    env: session.env,
    mergeStderr: session.mergeStderr,
    label: session.label,
    timeoutMs: minutes * 60_000,
    maxOutputBytes: MAX_OUTPUT_BYTES,
  });
  const speech = session.backend === 'hermes' ? parseHermesStream(run.output).speech : agentSpeech(run.output);
  const trajectory = buildTrajectory({ backend: session.backend, output: run.output, speech, error: run.ok ? '' : run.error });
  if (outputFile) await writeFile(outputFile, run.output ?? '');
  if (trajectoryFile) await writeFile(trajectoryFile, `${trajectory}\n`);
  const usage = session.backend === 'hermes' ? null : extractCliUsage(run.output);
  return {
    ok: Boolean(run.ok),
    exitCode: run.exitCode ?? null,
    timedOut: Boolean(run.timedOut),
    error: run.error || '',
    speech,
    backend: session.backend,
    model: session.model,
    usage,
  };
}

function parseArgs(argv = []) {
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = String(argv[i] ?? '');
    if (!token.startsWith('--')) continue;
    const eq = token.indexOf('=');
    const key = eq >= 0 ? token.slice(2, eq) : token.slice(2);
    if (eq >= 0) flags[key] = token.slice(eq + 1);
    else if (argv[i + 1] != null && !String(argv[i + 1]).startsWith('--')) {
      flags[key] = String(argv[i + 1]);
      i += 1;
    } else flags[key] = true;
  }
  return flags;
}

async function main() {
  try {
    const flags = parseArgs(process.argv.slice(2));
    const cwd = flags.cwd ? resolve(String(flags.cwd)) : process.cwd();
    const result = await runSession({
      envPath: flags.env ? resolve(String(flags.env)) : '',
      mode: String(flags.mode || 'raw'),
      promptFile: flags['prompt-file'] ? resolve(String(flags['prompt-file'])) : '',
      taskFile: flags['task-file'] ? resolve(String(flags['task-file'])) : '',
      cwd,
      queueRepo: flags['queue-repo'] ? resolve(String(flags['queue-repo'])) : '',
      gate: flags.gate == null ? '' : String(flags.gate),
      timeoutMinutes: flags['timeout-min'] ? Number(flags['timeout-min']) : undefined,
      outputFile: flags['output-file'] ? resolve(String(flags['output-file'])) : '',
      trajectoryFile: flags['trajectory-file'] ? resolve(String(flags['trajectory-file'])) : '',
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    process.exitCode = result.ok ? 0 : 1;
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ ok: false, error: error?.message ?? String(error) })}\n`);
    process.exitCode = 2;
  }
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  main().catch((error) => {
    console.error(error?.stack ?? error);
    process.exitCode = 1;
  });
}
