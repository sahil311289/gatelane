import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  compactHistory,
  estimateTokens,
  ledgerBlock,
  ledgerEntry,
  readLedger,
  recordLedger,
  rulesDigest,
  tokenSavingsEnabled,
  toolRunnerNote,
} from '../src/efficiency.mjs';
import { runStart } from '../src/runs.mjs';
import { runToolScript, toolBindings } from '../src/toolrun.mjs';

// A rulebook big enough to need the digest: every rule has a bold lead and the
// explanation under it that only matters when the rule is being applied.
const LONG_RULES = [
  '# Rules',
  '',
  ...Array.from({ length: 60 }, (_, i) => `- **Rule ${i}:** Do the thing number ${i}. EXPLANATION_MARKER ${'this sentence is the detail behind the rule and costs tokens every turn. '.repeat(2)}`),
].join('\n') + '\n';

test('the token estimate counts words and splits long words', () => {
  assert.equal(estimateTokens(''), 0);
  assert.ok(estimateTokens('a longer sentence with more words') > estimateTokens('short'));
  assert.ok(estimateTokens('x'.repeat(40)) >= 10, 'long words split about every four characters');
});

test('savings are on by default and off only when asked', () => {
  assert.equal(tokenSavingsEnabled({}), true);
  assert.equal(tokenSavingsEnabled({ TOKEN_SAVINGS: 'on' }), true);
  for (const off of ['off', 'false', '0', 'no', ' OFF ']) {
    assert.equal(tokenSavingsEnabled({ TOKEN_SAVINGS: off }), false, off);
  }
});

test('a short rulebook is sent untouched, a long one as the lead of each rule', () => {
  const short = '# Rules\n- Do the thing.\n';
  assert.equal(rulesDigest(short), short.trim());

  const digest = rulesDigest(LONG_RULES);
  assert.ok(estimateTokens(digest) < estimateTokens(LONG_RULES) / 2, 'the digest is much smaller');
  assert.match(digest, /^# Rules/m, 'headings stay');
  assert.match(digest, /Rule 0: Do the thing number 0/, 'each rule keeps its bold lead');
  assert.match(digest, /Rule 20: Do the thing number 20/);
  assert.doesNotMatch(digest, /EXPLANATION_MARKER/, 'the explanation is dropped');
  assert.match(digest, /\.clinerules — read that file when a rule matters/, 'the agent is told where the rest is');

  const tiny = rulesDigest(LONG_RULES, { budget: 120 });
  assert.ok(estimateTokens(tiny) <= 160, 'a small budget is kept');
  assert.match(tiny, /more rules/, 'dropped rules are counted');
});

test('a long conversation is compacted to the last exchange and one line per older turn', () => {
  const chat = Array.from({ length: 12 }, (_, i) => ({
    role: i % 2 === 0 ? 'user' : 'assistant',
    text: `Turn ${i}: ${'detail '.repeat(12)}end of turn ${i}.`,
  }));
  const packed = compactHistory(chat, { budget: 150 });
  assert.ok(estimateTokens(packed) <= 150 + 6, 'it stays inside the budget');
  assert.match(packed, /Turn 11/, 'the newest turn stays');
  assert.match(packed, /Turn 10/, 'the last exchange stays whole');
  assert.match(packed, /earlier turns left out/);
  assert.ok(packed.indexOf('Turn 10') < packed.indexOf('Turn 11'), 'oldest first');
  assert.equal(compactHistory([]), '');
});

test('the ledger keeps finished work in the queue repo, not in the conversation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-ledger-'));
  const values = { QUEUE_REPO: dir };
  assert.deepEqual((await readLedger(values)).tasks, [], 'no ledger yet is an empty one');

  await recordLedger(values, ledgerEntry({ task: 'Add a health endpoint', branch: 'agent/health', gate: true, files: ['src/a.mjs'], note: 'Gate passed.' }), {});
  await recordLedger(values, ledgerEntry({ task: 'Fix the queue parser', branch: 'agent/parser', gate: false, note: 'Gate failed: 2 tests.' }), {});
  const saved = JSON.parse(await readFile(join(dir, '.gatelane', 'ledger.json'), 'utf8'));
  assert.equal(saved.tasks.length, 2);
  assert.equal((await readLedger(values)).tasks[0].task, 'Fix the queue parser', 'newest first');

  const block = ledgerBlock(await readLedger(values));
  assert.match(block, /`agent\/parser`/);
  assert.match(block, /gate failed/);
  assert.match(block, /`agent\/health`/);

  await writeFile(join(dir, '.gatelane', 'ledger.json'), 'not json');
  assert.deepEqual((await readLedger(values)).tasks, [], 'a corrupt ledger is ignored');
});

test('the tool runner reads, greps and lists inside the repo and keeps state in a store', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-tool-'));
  await mkdir(join(dir, 'src'), { recursive: true });
  await writeFile(join(dir, 'src', 'a.mjs'), 'export function alpha() {}\n// TODO: beta\n');
  await writeFile(join(dir, 'README.md'), '# Sample\n');

  const tools = toolBindings({ cwd: dir });
  assert.match(tools.read('src/a.mjs'), /alpha/);
  assert.deepEqual(tools.glob('src/*.mjs'), ['src/a.mjs']);
  assert.deepEqual(tools.list('src'), ['a.mjs']);
  assert.match(tools.grep('TODO', '**/*.mjs')[0], /src\/a\.mjs:2: \/\/ TODO: beta/);
  assert.throws(() => tools.read('../package.json'), /outside the repository/);

  const stored = runToolScript("store('found', [1, 2]); return load('found').length;", { cwd: dir });
  assert.equal(stored.output, '2');
  const later = runToolScript("return load('found').length;", { cwd: dir });
  assert.equal(later.output, '2', 'the store survives between calls');

  const big = runToolScript("return 'x'.repeat(5000);", { cwd: dir, maxBytes: 100 });
  assert.equal(big.truncated, true);
  assert.ok(big.output.length < 140, 'the return value is capped');

  const loose = runToolScript('return typeof process + typeof require;', { cwd: dir });
  assert.equal(loose.output, 'undefinedundefined', 'no process and no require in the sandbox');

  const loop = runToolScript('while (true) {}', { cwd: dir, timeoutMs: 50 });
  assert.equal(loop.ok, false, 'a runaway script is stopped');

  const broken = runToolScript('return nope.nope;', { cwd: dir });
  assert.equal(broken.ok, false);
  assert.match(broken.error, /nope/);

  assert.match(toolRunnerNote('/path/toolrun.mjs'), /node \/path\/toolrun\.mjs --script/);
  assert.equal(toolRunnerNote(''), '');
});

const DAY = new Date('2026-12-12T10:00:00Z');

async function workspace(rules, task = 'A0 — Do the thing') {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-lean-'));
  const lines = [
    '# Tasks',
    '',
    '### Approved for Execution',
    '',
    `1. ${task}`,
    '',
    '### In Progress',
    '',
    '_Empty._',
    '',
    '### Done',
    '',
    '### Backlog',
    '',
  ];
  await writeFile(join(dir, 'QUEUE.md'), lines.join('\n'));
  if (rules) await writeFile(join(dir, '.clinerules'), rules);
  return dir;
}

function ctxFor(dir, { values = {}, ran = [] } = {}) {
  return {
    values: {
      AGENT_CLI: 'cline',
      QUEUE_REPO: dir,
      QUEUE_FILE: 'QUEUE.md',
      AGENT_REPO: dir,
      GATE_COMMAND: 'true',
      BRANCH_PREFIX: 'agent/',
      MODEL_ORDER: 'local',
      LOCAL_LLM_BASE_URL: 'http://127.0.0.1:10100/inference',
      ...values,
    },
    state: {},
    now: DAY,
    log() {},
    syncRepos: async () => ({ repos: [] }),
    git: null,
    runCline: async ({ args }) => {
      ran.push(args);
      return { ok: true, output: 'did the work', exitCode: 0 };
    },
    runGate: async () => ({ ok: true, output: 'ok' }),
  };
}

test('a task prompt carries the rule digest and working state only when savings are on', async () => {
  const ran = [];
  const fullDir = await workspace(LONG_RULES);
  await runStart({ ctx: ctxFor(fullDir, { values: { TOKEN_SAVINGS: 'off' }, ran }), target: 'next' });
  const fullPrompt = ran[0].at(-1);

  const leanRan = [];
  const leanDir = await workspace(LONG_RULES);
  await runStart({ ctx: ctxFor(leanDir, { values: { TOKEN_SAVINGS: 'on' }, ran: leanRan }), target: 'next' });
  const leanPrompt = leanRan[0].at(-1);

  assert.match(fullPrompt, /EXPLANATION_MARKER/, 'savings off: the whole rulebook');
  assert.doesNotMatch(fullPrompt, /toolrun\.mjs --script/, 'savings off: no tool runner note');
  assert.doesNotMatch(fullPrompt, /# Working state/);

  assert.doesNotMatch(leanPrompt, /EXPLANATION_MARKER/, 'savings on: the rule lead only');
  assert.match(leanPrompt, /\.clinerules — read that file when a rule matters/);
  assert.match(leanPrompt, /toolrun\.mjs --script/, 'savings on: told about the batched runner');
  assert.ok(
    estimateTokens(leanPrompt) < estimateTokens(fullPrompt),
    `the lean prompt is smaller (${estimateTokens(leanPrompt)} vs ${estimateTokens(fullPrompt)})`,
  );

  const ledger = JSON.parse(await readFile(join(leanDir, '.gatelane', 'ledger.json'), 'utf8'));
  assert.equal(ledger.tasks.length, 1, 'the run left its state in the ledger');
  assert.equal(ledger.tasks[0].task, 'A0 — Do the thing');
  assert.equal(ledger.tasks[0].gate, 'passed');
  await assert.rejects(readFile(join(fullDir, '.gatelane', 'ledger.json'), 'utf8'), 'savings off writes no ledger');

  // The next run reads that ledger back into its prompt instead of asking again.
  const nextDir = await workspace(LONG_RULES, 'A1 — Do the next thing');
  await mkdir(join(nextDir, '.gatelane'), { recursive: true });
  await writeFile(join(nextDir, '.gatelane', 'ledger.json'), JSON.stringify(ledger));
  const secondRan = [];
  await runStart({ ctx: ctxFor(nextDir, { values: { TOKEN_SAVINGS: 'on' }, ran: secondRan }), target: 'next' });
  const secondPrompt = secondRan[0].at(-1);
  assert.match(secondPrompt, /# Working state/, 'the next run gets the working state block');
  assert.match(secondPrompt, /Do the thing/, 'and it names the last finished task');
  assert.match(secondPrompt, /agent\//, 'with its branch');
});
