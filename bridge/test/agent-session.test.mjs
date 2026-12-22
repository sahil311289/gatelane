import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chmod, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { buildSessionArgs, buildTrajectory, runSession } from '../src/agent-session.mjs';

async function workspace({ backend = 'cline' } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'gatelane-session-'));
  const repo = join(root, 'repo');
  const queue = join(root, 'queue');
  await mkdir(join(queue, '.gatelane', 'harness'), { recursive: true });
  await mkdir(repo, { recursive: true });
  await writeFile(join(repo, '.clinerules'), 'RULE_MARKER never commit to main.\n');
  await writeFile(join(queue, '.gatelane', 'harness', 'systemprompt.md'), 'HARNESS_MARKER keep it small.\n');
  const script = join(root, 'fake-agent.sh');
  await writeFile(
    script,
    [
      '#!/bin/sh',
      'for last; do :; done',
      'printf "%s" "$last" > "$PWD/seen-prompt.txt"',
      ': > agent-output.txt',
      'echo \'{"type":"agent_event","event":{"type":"tool","toolName":"write_file"}}\'',
      'echo \'{"type":"agent_event","event":{"type":"content_end","contentType":"text","text":"created agent-output.txt"}}\'',
    ].join('\n') + '\n',
  );
  await chmod(script, 0o755);
  const envPath = join(root, '.env');
  await writeFile(
    envPath,
    [
      `AGENT_CLI=${backend}`,
      `CLINE_COMMAND=${script}`,
      `HERMES_COMMAND=${script}`,
      'CLINE_MODEL=test/model',
      'CLINE_PROVIDER=test',
      'TASK_TIMEOUT_MINUTES=1',
      '',
    ].join('\n'),
  );
  const task = join(root, 'task.md');
  await writeFile(task, 'Create agent-output.txt.\n');
  return { root, repo, queue, envPath, task, script };
}

test('a task session builds the Gatelane prompt with rules, harness and gate', async () => {
  const { root, repo, queue, envPath, task } = await workspace();
  const result = await runSession({
    envPath,
    mode: 'task',
    promptFile: task,
    cwd: repo,
    queueRepo: queue,
    gate: 'test -f agent-output.txt',
    timeoutMinutes: 1,
    outputFile: join(root, 'agent.log'),
    trajectoryFile: join(root, 'trajectory.md'),
  });
  assert.equal(result.ok, true);
  assert.equal(result.speech, 'created agent-output.txt');
  const prompt = await readFile(join(repo, 'seen-prompt.txt'), 'utf8');
  assert.match(prompt, /RULE_MARKER never commit to main\./);
  assert.match(prompt, /# Harness \(\.gatelane\/harness\)\n\n## System prompt\nHARNESS_MARKER keep it small\./);
  assert.match(prompt, /test -f agent-output\.txt/);
  const trajectory = await readFile(join(root, 'trajectory.md'), 'utf8');
  assert.match(trajectory, /\[ACTION\] write_file/);
  assert.match(trajectory, /\[ASSISTANT\] created agent-output\.txt/);
  assert.match(await readFile(join(root, 'agent.log'), 'utf8'), /content_end/);
});

test('a raw session sends only the mission prompt', async () => {
  const { root, repo, queue, envPath } = await workspace();
  const mission = join(root, 'mission.md');
  await writeFile(mission, 'MISSION_ONLY edit context/harness/guardrails.md\n');
  const result = await runSession({
    envPath,
    mode: 'raw',
    promptFile: mission,
    cwd: repo,
    queueRepo: queue,
    timeoutMinutes: 1,
  });
  assert.equal(result.ok, true);
  const prompt = await readFile(join(repo, 'seen-prompt.txt'), 'utf8');
  assert.equal(prompt.trim(), 'MISSION_ONLY edit context/harness/guardrails.md');
});

test('session args switch between Cline and Hermes and Hermes passes the API key through', () => {
  const base = {
    CLINE_MODEL: 'deepseek/deepseek-v4.1-flash-1214',
    OPENROUTER_API_KEY: '«redacted:sk-…»',
    MODEL_ORDER: 'openrouter',
    REASONING_EFFORT: 'high',
  };
  const cline = buildSessionArgs({ ...base, AGENT_CLI: 'cline' }, { prompt: 'do it', cwd: '/tmp/x', timeoutMinutes: 5 });
  assert.equal(cline.backend, 'cline');
  assert.ok(cline.args.includes('--auto-approve'));
  assert.equal(cline.args.at(-1), 'do it');
  const hermes = buildSessionArgs({ ...base, AGENT_CLI: 'hermes' }, { prompt: 'do it', cwd: '/tmp/x', timeoutMinutes: 5 });
  assert.equal(hermes.backend, 'hermes');
  assert.ok(hermes.args.includes('--ignore-rules'));
  assert.ok(hermes.args.includes('--yolo'));
  assert.equal(hermes.env.OPENROUTER_API_KEY, '«redacted:sk-…»');
});

test('a Hermes tool stream renders tool actions and the answer', () => {
  const output = [
    JSON.stringify({ type: 'tool_use', name: 'read_file' }),
    JSON.stringify({ type: 'tool_result', text: 'file contents' }),
    JSON.stringify({ type: 'text', text: 'done' }),
  ].join('\n');
  const text = buildTrajectory({ backend: 'hermes', output, speech: 'done' });
  assert.match(text, /\[ACTION\] read_file/);
  assert.match(text, /\[OBSERVATION\] file contents/);
  assert.match(text, /\[ASSISTANT\] done/);
});
