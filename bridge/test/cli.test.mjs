import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { applyCliFlags, cliProblems, exitCodeForCli, parseCliArgs, runCli } from '../src/cli.mjs';
import { readLatestProof } from '../src/proof.mjs';

const QUEUE = [
  '# Tasks',
  '',
  '### Approved for Execution',
  '',
  '1. **Add greeting.** Write hello.txt.',
  '',
  '### In Progress',
  '',
  'Nothing in progress.',
  '',
  '### Done',
  '',
  '### Backlog',
  '',
].join('\n');

async function repoWithQueue() {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-cli-'));
  await writeFile(join(dir, 'QUEUE.md'), QUEUE);
  return dir;
}

test('cli arguments split command, task words and flags', () => {
  const parsed = parseCliArgs(['run', 'fix', 'the', 'login', '--repo', '/tmp/app', '--no-pr', '--env=x.env']);
  assert.equal(parsed.command, 'run');
  assert.deepEqual(parsed.args, ['fix', 'the', 'login']);
  assert.equal(parsed.flags.repo, '/tmp/app');
  assert.equal(parsed.flags['no-pr'], true);
  assert.equal(parsed.flags.env, 'x.env');
});

test('cli flags fill defaults and cliProblems explains a missing repo', () => {
  const values = applyCliFlags({}, parseCliArgs(['status', '--gate', 'npm test', '--base', 'develop']));
  assert.equal(values.GATE_COMMAND, 'npm test');
  assert.equal(values.GIT_BASE_BRANCH, 'develop');
  assert.match(cliProblems(values).join(' '), /AGENT_REPO is not set/);
});

test('status runs without Telegram and prints queue counts', async () => {
  const dir = await repoWithQueue();
  const out = [];
  const err = [];
  const result = await runCli({
    argv: ['status'],
    values: { AGENT_REPO: dir, QUEUE_FILE: 'QUEUE.md', GATE_COMMAND: 'true' },
    stdout: (line) => out.push(line),
    stderr: (line) => err.push(line),
  });
  assert.equal(result.code, 0);
  assert.match(result.reply, /approved 1/);
  assert.match(out.join('\n'), /approved 1/);
  assert.equal(err.length, 0);
});

test('proof prints the latest saved proof card', async () => {
  const dir = await repoWithQueue();
  await runCli({
    argv: ['run', 'next'],
    values: {
      AGENT_REPO: dir,
      QUEUE_FILE: 'QUEUE.md',
      GATE_COMMAND: 'npm test',
      ALLOW_DIRTY_TREE: 'true',
      MAX_CONCURRENT_TASKS: '1',
    },
    stdout: () => {},
    stderr: () => {},
    deps: {
      runCline: async () => ({ ok: true, exitCode: 0, output: 'wrote hello', timedOut: false }),
      runGate: async () => ({ ok: true, output: 'gate green' }),
      syncRepos: async () => ({ repos: [] }),
      readRules: async () => '',
      git: {
        ensureBranch: () => ({ ok: true }),
        changesByRepo: () => null,
        changedFiles: () => [' M hello.txt'],
        headSha: () => 'abc1234',
        commit: () => ({ ok: true }),
        push: () => ({ ok: true }),
      },
    },
  });
  const proof = await readLatestProof({ QUEUE_REPO: dir });
  assert.equal(proof.ok, true);
  assert.match(proof.text, /## Gatelane proof/);
  assert.match(proof.text, /hello\.txt/);
  assert.match(proof.text, /gate green/);

  const result = await runCli({
    argv: ['proof'],
    values: { AGENT_REPO: dir, QUEUE_FILE: 'QUEUE.md', GATE_COMMAND: 'true' },
    stdout: () => {},
    stderr: () => {},
  });
  assert.equal(result.code, 0);
  assert.match(result.reply, /## Gatelane proof/);
});

test('a run exits non-zero when the gate fails, and a clean run exits zero', () => {
  assert.equal(exitCodeForCli('run', 'Finished: task\nGate failed: npm test.'), 1);
  assert.equal(exitCodeForCli('run', 'Not starting: one task at a time is the rule.'), 1);
  assert.equal(exitCodeForCli('run', 'Finished: task\nGate passed.'), 0);
  assert.equal(exitCodeForCli('run', 'Finished: task\nGate passed. (GitHub status check failed: no auth)'), 0);
  assert.equal(exitCodeForCli('ship', 'Not shipping: the last run\'s gate was failed.'), 1);
  assert.equal(exitCodeForCli('ship', 'Shipped. `agent/x` is merged.'), 0);
  assert.equal(exitCodeForCli('status', 'last gate: failed'), 0);
});

test('an unknown cli command is refused with usage', async () => {
  const err = [];
  const result = await runCli({
    argv: ['frobnicate'],
    values: { AGENT_REPO: await repoWithQueue(), QUEUE_FILE: 'QUEUE.md' },
    stdout: () => {},
    stderr: (line) => err.push(line),
  });
  assert.equal(result.code, 1);
  assert.match(err.join('\n'), /Unknown command/);
});
