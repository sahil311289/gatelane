import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createWorkspaceGit } from '../src/workspace.mjs';

test('one repo stays a single git handle', () => {
  const git = createWorkspaceGit({
    repos: ['/work/only'],
    runCommand: () => ({ status: 0, stdout: '', stderr: '' }),
  });
  assert.equal(git.changesByRepo, undefined);
});

test('several repos branch together, and only dirty ones are committed or shipped', () => {
  const calls = [];
  const runCommand = (cmd, args, opts) => {
    const line = args.join(' ');
    calls.push({ line, cwd: opts?.cwd });
    if (line.startsWith('rev-parse --verify')) return { status: 1, stdout: '', stderr: '' };
    if (line.startsWith('status')) {
      return { status: 0, stdout: String(opts.cwd).endsWith('/alpha') ? ' M a.go\n' : '', stderr: '' };
    }
    if (line.startsWith('rev-list')) {
      return { status: 0, stdout: String(opts.cwd).endsWith('/alpha') ? '2\n' : '0\n', stderr: '' };
    }
    return { status: 0, stdout: 'main\n', stderr: '' };
  };

  const git = createWorkspaceGit({
    repos: ['/work/alpha', '/work/beta'],
    runCommand,
  });

  const branched = git.ensureBranch({ branch: 'agent/task', base: 'main' });
  assert.equal(branched.ok, true);
  assert.deepEqual(
    calls.filter((call) => call.line.startsWith('checkout')).map((call) => call.cwd),
    ['/work/alpha', '/work/beta'],
  );

  const committed = git.commit('feat: task');
  assert.equal(committed.ok, true);
  assert.ok(calls.some((call) => call.line.includes(':(exclude).gatelane')));
  assert.deepEqual(committed.repos, ['alpha']);
  assert.equal(calls.filter((call) => call.line.startsWith('commit')).length, 1);

  const pushed = git.push({ remote: 'origin', branch: 'agent/task' });
  assert.equal(pushed.ok, true);
  assert.deepEqual(
    calls.filter((call) => call.line.startsWith('push')).map((call) => call.cwd),
    ['/work/alpha'],
  );

  const merged = git.merge({ branch: 'agent/task', base: 'main', message: 'Merge agent/task' });
  assert.equal(merged.ok, true);
  assert.deepEqual(merged.repos, ['alpha']);
  assert.ok(
    calls.some((call) => call.cwd === '/work/beta' && call.line === 'branch -D agent/task'),
    'the repo that did not change drops the empty task branch',
  );
  assert.ok(!calls.some((call) => call.cwd === '/work/alpha' && call.line === 'branch -D agent/task'));
});
