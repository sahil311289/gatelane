// Hermes Agent as the coding CLI, next to Cline. The bridge picks the backend
// from AGENT_CLI (cline or hermes). Hermes runs one-shot for tasks with a JSON
// usage file, and a named session for chat so the conversation is kept on the
// Hermes side between messages.

import { createHash, randomBytes } from 'node:crypto';
import { readFile, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { normalizeReasoning } from './reasoning.mjs';

export function agentBackend(values = {}) {
  return String(values.AGENT_CLI ?? '').trim().toLowerCase() === 'hermes' ? 'hermes' : 'cline';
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

export function hermesUsagePath() {
  return join(tmpdir(), `gatelane-hermes-${process.pid}-${randomBytes(6).toString('hex')}.json`);
}

export function hermesSessionName(values = {}, key = 'chat') {
  const token = String(values.TELEGRAM_BOT_TOKEN ?? '').trim();
  const digest = createHash('sha256').update(`${token}|${key}`).digest('hex').slice(0, 12);
  return `gatelane-${digest}`;
}

export function hermesEnv(values = {}, base = process.env) {
  const env = { ...base };
  const key = String(values.OPENROUTER_API_KEY ?? '').trim();
  if (key) env.OPENROUTER_API_KEY = key;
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
  if (sessionName) {
    args.push('chat');
    // Hermes refuses model/provider/reasoning overrides with a named session
    // (creation overrides are unsupported on the resume path). Chat uses the
    // Hermes config the wizard points at the same model and provider.
    args.push('--continue', sessionName, '--create-if-missing', '--oneshot', '-Q');
    args.push(...extraArgs);
    args.push('-q', full);
    return args;
  }
  if (provider) args.push('--provider', provider);
  if (model) args.push('--model', model);
  if (baseUrl) args.push('--base-url', baseUrl);
  if (thinking) args.push('--reasoning', thinking);
  if (usageFile) args.push('--usage-file', usageFile);
  args.push('--yolo');
  args.push(...extraArgs);
  args.push('-z', full);
  return args;
}

// `hermes -z` prints only the final answer on stdout. The chat form runs with
// -Q the same way; a session_id trailer is stripped if a Hermes build writes it
// to stdout too.
export function hermesSpeech(output) {
  const lines = String(output ?? '').split('\n');
  const kept = [];
  for (const line of lines) {
    if (/^session_id:\s*/i.test(line.trim())) continue;
    if (/^Session\s+\S+\s+found but has no messages/i.test(line.trim())) continue;
    kept.push(line);
  }
  return kept.join('\n').trim();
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
