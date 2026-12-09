import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { readFile } from 'node:fs/promises';

import { ensureQueueRemote, publishQueueFile, pullQueueRepo, queueNote } from '../src/git.mjs';
import { writeQueueFile } from '../src/handlers.mjs';

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

test('a separate queue repo commits the queue file and pushes it to main', async () => {
  const root = await mkdtemp(join(tmpdir(), 'gatelane-queue-publish-'));
  const origin = join(root, 'origin.git');
  const repo = join(root, 'queue');
  execFileSync('git', ['init', '--bare', '-b', 'main', origin]);
  execFileSync('git', ['init', '-b', 'main', repo]);
  git(repo, ['config', 'user.email', 'queue@example.com']);
  git(repo, ['config', 'user.name', 'Queue']);
  await writeFile(join(repo, 'QUEUE.md'), '### Approved for Execution\n\n### In Progress\n\n### Done\n\n### Backlog\n');
  git(repo, ['add', 'QUEUE.md']);
  git(repo, ['commit', '-m', 'init']);
  git(repo, ['remote', 'add', 'origin', origin]);
  git(repo, ['push', '-u', 'origin', 'main']);

  const values = {
    QUEUE_REPO: repo,
    AGENT_REPO: join(root, 'work'),
    QUEUE_FILE: 'QUEUE.md',
    GIT_BASE_BRANCH: 'main',
    GIT_REMOTE: 'origin',
  };
  await writeFile(join(repo, 'QUEUE.md'), '### Approved for Execution\n\n1. Add a greeting\n\n### In Progress\n\n### Done\n\n### Backlog\n');
  const published = publishQueueFile(values, 'queue: add');
  assert.equal(published.pushed, true);
  assert.equal(published.branch, 'main');
  assert.match(git(origin, ['log', '-1', '--format=%s']), /queue: add/);
  assert.match(git(origin, ['show', 'main:QUEUE.md']), /Add a greeting/);

  const again = await writeQueueFile(values, '### Approved for Execution\n\n1. Add a greeting\n\n### In Progress\n\n### Done\n\n### Backlog\n', {
    commitMessage: 'queue: same',
  });
  assert.equal(again.published.skipped, true, 'an unchanged queue file is not committed again');
});

test('a bridge start pulls main so the queue matches the remote', async () => {
  const root = await mkdtemp(join(tmpdir(), 'gatelane-queue-pull-'));
  const origin = join(root, 'origin.git');
  const repo = join(root, 'queue');
  const clone = join(root, 'clone');
  execFileSync('git', ['init', '--bare', '-b', 'main', origin]);
  execFileSync('git', ['init', '-b', 'main', repo]);
  git(repo, ['config', 'user.email', 'queue@example.com']);
  git(repo, ['config', 'user.name', 'Queue']);
  await writeFile(join(repo, 'QUEUE.md'), '### Approved for Execution\n\n1. Old task\n');
  git(repo, ['add', 'QUEUE.md']);
  git(repo, ['commit', '-m', 'init']);
  git(repo, ['remote', 'add', 'origin', origin]);
  git(repo, ['push', '-u', 'origin', 'main']);
  execFileSync('git', ['clone', origin, clone]);

  await writeFile(join(repo, 'QUEUE.md'), '### Approved for Execution\n\n1. From the other machine\n');
  git(repo, ['add', 'QUEUE.md']);
  git(repo, ['commit', '-m', 'remote edit']);
  git(repo, ['push', 'origin', 'main']);

  const values = {
    QUEUE_REPO: clone,
    AGENT_REPO: join(root, 'work'),
    QUEUE_FILE: 'QUEUE.md',
    GIT_BASE_BRANCH: 'main',
    GIT_REMOTE: 'origin',
  };
  const pulled = pullQueueRepo(values);
  assert.equal(pulled.pulled, true);
  assert.equal(pulled.updated, true);
  assert.equal(pulled.branch, 'main');
  assert.match(await readFile(join(clone, 'QUEUE.md'), 'utf8'), /From the other machine/);

  const same = pullQueueRepo({ ...values, QUEUE_REPO: clone, AGENT_REPO: clone });
  assert.equal(same.skipped, true, 'a queue inside the work repo is not checked out to main');

  const fresh = join(root, 'fresh');
  execFileSync('git', ['init', '-b', 'main', fresh]);
  const none = pullQueueRepo({ ...values, QUEUE_REPO: fresh });
  assert.equal(none.ok, false);
  assert.match(none.error, /no origin remote/);
});

test('a queue repo with no commits yet still pulls main from its remote', async () => {
  const root = await mkdtemp(join(tmpdir(), 'gatelane-queue-unborn-'));
  const origin = join(root, 'origin.git');
  const seeded = join(root, 'seeded');
  const fresh = join(root, 'fresh');
  execFileSync('git', ['init', '--bare', '-b', 'main', origin]);
  execFileSync('git', ['init', '-b', 'main', seeded]);
  git(seeded, ['config', 'user.email', 'queue@example.com']);
  git(seeded, ['config', 'user.name', 'Queue']);
  await writeFile(join(seeded, 'QUEUE.md'), '### Approved for Execution\n\n1. Already on main\n');
  git(seeded, ['add', 'QUEUE.md']);
  git(seeded, ['commit', '-m', 'seed']);
  git(seeded, ['remote', 'add', 'origin', origin]);
  git(seeded, ['push', '-u', 'origin', 'main']);
  execFileSync('git', ['init', '-b', 'main', fresh]);
  git(fresh, ['remote', 'add', 'origin', origin]);

  const pulled = pullQueueRepo({
    QUEUE_REPO: fresh,
    AGENT_REPO: join(root, 'work'),
    QUEUE_FILE: 'QUEUE.md',
    GIT_BASE_BRANCH: 'main',
    GIT_REMOTE: 'origin',
  });
  assert.equal(pulled.updated, true);
  assert.match(await readFile(join(fresh, 'QUEUE.md'), 'utf8'), /Already on main/);
});

test('a local queue is committed and not pushed', async () => {
  const root = await mkdtemp(join(tmpdir(), 'gatelane-queue-local-'));
  const repo = join(root, 'queue');
  execFileSync('git', ['init', '-b', 'main', repo]);
  git(repo, ['config', 'user.email', 'queue@example.com']);
  git(repo, ['config', 'user.name', 'Queue']);
  await writeFile(join(repo, 'QUEUE.md'), '### Approved for Execution\n\n### Backlog\n');
  const values = {
    QUEUE_REPO: repo,
    AGENT_REPO: join(root, 'work'),
    QUEUE_FILE: 'QUEUE.md',
    GIT_BASE_BRANCH: 'main',
    GIT_REMOTE: 'origin',
    QUEUE_PUSH: 'false',
  };
  await writeFile(join(repo, 'QUEUE.md'), '### Approved for Execution\n\n1. Stay here\n\n### Backlog\n');
  const published = publishQueueFile(values, 'queue: add');
  assert.equal(published.local, true);
  assert.equal(published.pushed, undefined);
  assert.match(queueNote(published), /on this machine/);
  assert.match(git(repo, ['log', '-1', '--format=%s']), /queue: add/);
  assert.equal(git(repo, ['remote']), '');
  const pulled = pullQueueRepo(values);
  assert.equal(pulled.skipped, true);
});

test('a push with no origin says so in one line', async () => {
  const root = await mkdtemp(join(tmpdir(), 'gatelane-queue-noremote-'));
  const repo = join(root, 'queue');
  execFileSync('git', ['init', '-b', 'main', repo]);
  git(repo, ['config', 'user.email', 'queue@example.com']);
  git(repo, ['config', 'user.name', 'Queue']);
  await writeFile(join(repo, 'QUEUE.md'), '### Backlog\n');
  const published = publishQueueFile(
    {
      QUEUE_REPO: repo,
      AGENT_REPO: join(root, 'work'),
      QUEUE_FILE: 'QUEUE.md',
      GIT_BASE_BRANCH: 'main',
      GIT_REMOTE: 'origin',
      QUEUE_PUSH: 'true',
    },
    'queue: add',
  );
  assert.equal(published.committed, true);
  assert.equal(published.ok, false);
  assert.equal(published.error, 'queue repo has no origin remote');
  assert.match(queueNote(published), /queue repo has no origin remote/);
});

test('an existing GitHub repo name is attached as origin', () => {
  const calls = [];
  const runCommand = (cmd, args) => {
    calls.push([cmd, ...args]);
    if (cmd === 'git' && args[0] === 'remote' && args[1] === 'get-url') {
      return { status: 1, stdout: '', stderr: 'no such remote' };
    }
    if (cmd === 'git' && args[0] === 'remote' && args[1] === 'add') return { status: 0, stdout: '', stderr: '' };
    if (cmd === 'gh' && args[0] === 'repo') return { status: 1, stdout: '', stderr: 'Name already exists on this account' };
    if (cmd === 'gh' && args[0] === 'api') return { status: 0, stdout: 'ada\n', stderr: '' };
    return { status: 1, stdout: '', stderr: `unexpected ${cmd}` };
  };
  const linked = ensureQueueRemote('/tmp/app-queue', { runCommand });
  assert.equal(linked.ok, true);
  assert.equal(linked.created, false);
  assert.equal(linked.url, 'https://github.com/ada/app-queue.git');
  assert.deepEqual(
    calls.find((call) => call[0] === 'git' && call[2] === 'add'),
    ['git', 'remote', 'add', 'origin', 'https://github.com/ada/app-queue.git'],
  );
});
