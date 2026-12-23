import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ensureHarness, harnessDirFor, parseFrontmatter, renderHarness } from '../src/harness.mjs';
import { readRules, readRulesWithSource, runOneOff, runStart } from '../src/runs.mjs';

async function harnessTree() {
  const repo = await mkdtemp(join(tmpdir(), 'gatelane-harness-'));
  const dir = join(repo, '.gatelane', 'harness');
  await mkdir(join(dir, 'skills', 'triage'), { recursive: true });
  await mkdir(join(dir, 'skills', 'baseline'), { recursive: true });
  await mkdir(join(dir, 'sub_agents', 'reviewer'), { recursive: true });
  await mkdir(join(dir, 'tool_descriptions'), { recursive: true });
  await mkdir(join(dir, 'scripts'), { recursive: true });
  await mkdir(join(dir, 'plugin'), { recursive: true });
  await writeFile(join(dir, 'systemprompt.md'), '# System\nBe brief and test before saying done.\n');
  await writeFile(join(dir, 'guardrails.md'), '<!-- c6 guardrails. EMPTY in v0. -->\n');
  await writeFile(join(dir, 'LongTermMEMORY.md'), 'The gate command is authoritative.\n');
  await writeFile(
    join(dir, 'tool_descriptions', 'tool_guidance.md'),
    'Read files before editing them.\n',
  );
  await writeFile(
    join(dir, 'skills', 'triage', 'SKILL.md'),
    '---\nname: triage\ndescription: Find the first failing test and fix it.\nmode: primary\n---\n\nFull workflow.\n',
  );
  await writeFile(
    join(dir, 'skills', 'baseline', 'SKILL.md'),
    '<!-- placeholder -->\n',
  );
  await writeFile(
    join(dir, 'sub_agents', 'reviewer', 'AGENT.md'),
    '---\nmode: subagent\ndescription: Reviews a diff for regressions.\n---\n\nReview steps.\n',
  );
  await writeFile(join(dir, 'scripts', 'check.py'), 'print("ok")\n');
  await writeFile(join(dir, 'plugin', 'hook.ts'), 'export default {};\n');
  return { repo, dir };
}

test('frontmatter picks up name and description, and leaves plain text alone', () => {
  const parsed = parseFrontmatter('---\nname: triage\ndescription: "Fix the first failing test."\n---\nbody\n');
  assert.equal(parsed.attrs.name, 'triage');
  assert.equal(parsed.attrs.description, 'Fix the first failing test.');
  assert.equal(parsed.body.trim(), 'body');
  assert.deepEqual(parseFrontmatter('plain').attrs, {});
});

test('a harness2 tree renders its always-on files and lists its components by path', async () => {
  const { dir } = await harnessTree();
  const text = await renderHarness(dir);
  assert.match(text, /^# Harness \(\.gatelane\/harness\)/);
  assert.match(text, /## System prompt\n# System\nBe brief and test before saying done\./);
  assert.doesNotMatch(text, /## Guardrails/, 'comment-only components are empty');
  assert.match(text, /## Long-term memory\nThe gate command is authoritative\./);
  assert.match(text, /## Tool guidance\nRead files before editing them\./);
  assert.match(
    text,
    /## Skills\n- \*\*triage:\*\* Read `.*skills\/triage\/SKILL\.md` when the situation matches — Find the first failing test and fix it\./,
  );
  assert.doesNotMatch(text, /baseline/, 'a placeholder skill is not listed');
  assert.match(text, /## Subagents\n- \*\*reviewer:\*\* Read `.*sub_agents\/reviewer\/AGENT\.md`/);
  assert.match(text, /## Scripts\n- \*\*check\.py:\*\* Run `python3 .*scripts\/check\.py`/);
  assert.doesNotMatch(text, /hook\.ts/, 'OpenCode-only plugins are not offered to Cline or Hermes');
});

test('ensureHarness writes the starter layout once and never overwrites edits', async () => {
  const repo = await mkdtemp(join(tmpdir(), 'gatelane-harness-starter-'));
  const dir = join(repo, '.gatelane', 'harness');
  const first = await ensureHarness(dir);
  assert.equal(first.ok, true);
  assert.equal(first.dir, dir);
  for (const rel of [
    'systemprompt.md',
    'guardrails.md',
    'LongTermMEMORY.md',
    'tool_descriptions/tool_guidance.md',
    'skills/README.md',
    'sub_agents/README.md',
    'scripts/README.md',
  ]) {
    assert.ok(first.created.includes(rel), `created ${rel}`);
  }
  assert.equal(await renderHarness(dir), '', 'starter placeholders add no prompt text');

  await writeFile(join(dir, 'systemprompt.md'), 'Keep secrets out of logs.\n');
  const second = await ensureHarness(dir);
  assert.equal(second.ok, true);
  assert.deepEqual(second.created, [], 'an existing harness is left alone');
  assert.match(await renderHarness(dir), /Keep secrets out of logs\./);
  assert.equal(
    await readFile(join(dir, 'systemprompt.md'), 'utf8'),
    'Keep secrets out of logs.\n',
  );

  const failed = await ensureHarness('');
  assert.equal(failed.ok, false);
});

test('no harness directory renders nothing, and baseline comments render nothing', async () => {
  const repo = await mkdtemp(join(tmpdir(), 'gatelane-harness-empty-'));
  assert.equal(await renderHarness(join(repo, '.gatelane', 'harness')), '');
  const dir = join(repo, '.gatelane', 'harness');
  await mkdir(join(dir, 'tool_descriptions'), { recursive: true });
  await writeFile(join(dir, 'systemprompt.md'), '<!-- c1 system prompt. EMPTY in v0. -->\n');
  await writeFile(join(dir, 'tool_descriptions', 'tool_guidance.md'), '<!-- c4 tool guidance. -->\n');
  assert.equal(await renderHarness(dir), '');
});

test('the harness lives in the queue repo and follows the repo rules in the rules block', async () => {
  const { repo, dir } = await harnessTree();
  const work = await mkdtemp(join(tmpdir(), 'gatelane-harness-work-'));
  await writeFile(join(work, '.clinerules'), 'Never commit to main.');
  const values = { AGENT_CLI: 'cline', QUEUE_REPO: repo, AGENT_REPO: work };
  assert.equal(harnessDirFor(values), dir);

  const rules = await readRules(values, {});
  assert.ok(rules.indexOf('Never commit to main.') < rules.indexOf('# Harness (.gatelane/harness)'));
  assert.match(rules, /Be brief and test before saying done\./);

  const book = await readRulesWithSource(values, {});
  assert.equal(book.where, '.clinerules and .gatelane/harness');

  const plain = await mkdtemp(join(tmpdir(), 'gatelane-harness-plain-'));
  await writeFile(join(plain, '.clinerules'), 'Only repo rules.');
  const plainBook = await readRulesWithSource({ AGENT_CLI: 'cline', QUEUE_REPO: plain, AGENT_REPO: plain }, {});
  assert.equal(plainBook.text, '# .clinerules\nOnly repo rules.');
  assert.equal(plainBook.where, '.clinerules');
});

test('a task prompt carries the harness, and a digest points back at it', async () => {
  async function workspace(harnessText) {
    const dir = await mkdtemp(join(tmpdir(), 'gatelane-harness-task-'));
    await writeFile(
      join(dir, 'QUEUE.md'),
      ['# Tasks', '', '### Approved for Execution', '', '1. Add a health endpoint', '', '### In Progress', '', '_Empty._', '', '### Done', '', '### Backlog', ''].join('\n'),
    );
    const harness = join(dir, '.gatelane', 'harness');
    await mkdir(harness, { recursive: true });
    await writeFile(join(harness, 'systemprompt.md'), harnessText);
    return dir;
  }
  const ran = [];
  const ctxFor = (dir) => ({
    values: {
      AGENT_CLI: 'cline',
      QUEUE_REPO: dir,
      QUEUE_FILE: 'QUEUE.md',
      AGENT_REPO: dir,
      GATE_COMMAND: 'true',
      BRANCH_PREFIX: 'agent/',
      MODEL_ORDER: 'local',
      LOCAL_LLM_BASE_URL: 'http://127.0.0.1:10100/inference',
      TOKEN_SAVINGS: 'off',
    },
    state: {},
    log() {},
    syncRepos: async () => ({ repos: [] }),
    git: null,
    runCline: async ({ args }) => {
      ran.push(args);
      return { ok: true, output: 'did the work', exitCode: 0 };
    },
    runGate: async () => ({ ok: true, output: 'ok' }),
  });
  const dir = await workspace('HARNESS_MARKER keep the change small.');
  await runStart({ ctx: ctxFor(dir), target: 'next' });
  assert.match(ran[0].at(-1), /# Harness \(\.gatelane\/harness\)\n\n## System prompt\nHARNESS_MARKER/);

  const longText = [
    '# Rules',
    ...Array.from(
      { length: 60 },
      (_, i) => `- **Harness rule ${i}:** Do the thing number ${i}. EXPLANATION_MARKER ${'detail behind the rule costs tokens. '.repeat(2)}`,
    ),
  ].join('\n');
  const longRan = [];
  const longDir = await workspace(longText);
  const longCtx = ctxFor(longDir);
  longCtx.values.TOKEN_SAVINGS = 'on';
  longCtx.runCline = async ({ args }) => {
    longRan.push(args);
    return { ok: true, output: 'did the work', exitCode: 0 };
  };
  await runStart({ ctx: longCtx, target: 'next' });
  const lean = longRan[0].at(-1);
  assert.doesNotMatch(lean, /EXPLANATION_MARKER/);
  assert.match(lean, /Harness rule 0: Do the thing number 0/);
  assert.match(lean, /\.clinerules and \.gatelane\/harness — read that file when a rule matters/);
});

test('hermes chat carries the harness in its system prompt', async () => {
  const { repo } = await harnessTree();
  await mkdir(join(repo, '.git'));
  const seen = [];
  const ctx = {
    values: {
      AGENT_CLI: 'hermes',
      AGENT_REPO: repo,
      QUEUE_REPO: repo,
      TELEGRAM_CHAT_ID: '42',
      OPENROUTER_CODING_MODEL: 'deepseek/deepseek-v4.1-flash-1214',
      KEEP_GOING_NUDGES: '0',
      TOKEN_SAVINGS: 'off',
    },
    state: {},
    telegram: null,
    log: () => {},
    runCline: async (payload) => {
      seen.push(payload);
      return { ok: true, exitCode: 0, output: JSON.stringify({ type: 'text', text: 'ok' }) };
    },
  };
  await (await runOneOff({ ctx, text: 'what are the rules?' })).follow();
  const prompt = seen[0].args.at(-1);
  assert.match(prompt, /# Harness \(\.gatelane\/harness\)/);
  assert.match(prompt, /Be brief and test before saying done\./);
});
