// Token savings in the harness, following MiniMax Code (github.com/MiniMax-AI/minimax-code):
// a rulebook is disclosed as a compact digest instead of the whole file, project
// state lives in a ledger beside the queue instead of in the conversation, and a
// recent chat is compacted to a token budget before it is re-sent. Every piece is
// deterministic (no extra model call) and can be turned off with TOKEN_SAVINGS=off.

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

// A deterministic, cl100k-style token estimate: words and punctuation are one
// token, long words split about every four characters. Good enough to compare
// the same text with and without the savings, with no dependency to install.
export function estimateTokens(text) {
  const s = String(text ?? '');
  if (!s) return 0;
  const parts = s.match(/\s+|[A-Za-z0-9_]+|[^\sA-Za-z0-9_]/g) ?? [];
  let tokens = 0;
  for (const part of parts) {
    if (/^\s+$/.test(part)) {
      if (part.includes('\n')) tokens += 1;
      continue;
    }
    tokens += Math.max(1, Math.ceil(part.length / 4));
  }
  return tokens;
}

export function tokenSavingsEnabled(values = {}) {
  const raw = String(values.TOKEN_SAVINGS ?? process.env.TOKEN_SAVINGS ?? '').trim().toLowerCase();
  if (['off', 'false', '0', 'no'].includes(raw)) return false;
  return true;
}

export function firstLine(text, max) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (clean.length <= max) return clean;
  const cut = clean.slice(0, max);
  const stop = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('; '), cut.lastIndexOf(', '));
  return `${(stop > max * 0.5 ? cut.slice(0, stop) : cut).trim()}…`;
}

// One line for a rule: the bold lead when there is one (that is the order), then
// the first sentence after it. The explanation under a rule is what costs tokens.
export function ruleLead(line, max = 130) {
  const clean = String(line ?? '').replace(/^\s*(?:[-*+]|\d+\.)\s+/, '').trim();
  if (!clean) return '';
  const bold = clean.match(/\*\*([^*]+)\*\*/);
  if (!bold) return firstLine(clean, max);
  const rest = clean.slice(bold.index + bold[0].length).replace(/^[\s—:–-]+/, '').trim();
  const head = bold[1].trim().replace(/[:.\s]+$/, '');
  if (!rest) return firstLine(head, max);
  // The first sentence is the rule; anything after it is the explanation.
  const sentence = rest.split(/(?<=[.!?])\s/)[0] || rest;
  return `${head}: ${firstLine(sentence, Math.max(40, max - head.length - 2))}`;
}

// The rulebook as headings plus the lead of each rule, cut to the budget. Every
// line is a rule's own words. When the whole rulebook already fits, it is sent
// untouched.
export function rulesDigest(rules, { budget = 900, where = '.clinerules' } = {}) {
  const text = String(rules ?? '');
  if (!text.trim()) return '';
  if (estimateTokens(text) <= budget) return text.trim();
  const out = [];
  let used = 0;
  let dropped = 0;
  const push = (line) => {
    const cost = estimateTokens(line) + 1;
    if (used + cost > budget) {
      dropped += 1;
      return;
    }
    out.push(line);
    used += cost;
  };
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#')) {
      push(line);
      continue;
    }
    if (!/^(?:[-*+]|\d+\.)\s+/.test(line)) continue;
    const lead = ruleLead(line);
    if (lead) push(`- ${lead}`);
  }
  if (!out.length) return text.trim();
  const tail = dropped
    ? `(${dropped} more rules, and the details behind these, are in the repo's ${where} — read that file when a rule matters.)`
    : `(The full rulebook is the repo's ${where} — read that file when a rule matters.)`;
  out.push('', tail);
  return out.join('\n');
}

// Recent conversation for a fresh session, inside a token budget: the last
// exchange stays whole, older turns shrink to one-line leads, oldest go first.
export function compactHistory(history, { budget = 220, freshChars = 240 } = {}) {
  const turns = (Array.isArray(history) ? history : [])
    .map((turn) => ({
      role: turn?.role === 'assistant' ? 'You' : 'User',
      text: String(turn?.text ?? '').replace(/\s+/g, ' ').trim(),
    }))
    .filter((turn) => turn.text);
  if (!turns.length) return '';
  const lines = [];
  let used = 0;
  for (let i = turns.length - 1; i >= 0; i--) {
    const turn = turns[i];
    const fresh = i >= turns.length - 2;
    const said = firstLine(turn.text, fresh ? freshChars : 90);
    const line = `${turn.role}: ${said}`;
    const cost = estimateTokens(line) + 1;
    if (used + cost > budget) break;
    lines.unshift(line);
    used += cost;
  }
  if (!lines.length) {
    const last = turns.at(-1);
    return firstLine(`${last.role}: ${last.text}`, budget * 4);
  }
  const missed = turns.length - lines.length;
  if (missed > 0) lines.unshift(`(… ${missed} earlier turns left out)`);
  return lines.join('\n');
}

export function ledgerPath(values = {}) {
  const root = String(values.QUEUE_REPO || '').trim() || values.AGENT_REPO || '';
  if (!root) return '';
  return join(root, '.gatelane', 'ledger.json');
}

export function emptyLedger() {
  return { ok: true, tasks: [], notes: [], updatedAt: '' };
}

export async function readLedger(values, { read = readFile } = {}) {
  const path = ledgerPath(values);
  if (!path) return emptyLedger();
  try {
    const parsed = JSON.parse(await read(path, 'utf8'));
    return {
      ok: true,
      tasks: Array.isArray(parsed.tasks) ? parsed.tasks.filter((t) => t && typeof t === 'object') : [],
      notes: Array.isArray(parsed.notes) ? parsed.notes.map(String).filter(Boolean) : [],
      updatedAt: String(parsed.updatedAt ?? ''),
    };
  } catch {
    return emptyLedger();
  }
}

export async function writeLedger(values, ledger, { write = writeFile, mkdirImpl = mkdir } = {}) {
  const path = ledgerPath(values);
  if (!path) return { ok: false, error: 'no queue repo to keep the ledger in' };
  const body = {
    tasks: (ledger?.tasks ?? []).slice(0, 8),
    notes: (ledger?.notes ?? []).slice(-6),
    updatedAt: new Date().toISOString(),
  };
  await mkdirImpl(dirname(path), { recursive: true });
  await write(path, `${JSON.stringify(body, null, 2)}\n`);
  return { ok: true, ...body };
}

// What one finished task leaves behind for the next run.
export function ledgerEntry({ task = '', branch = '', gate = '', commit = '', files = [], note = '' } = {}) {
  return {
    task: firstLine(String(task).split('\n')[0], 70),
    branch: String(branch ?? '').trim(),
    gate: gate === true ? 'passed' : gate === false ? 'failed' : '',
    commit: String(commit ?? '').trim().slice(0, 60),
    files: (Array.isArray(files) ? files : []).slice(0, 6).map((f) => String(f).split(': ').pop()),
    note: firstLine(note, 80),
    at: new Date().toISOString(),
  };
}

export async function recordLedger(values, entry, ctx = {}) {
  const before = await readLedger(values, ctx);
  const tasks = [entry, ...before.tasks.filter((t) => !(entry.branch && t.branch === entry.branch))];
  return writeLedger(values, { tasks, notes: before.notes }, ctx).catch(() => ({ ok: false }));
}

export async function addLedgerNote(values, note, ctx = {}) {
  const clean = firstLine(note, 120);
  if (!clean) return { ok: false };
  const before = await readLedger(values, ctx);
  return writeLedger(values, { tasks: before.tasks, notes: [...before.notes, clean] }, ctx).catch(() => ({ ok: false }));
}

// The block that goes into a prompt in place of history: what was done lately,
// on which branch, and how the gate went.
export function ledgerBlock(ledger, { budget = 260 } = {}) {
  const tasks = Array.isArray(ledger?.tasks) ? ledger.tasks : [];
  const notes = Array.isArray(ledger?.notes) ? ledger.notes : [];
  const lines = [];
  let used = 0;
  for (const task of tasks) {
    const bits = [
      task.branch ? `\`${task.branch}\`` : '',
      task.gate ? `gate ${task.gate}` : '',
      task.files?.length ? `${task.files.length} files` : '',
    ]
      .filter(Boolean)
      .join(' · ');
    const line = `- ${firstLine(task.task, 70)}${bits ? ` — ${bits}` : ''}`;
    const cost = estimateTokens(line) + 1;
    if (used + cost > budget) break;
    lines.push(line);
    used += cost;
  }
  for (const note of notes.slice(-3)) {
    const line = `- note: ${firstLine(note, 90)}`;
    const cost = estimateTokens(line) + 1;
    if (used + cost > budget) break;
    lines.push(line);
    used += cost;
  }
  return lines.join('\n');
}

// Told to the agent when savings are on: how to run many tool calls in one go so
// only the answers come back into the context.
export function toolRunnerNote(scriptPath) {
  if (!scriptPath) return '';
  return [
    '# Working across files without filling the context',
    `To read, grep or list many things at once, run \`node ${scriptPath} --script <file>\` with a small JavaScript script. The script gets \`read(path)\`, \`grep(pattern, glob?)\`, \`glob(pattern)\`, \`list(dir)\`, \`store(key, value)\` and \`load(key)\`; it runs outside this conversation and only what it \`return\`s comes back, capped at 4000 bytes. Use it instead of a separate tool call per file, and keep the return value to what you need.`,
  ].join('\n');
}
