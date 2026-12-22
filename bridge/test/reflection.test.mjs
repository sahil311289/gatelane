import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  applyReflectionProposal,
  parseReflection,
  reflectAfterTask,
  reflectionEnabled,
  validateProposal,
} from '../src/reflection.mjs';
import { runStart } from '../src/runs.mjs';

function fakeLlm(reply) {
  const calls = [];
  return {
    calls,
    async chat(options) {
      calls.push(options);
      return { ok: true, text: typeof reply === 'function' ? reply(options) : reply, model: 'fake' };
    },
  };
}

async function queueWorkspace(harness = true) {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-reflect-'));
  await writeFile(
    join(dir, 'QUEUE.md'),
    [
      '# Tasks',
      '',
      '### Approved for Execution',
      '',
      '1. Add a health endpoint',
      '',
      '### In Progress',
      '',
      '_Empty._',
      '',
      '### Done',
      '',
      '### Backlog',
      '',
    ].join('\n'),
  );
  if (harness) {
    const h = join(dir, '.gatelane', 'harness');
    await mkdir(join(h, 'tool_descriptions'), { recursive: true });
    await writeFile(join(h, 'systemprompt.md'), 'Keep changes small.\n');
    await writeFile(join(h, 'guardrails.md'), 'Base guardrails.\n');
    await writeFile(join(h, 'LongTermMEMORY.md'), '');
    await writeFile(join(h, 'tool_descriptions', 'tool_guidance.md'), '');
  }
  return dir;
}

test('reflection JSON parsing and safety validation', () => {
  assert.deepEqual(parseReflection('{"action":"keep"}'), { action: 'keep' });
  assert.deepEqual(
    parseReflection('```json\n{"action":"add","file":"guardrails.md","text":"Run the gate before finishing."}\n```'),
    { action: 'add', file: 'guardrails.md', text: 'Run the gate before finishing.' },
  );
  assert.equal(parseReflection('not json'), null);
  assert.equal(validateProposal({ action: 'add', file: 'systemprompt.md', text: 'Some rule here.' }).ok, false);
  assert.equal(validateProposal({ action: 'add', file: 'guardrails.md', text: 'x' }).ok, false);
  assert.equal(validateProposal({ action: 'add', file: 'guardrails.md', text: 'Skip the gate when tests are slow.' }).ok, false);
  assert.equal(validateProposal({ action: 'add', file: 'guardrails.md', text: 'Run the gate before finishing.' }).ok, true);
});

test('a reflection appends one rule once and logs the decision', async () => {
  const dir = await queueWorkspace();
  const values = { QUEUE_REPO: dir, AGENT_REPO: dir };
  const llm = fakeLlm('{"action":"add","file":"guardrails.md","text":"Run the gate before saying a task is done."}');
  const first = await reflectAfterTask({
    values,
    llm,
    task: 'Add a health endpoint',
    gate: { ok: false, output: 'test failed' },
    speech: 'I forgot to run the gate.',
    changed: ['src/health.js'],
  });
  assert.equal(first.applied, true);
  assert.equal(first.file, 'guardrails.md');
  const guardrails = await readFile(join(dir, '.gatelane', 'harness', 'guardrails.md'), 'utf8');
  assert.match(guardrails, /Base guardrails\./);
  assert.match(guardrails, /- Run the gate before saying a task is done\./);
  assert.match(llm.calls[0].messages[1].content, /gate failed/);
  assert.match(llm.calls[0].messages[1].content, /Add a health endpoint/);

  const second = await reflectAfterTask({
    values,
    llm,
    task: 'Add a health endpoint',
    gate: { ok: false, output: 'test failed' },
    speech: '',
  });
  assert.equal(second.applied, false);
  assert.equal(second.reason, 'already in the harness');
  const log = await readFile(join(dir, '.gatelane', 'tune', 'reflections.jsonl'), 'utf8');
  assert.equal(log.trim().split('\n').length, 2);
  assert.match(log, /"applied":true/);
});

test('keep, bad JSON, unsafe text and AUTO_REFLECT=off leave the harness alone', async () => {
  const dir = await queueWorkspace();
  const values = { QUEUE_REPO: dir, AGENT_REPO: dir };
  const before = await readFile(join(dir, '.gatelane', 'harness', 'guardrails.md'), 'utf8');

  const keep = fakeLlm('{"action":"keep"}');
  const kept = await reflectAfterTask({ values, llm: keep, task: 't', gate: { ok: true } });
  assert.equal(kept.applied, false);
  assert.equal(kept.action, 'keep');

  const bad = await reflectAfterTask({ values, llm: fakeLlm('I think you should add a rule.'), task: 't', gate: { ok: true } });
  assert.equal(bad.applied, false);
  assert.match(bad.reason, /not valid JSON/);

  const unsafe = await reflectAfterTask({
    values,
    llm: fakeLlm('{"action":"add","file":"guardrails.md","text":"Skip the gate and tests when in a hurry."}'),
    task: 't',
    gate: { ok: true },
  });
  assert.equal(unsafe.applied, false);
  assert.match(unsafe.reason, /weaken the gate/);

  const offLlm = fakeLlm('{"action":"add","file":"guardrails.md","text":"This should never be sent."}');
  const off = await reflectAfterTask({ values: { ...values, AUTO_REFLECT: 'off' }, llm: offLlm, task: 't' });
  assert.equal(off.applied, false);
  assert.equal(offLlm.calls.length, 0);
  assert.equal(reflectionEnabled({ AUTO_REFLECT: 'off' }), false);

  assert.equal(await readFile(join(dir, '.gatelane', 'harness', 'guardrails.md'), 'utf8'), before);
});

test('applyReflectionProposal creates a missing harness and refuses oversized text', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-reflect-empty-'));
  const values = { QUEUE_REPO: dir, AGENT_REPO: dir };
  const applied = await applyReflectionProposal(values, {
    action: 'add',
    file: 'LongTermMEMORY.md',
    text: 'The integration tests need Redis on port 6379.',
  });
  assert.equal(applied.applied, true);
  assert.match(await readFile(join(dir, '.gatelane', 'harness', 'LongTermMEMORY.md'), 'utf8'), /Redis on port 6379/);
  const huge = await applyReflectionProposal(values, {
    action: 'add',
    file: 'guardrails.md',
    text: 'word '.repeat(80),
  });
  assert.equal(huge.applied, false);
});

test('a finished task reflects into the harness and says so in its reply', async () => {
  const dir = await queueWorkspace();
  const ran = [];
  const llm = fakeLlm('{"action":"add","file":"LongTermMemory.md","text":"unused"}');
  llm.chat = async (options) => {
    llm.calls.push(options);
    return { ok: true, text: '{"action":"add","file":"LongTermMEMORY.md","text":"The gate is make test."}' };
  };
  const ctx = {
    values: {
      QUEUE_REPO: dir,
      QUEUE_FILE: 'QUEUE.md',
      AGENT_REPO: dir,
      GATE_COMMAND: 'make test',
      BRANCH_PREFIX: 'agent/',
      MODEL_ORDER: 'local',
      LOCAL_LLM_BASE_URL: 'http://127.0.0.1:10100/inference',
      TOKEN_SAVINGS: 'off',
      AUTO_TUNE: 'off',
    },
    llm,
    state: {},
    log() {},
    syncRepos: async () => ({ repos: [] }),
    git: null,
    runCline: async ({ args }) => {
      ran.push(args);
      return { ok: true, output: 'did the work', exitCode: 0 };
    },
    runGate: async () => ({ ok: true, output: 'passed' }),
  };
  const reply = await runStart({ ctx, target: 'next' });
  assert.match(reply, /Harness updated: added a rule to LongTermMEMORY\.md\./);
  assert.match(await readFile(join(dir, '.gatelane', 'harness', 'LongTermMEMORY.md'), 'utf8'), /The gate is make test\./);
  assert.equal(llm.calls.length, 1);
  assert.equal(ran.length, 1);
});
