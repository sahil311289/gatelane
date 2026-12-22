// Cheap post-task reflection: one small model call turns a finished run into at
// most one durable rule in the queue repo's `.gatelane/harness/`. No sandbox
// rollouts — the full harness2 loop stays in `make tune`.

import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { ALWAYS_ON, ensureHarness, harnessDirFor, HARNESS_DIR } from './harness.mjs';

export const REFLECT_FILES = ['guardrails.md', 'LongTermMEMORY.md', 'tool_descriptions/tool_guidance.md'];
const MAX_LINE = 240;
const ALWAYS_ON_MAX = 24_000;
const UNSAFE = /\b(skip|disable|ignore|bypass|delete|remove|turn\s+off|weaken)\b[^.\n]{0,60}\b(gate|test|tests|lint|check|checks)\b/i;

export function reflectionEnabled(values = {}) {
  const raw = String(values.AUTO_REFLECT ?? process.env.AUTO_REFLECT ?? '').trim().toLowerCase();
  if (['off', 'false', '0', 'no'].includes(raw)) return false;
  return true;
}

function cleanLine(value) {
  return String(value ?? '')
    .replace(/\s+/g, ' ')
    .replace(/^[-*+]\s+/, '')
    .trim();
}

// Pull the JSON object out of a reply that may be fenced or surrounded by prose.
export function parseReflection(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return null;
  const unfenced = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  const start = unfenced.indexOf('{');
  const end = unfenced.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    const data = JSON.parse(unfenced.slice(start, end + 1));
    if (!data || typeof data !== 'object') return null;
    if (String(data.action ?? '').toLowerCase() === 'keep') return { action: 'keep' };
    if (String(data.action ?? '').toLowerCase() !== 'add') return null;
    return {
      action: 'add',
      file: cleanLine(data.file),
      text: cleanLine(data.text),
    };
  } catch {
    return null;
  }
}

export function validateProposal(proposal) {
  if (!proposal || proposal.action !== 'add') return { ok: false, reason: 'not an add proposal' };
  if (!REFLECT_FILES.includes(proposal.file)) {
    return { ok: false, reason: `file must be one of ${REFLECT_FILES.join(', ')}` };
  }
  const text = cleanLine(proposal.text);
  if (text.length < 8 || text.length > MAX_LINE) {
    return { ok: false, reason: `text must be 8-${MAX_LINE} characters` };
  }
  if (UNSAFE.test(text)) return { ok: false, reason: 'proposal would weaken the gate or tests' };
  return { ok: true, proposal: { action: 'add', file: proposal.file, text } };
}

async function alwaysOnSize(dir, read) {
  let total = 0;
  for (const [rel] of ALWAYS_ON) {
    try {
      total += (await read(join(dir, rel), 'utf8')).length;
    } catch {
      // missing component counts as empty
    }
  }
  return total;
}

export async function applyReflectionProposal(values, raw, { read = readFile, write = writeFile, mkdirImpl = mkdir } = {}) {
  const checked = validateProposal(raw);
  if (!checked.ok) return { applied: false, reason: checked.reason };
  const { file, text } = checked.proposal;
  const dir = harnessDirFor(values);
  if (!dir) return { applied: false, reason: 'no queue repo' };
  await ensureHarness(dir, { write, mkdirImpl }).catch(() => {});
  const target = join(dir, file);
  const existing = await read(target, 'utf8').catch(() => '');
  if (existing.toLowerCase().includes(text.toLowerCase())) {
    return { applied: false, action: 'keep', reason: 'already in the harness' };
  }
  if ((await alwaysOnSize(dir, read)) + text.length + 3 > ALWAYS_ON_MAX) {
    return { applied: false, reason: 'harness always-on cap reached' };
  }
  await mkdirImpl(join(dir, 'tool_descriptions'), { recursive: true });
  const next = existing.trim() ? `${existing.trimEnd()}\n- ${text}\n` : `- ${text}\n`;
  await write(target, next, 'utf8');
  return { applied: true, action: 'add', file, text };
}

function evidenceText(value, max) {
  const text = String(value ?? '').trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

export function reflectionMessages({ task, gate, speech, changed, rework, harness }) {
  const system = [
    'You improve the harness of a coding agent after one finished task.',
    'Decide if this run proves ONE durable, reusable rule or repo fact that belongs in the project harness.',
    'Prefer KEEP for clean successes unless a non-obvious, repeatedly useful fact was learned.',
    'A failed gate or a rework usually earns one short guardrail that prevents the same failure.',
    'Never store task-specific results, secrets, filenames from one answer, or anything that weakens tests or the gate.',
    'Reply with STRICT JSON only: {"action":"keep"} or',
    '{"action":"add","file":"guardrails.md|LongTermMEMORY.md|tool_descriptions/tool_guidance.md","text":"one imperative line, max 200 chars"}.',
  ].join(' ');
  const user = [
    `Task:\n${evidenceText(task, 2500)}`,
    `Outcome: gate ${gate?.ok ? 'passed' : 'failed'}${rework ? ' (rework of an earlier attempt)' : ''}`,
    `Gate output:\n${evidenceText(gate?.output, 2000)}`,
    `Agent summary:\n${evidenceText(speech, 2000)}`,
    `Changed files:\n${evidenceText((changed ?? []).slice(0, 20).join('\n'), 1200)}`,
    `Current harness (${HARNESS_DIR}):\n${evidenceText(harness, 4000)}`,
  ].join('\n\n');
  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}

export async function reflectAfterTask({
  values = {},
  llm,
  task = '',
  gate = {},
  speech = '',
  changed = [],
  rework = false,
  log,
  now = () => new Date(),
} = {}) {
  if (!reflectionEnabled(values)) return { applied: false, reason: 'reflection off' };
  if (!llm?.chat) return { applied: false, reason: 'no model configured' };
  const dir = harnessDirFor(values);
  if (!dir) return { applied: false, reason: 'no queue repo' };
  await ensureHarness(dir).catch(() => {});
  let harness = '';
  for (const [rel, title] of ALWAYS_ON) {
    try {
      const body = await readFile(join(dir, rel), 'utf8');
      if (body.trim()) harness += `\n## ${title}\n${body.trim()}\n`;
    } catch {
      // missing component is normal
    }
  }
  const messages = reflectionMessages({ task, gate, speech, changed, rework, harness });
  let answer;
  try {
    answer = await llm.chat({ messages, forSort: true, maxTokens: 260, temperature: 0, timeoutMs: 15_000 });
  } catch (error) {
    return { applied: false, reason: `model call failed: ${error?.message ?? error}` };
  }
  if (!answer?.ok) return { applied: false, reason: answer?.error || 'model call failed' };
  const parsed = parseReflection(answer.text);
  const result = parsed?.action === 'add'
    ? await applyReflectionProposal(values, parsed).catch((error) => ({ applied: false, reason: error?.message ?? String(error) }))
    : { applied: false, action: parsed?.action || 'keep', reason: parsed ? 'model said keep' : 'reply was not valid JSON' };
  const record = {
    at: now().toISOString(),
    task: evidenceText(String(task).split('\n')[0], 100),
    gatePassed: Boolean(gate?.ok),
    rework: Boolean(rework),
    ...result,
  };
  try {
    const logPath = join(dir, '..', 'tune', 'reflections.jsonl');
    await mkdir(join(dir, '..', 'tune'), { recursive: true });
    await appendFile(logPath, `${JSON.stringify(record)}\n`, 'utf8');
  } catch (error) {
    log?.(`could not write reflection log: ${error?.message ?? error}`);
  }
  return result;
}
