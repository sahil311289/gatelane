// Counts the tokens the harness feeds a model with TOKEN_SAVINGS=off and with it
// on, over the same fixed workload: a batch of task prompts, a chat handoff, and
// one file survey where the agent reads a dozen files and greps for a few
// patterns. Estimates are cl100k-style (efficiency.mjs), so the two sides are
// directly comparable. `node src/tokenbench.mjs [--repo <path>] [--tasks 30]`.

import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildPrompt } from './cline.mjs';
import { compactHistory, estimateTokens, ledgerBlock, ledgerEntry, rulesDigest, toolRunnerNote } from './efficiency.mjs';
import { runToolScript } from './toolrun.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SAMPLE_RULES = `# Rules
- **Every task:** run the tests before asking for review.
- **Keep changes small.** Change only the lines the request names.
- Commit on a feature branch and never to main.
`;

function findRules(repo) {
  let dir = resolve(repo);
  for (let depth = 0; depth < 6; depth++) {
    const candidate = join(dir, '.clinerules');
    if (existsSync(candidate)) return { path: candidate, text: readFileSync(candidate, 'utf8') };
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return { path: '(built-in sample)', text: SAMPLE_RULES };
}

function taskTexts(repo, count) {
  const fallback = ['Add a health endpoint', 'Fix the queue parser on empty lines', 'Document the wizard', 'Speed up the dashboard'];
  let list = fallback;
  for (const name of ['QUEUE.md', 'README.md']) {
    const path = join(repo, name);
    if (!existsSync(path)) continue;
    const found = readFileSync(path, 'utf8')
      .split('\n')
      .map((line) => line.match(/^\s*\d+\.\s+(.+)$/)?.[1]?.trim())
      .filter(Boolean);
    if (found.length) {
      list = found;
      break;
    }
  }
  return Array.from({ length: count }, (_, i) => list[i % list.length]);
}

function sourceFiles(repo, limit = 12) {
  const root = ['src', 'bridge/src'].map((rel) => join(repo, rel)).find((candidate) => existsSync(candidate)) ?? repo;
  const dir = root;
  const files = [];
  for (const name of readdirSync(dir)) {
    if (!/\.(mjs|js|md|json)$/.test(name)) continue;
    files.push(join(dir, name));
    if (files.length >= limit) break;
  }
  return files;
}

// The agent's own loop: every tool call re-sends the whole context so far, and
// the answer stays in it. `outs` is the token count of each tool result in order.
const TOOL_CALL_TOKENS = 30;
export function simulateToolLoop({ promptTokens, outs = [], capTokens = 100_000 }) {
  let context = promptTokens;
  let total = 0;
  for (const out of outs) {
    total += context + TOOL_CALL_TOKENS;
    // The harness compacts once the context crosses the cap, so nothing above it
    // is paid for twice.
    context = Math.min(capTokens, context + TOOL_CALL_TOKENS + out);
  }
  return { total, finalContext: context };
}

// Same survey of the repo in both modes: the files and the greps are real, only
// how they reach the model differs.
function survey(repo, files, patterns) {
  const rels = files.map((file) => file.slice(resolve(repo).length + 1));
  const baselineOuts = [];
  const texts = [];
  for (const rel of rels) {
    const text = readFileSync(join(repo, rel), 'utf8');
    texts.push(text);
    baselineOuts.push(estimateTokens(text));
  }
  for (const pattern of patterns) {
    const rx = new RegExp(pattern);
    const hits = [];
    texts.forEach((text, i) => {
      text.split('\n').forEach((line, n) => {
        if (hits.length < 40 && rx.test(line)) hits.push(`${rels[i]}:${n + 1}: ${line.trim().slice(0, 160)}`);
      });
    });
    baselineOuts.push(estimateTokens(hits.join('\n')));
  }
  // With the batched runner, one script reads the same files, keeps their
  // exported signatures and the first few hits of each grep, and returns that.
  const script = [
    'const files = ' + JSON.stringify(rels) + ';',
    'const wanted = (line) => [\"export \", \"async function \", \"function \", \"test(\"].some((lead) => line.startsWith(lead));',
    'const out = [];',
    'for (const file of files) {',
    '  const lines = read(file).split("\n").filter((l) => wanted.test(l.trim())).slice(0, 8);',
    '  out.push(file + ": " + lines.length + " signatures\n" + lines.join("\n"));',
    '}',
    'for (const pattern of ' + JSON.stringify(patterns) + ') {',
    '  out.push(pattern + ": " + grep(pattern).slice(0, 6).join("\n"));',
    '}',
    'return out.join("\n");',
  ].join('\n');
  const ran = runToolScript(script, { cwd: repo, storeFile: join(repo, '.gatelane', 'toolstore.json') });
  const resultTokens = ran.ok ? estimateTokens(ran.output) : 0;
  return {
    baselineOuts,
    scriptTokens: estimateTokens(script),
    resultTokens,
    ran,
  };
}

export async function runBenchmark({ repo = join(HERE, '..'), tasks = 30, chatTurns = 20 } = {}) {
  const target = resolve(repo);
  const rules = findRules(target);
  const titles = taskTexts(target, tasks);
  const parties = {
    queueFile: 'QUEUE.md',
    branch: 'agent/sample',
    gateCommand: 'npm test',
    evidenceDir: '.evidence/agent/sample',
    repos: [target],
    picked: true,
  };
  // A ledger as the last few runs would have left it.
  const ledger = {
    tasks: titles.slice(0, 6).map((task) => ledgerEntry({ task, branch: 'agent/sample', gate: true, files: ['src/a.mjs', 'src/b.mjs'] })),
    notes: [],
  };
  let fullPrompt = 0;
  let leanPrompt = 0;
  for (const task of titles) {
    fullPrompt += estimateTokens(buildPrompt({ ...parties, task, rules: rules.text }));
    leanPrompt += estimateTokens(buildPrompt({
      ...parties,
      task,
      rules: rulesDigest(rules.text),
      workingState: ledgerBlock(ledger),
      toolNote: toolRunnerNote(join(HERE, 'toolrun.mjs')),
    }));
  }
  // Chat: a rotation handoff after a long conversation.
  const chat = Array.from({ length: chatTurns }, (_, i) => ({
    role: i % 2 === 0 ? 'user' : 'assistant',
    text: i % 2 === 0
      ? `Please look at item ${i / 2 + 1} in the queue: the handler is doing the work inline and the test only covers the happy path. Move it into its own module, keep the existing behaviour for an empty queue, add a test for the missing-file case, and tell me which branch it landed on when you are done.`
      : `Done: moved the handler into its own module, the empty-queue case behaves as before, and the new test covers a missing file. Gate passed, committed on the feature branch and pushed it, the run log is attached, and I left the evidence folder with the two screenshots from the before and after run.`,
  }));
  const rawHandoff = chat.slice(-4).map((t) => `${t.role === 'assistant' ? 'You' : 'User'}: ${t.text.slice(0, 400)}`).join('\n');
  const chatFull = estimateTokens(rawHandoff);
  const chatLean = estimateTokens(compactHistory(chat, { budget: 220 }));
  // The agent's file survey and greps, before it edits.
  const files = sourceFiles(target, 8);
  const patterns = ['export function', 'await ', 'TODO'];
  const surveyed = survey(target, files, patterns);
  const fileFull = simulateToolLoop({ promptTokens: fullPrompt / tasks, outs: surveyed.baselineOuts });
  const fileLean = simulateToolLoop({ promptTokens: leanPrompt / tasks, outs: [surveyed.scriptTokens + surveyed.resultTokens] });
  const rows = [
    { label: `task prompts (${tasks})`, without: Math.round(fullPrompt), with: Math.round(leanPrompt) },
    { label: `chat handoff (${chatTurns} turns)`, without: chatFull, with: chatLean },
    { label: `file survey (${files.length} reads, ${patterns.length} greps)`, without: Math.round(fileFull.total), with: Math.round(fileLean.total) },
  ];
  const totals = rows.reduce(
    (acc, row) => ({ without: acc.without + row.without, with: acc.with + row.with }),
    { without: 0, with: 0 },
  );
  totals.savedPct = totals.without ? Math.round((1 - totals.with / totals.without) * 100) : 0;
  return { ok: true, repo: target, rules: rules.path, rows, totals };
}

function report(result) {
  const pad = (s, n) => String(s).padEnd(n);
  const num = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const lines = [
    `Token estimate (cl100k-style) · repo ${result.repo} · rules ${result.rules}`,
    '',
    `${pad('workload', 42)}${pad('without', 12)}${pad('with', 12)}saved`,
  ];
  const pctLabel = (p) => `${p >= 0 ? '-' : '+'}${Math.abs(p)}%`;
  for (const row of result.rows) {
    const pct = row.without ? Math.round((1 - row.with / row.without) * 100) : 0;
    lines.push(`${pad(row.label, 42)}${pad(num(row.without), 12)}${pad(num(row.with), 12)}${pctLabel(pct)}`);
  }
  lines.push(`${pad('TOTAL', 42)}${pad(num(result.totals.without), 12)}${pad(num(result.totals.with), 12)}${pctLabel(result.totals.savedPct)}`);
  lines.push('', 'Estimates are token counts, not a live provider bill. The survey side counts the');
  lines.push('whole file text kept in context per read (without) against the filtered digest the');
  lines.push('batched script returns (with).');
  return lines.join('\n');
}

function cliArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (!key.startsWith('--')) continue;
    args[key.slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : 'true';
  }
  return args;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = cliArgs(process.argv.slice(2));
  const result = await runBenchmark({
    repo: args.repo || join(HERE, '..'),
    tasks: Number(args.tasks) || 30,
    chatTurns: Number(args['chat-turns']) || 20,
  });
  process.stdout.write(`${report(result)}\n`);
}
