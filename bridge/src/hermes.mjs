// Hermes Agent is the coding CLI; Cline stays available with AGENT_CLI=cline.
// Hermes runs one-shot for tasks with a JSON usage file, and a named session
// for chat so the conversation is kept on the Hermes side between messages.

import { createHash, randomBytes } from 'node:crypto';
import { readFile, unlink } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import { normalizeReasoning } from './reasoning.mjs';

export function agentBackend(values = {}) {
  return String(values.AGENT_CLI ?? '').trim().toLowerCase() === 'cline' ? 'cline' : 'hermes';
}

export function agentCommand(values = {}, backend = agentBackend(values)) {
  if (backend === 'hermes') return String(values.HERMES_COMMAND ?? '').trim() || 'hermes';
  return String(values.CLINE_COMMAND ?? '').trim() || 'cline';
}

export function hermesReasoning(values = {}) {
  // Hermes accepts none, low, medium, high and xhigh, the same spelling the
  // bridge already saves in REASONING_EFFORT.
  return normalizeReasoning(values.REASONING_EFFORT);
}

// Pin the endpoint for the cloud provider as well as a local server. A stale
// model.base_url in ~/.hermes/config.yaml otherwise wins for a named chat
// session (and is frozen into it on creation), sending OpenRouter calls to a
// dead local port.
export const OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1';

export function hermesBaseUrl(values = {}, provider = '') {
  if (provider === 'custom') return String(values.LOCAL_LLM_BASE_URL || '').trim();
  if (provider === 'openrouter') return OPENROUTER_BASE_URL;
  return '';
}

export function hermesUsagePath() {
  return join(tmpdir(), `gatelane-hermes-${process.pid}-${randomBytes(6).toString('hex')}.json`);
}

export function hermesSessionName(values = {}, key = 'chat') {
  const token = String(values.TELEGRAM_BOT_TOKEN ?? '').trim();
  const digest = createHash('sha256').update(`${token}|${key}`).digest('hex').slice(0, 12);
  return `gatelane-${digest}`;
}

// Each bridge owns a Hermes profile named from its bot token, so a cron made in
// this bridge is stored under this bridge's cron jobs and delivered through the
// same Telegram bot that serves the bridge.
export function bridgeProfileName(values = {}) {
  const token = String(values.TELEGRAM_BOT_TOKEN ?? '').trim();
  if (!token) return '';
  const digest = createHash('sha256').update(token).digest('hex').slice(0, 12);
  return `gatelane-${digest}`;
}

export function bridgeHermesHome(values = {}, home = homedir()) {
  const name = bridgeProfileName(values);
  return name ? join(String(home || homedir()), '.hermes', 'profiles', name) : '';
}

export function hermesEnv(values = {}, base = process.env) {
  const env = { ...base };
  const key = String(values.OPENROUTER_API_KEY ?? '').trim();
  if (key) env.OPENROUTER_API_KEY = key;
  const profileHome = bridgeHermesHome(values, String(base.HOME || homedir()));
  if (profileHome) env.HERMES_HOME = profileHome;
  return env;
}

export function buildHermesArgs({
  prompt,
  model = '',
  provider = '',
  baseUrl = '',
  system = '',
  thinking = '',
  sessionName = '',
  usageFile = '',
  extraArgs = [],
}) {
  const said = String(prompt ?? '');
  const lead = String(system ?? '').trim();
  const full = lead ? `${lead}\n\n${said}` : said;
  const args = [];
  // --usage-file is a top-level flag, accepted before the chat subcommand: it
  // records the run's estimated cost, api_calls and reasoning tokens that
  // stream-json's result event does not carry. The stream's token counts stay
  // as a fallback, and chat sessions carry it too so their turns record cost.
  if (usageFile) args.push('--usage-file', usageFile);
  if (sessionName) {
    args.push('chat');
    // The bridge already carries the rules, ledger and task in the prompt, and
    // Hermes would inject AGENTS.md/memory again, so skip that copy. Named chat
    // sessions freeze their launch policy: pass the bridge's own model and
    // provider on every turn. Hermes accepts identical flags on resume and
    // refuses only a different value (the bridge rotates the session name when
    // those settings change), so chat never depends on whatever model
    // ~/.hermes/config.yaml happens to hold.
    if (provider) args.push('--provider', provider);
    if (model) args.push('--model', model);
    if (baseUrl) args.push('--base-url', baseUrl);
    if (thinking) args.push('--reasoning', thinking);
    args.push('--ignore-rules', '--continue', sessionName, '--create-if-missing', '--oneshot', '-Q', '--format', 'stream-json');
    args.push(...extraArgs);
    args.push('-q', full);
    return args;
  }
  // Task runs also stream protocol events (tool_use as each step starts, text
  // as the answer is written) so the chat progress bubble can show a short,
  // readable step and elapsed time instead of nothing until the final answer.
  // The prompt already has the rulebook digest and working state; do not let
  // Hermes load AGENTS.md/memory a second time.
  args.push('chat');
  if (provider) args.push('--provider', provider);
  if (model) args.push('--model', model);
  if (baseUrl) args.push('--base-url', baseUrl);
  if (thinking) args.push('--reasoning', thinking);
  args.push('--ignore-rules', '--yolo', '--oneshot', '-Q', '--format', 'stream-json');
  args.push(...extraArgs);
  args.push('-q', full);
  return args;
}

const EMPTY_USAGE = {
  ok: false,
  inputTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
  peakInputTokens: 0,
  cost: 0,
  calls: 0,
};

const STREAM_EVENT_TYPES = new Set(['system', 'text', 'tool_use', 'tool_result', 'result', 'say', 'agent_event']);

function streamEventLine(line) {
  const raw = String(line ?? '').trim();
  if (!raw.startsWith('{')) return false;
  try {
    const parsed = JSON.parse(raw);
    return Boolean(parsed && typeof parsed === 'object' && STREAM_EVENT_TYPES.has(String(parsed.type ?? '')));
  } catch {
    // A truncated JSONL record from a run cut off mid-write is still protocol noise.
    return /^\{\s*"type"\s*:/.test(raw);
  }
}

function plainHermesSpeech(output) {
  const lines = String(output ?? '').split('\n');
  const kept = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^session_id:\s*/i.test(trimmed)) continue;
    if (/^Session:\s+\S+$/i.test(trimmed)) continue;
    if (/^Session\s+\S+\s+found but has no messages/i.test(trimmed)) continue;
    if (streamEventLine(trimmed)) continue;
    kept.push(line);
  }
  return kept.join('\n').trim();
}

// `hermes chat --format stream-json` prints one event per line: tool_use as the
// agent works, text as it answers, and a final result carrying the answer and
// token counts. Plain `hermes -z` prints only the final answer on stdout.
export function parseHermesStream(output) {
  const events = [];
  for (const raw of String(output ?? '').split('\n')) {
    const line = raw.trim();
    if (!line.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === 'object' && typeof parsed.type === 'string') events.push(parsed);
    } catch {
      // not a stream event
    }
  }
  if (!events.length) {
    return { stream: false, speech: plainHermesSpeech(output), tools: [], sawTool: false, usage: { ...EMPTY_USAGE } };
  }
  const texts = [];
  const tools = [];
  let resultText = '';
  let usage = { ...EMPTY_USAGE };
  for (const event of events) {
    if (event.type === 'tool_use') {
      const name = String(event.name ?? event.toolName ?? '').trim();
      if (name) tools.push(name);
      continue;
    }
    if (event.type === 'text' && typeof event.text === 'string') {
      texts.push(event.text);
      continue;
    }
    if (event.type === 'result') {
      if (typeof event.text === 'string') resultText = event.text;
      const tokens = event.tokens && typeof event.tokens === 'object' ? event.tokens : {};
      const input = Number(tokens.input ?? event.input_tokens ?? 0) || 0;
      const output = Number(tokens.output ?? event.output_tokens ?? 0) || 0;
      const calls = Number(event.api_calls ?? event.calls ?? 0) || 0;
      if (input || output || calls) {
        usage = {
          ok: true,
          inputTokens: input,
          outputTokens: output,
          reasoningTokens: Number(tokens.reasoning ?? event.reasoning_tokens ?? 0) || 0,
          peakInputTokens: input,
          cost: Number(event.estimated_cost_usd ?? event.cost ?? event.cost_usd ?? 0) || 0,
          calls: calls || 1,
        };
      }
    }
  }
  // A stream run without a text/result event was cut off (timeout, signal).
  // Never fall back to the raw JSONL trace: it is protocol noise, not an answer.
  const speech = (resultText || texts.join('')).trim();
  return { stream: true, speech, tools, sawTool: tools.length > 0, usage };
}

export function hermesSpeech(output) {
  return parseHermesStream(output).speech;
}

export function parseHermesUsage(raw) {
  let parsed;
  try {
    parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch {
    return { ok: false, inputTokens: 0, outputTokens: 0, reasoningTokens: 0, peakInputTokens: 0, cost: 0, calls: 0 };
  }
  if (!parsed || typeof parsed !== 'object') {
    return { ok: false, inputTokens: 0, outputTokens: 0, reasoningTokens: 0, peakInputTokens: 0, cost: 0, calls: 0 };
  }
  const n = (value) => {
    const v = Number(value);
    return Number.isFinite(v) && v > 0 ? v : 0;
  };
  const inputTokens = n(parsed.input_tokens ?? parsed.inputTokens);
  const outputTokens = n(parsed.output_tokens ?? parsed.outputTokens);
  const calls = n(parsed.api_calls ?? parsed.apiCalls);
  if (!inputTokens && !outputTokens && !calls) {
    return { ok: false, inputTokens: 0, outputTokens: 0, reasoningTokens: 0, peakInputTokens: 0, cost: 0, calls: 0 };
  }
  return {
    ok: true,
    inputTokens,
    outputTokens,
    reasoningTokens: n(parsed.reasoning_tokens ?? parsed.reasoningTokens),
    peakInputTokens: inputTokens,
    cost: n(parsed.estimated_cost_usd ?? parsed.cost),
    calls,
  };
}

export async function extractHermesUsage(usageFile, { read = readFile, remove = unlink } = {}) {
  if (!usageFile) return { ok: false, inputTokens: 0, outputTokens: 0, reasoningTokens: 0, peakInputTokens: 0, cost: 0, calls: 0 };
  try {
    const raw = await read(usageFile, 'utf8');
    return parseHermesUsage(raw);
  } catch {
    return { ok: false, inputTokens: 0, outputTokens: 0, reasoningTokens: 0, peakInputTokens: 0, cost: 0, calls: 0 };
  } finally {
    await Promise.resolve(remove(usageFile)).catch(() => {});
  }
}
