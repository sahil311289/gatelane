import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { syncRepo } from '../src/git.mjs';
import { syncWorkRepos } from '../src/workspace.mjs';
import { handleCommand } from '../src/handlers.mjs';

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

async function pair(root) {
  const origin = join(root, 'origin.git');
  const repo = join(root, 'repo');
  execFileSync('git', ['init', '--bare', '-b', 'main', origin]);
  execFileSync('git', ['init', '-b', 'main', repo]);
  git(repo, ['config', 'user.email', 'repo@example.com']);
  git(repo, ['config', 'user.name', 'Repo']);
  await writeFile(join(repo, 'README.md'), 'one\n');
  git(repo, ['add', 'README.md']);
  git(repo, ['commit', '-m', 'init']);
  git(repo, ['remote', 'add', 'origin', origin]);
  git(repo, ['push', '-u', 'origin', 'main']);
  return { origin, repo };
}

test('a clean checkout fast-forwards main, and another branch stays checked out', async () => {
  const root = await mkdtemp(join(tmpdir(), 'gatelane-sync-'));
  const { origin, repo } = await pair(root);
  const other = join(root, 'other');
  execFileSync('git', ['clone', origin, other]);
  git(other, ['checkout', '-b', 'agent/old']);
  await writeFile(join(repo, 'README.md'), 'two\n');
  git(repo, ['add', 'README.md']);
  git(repo, ['commit', '-m', 'remote']);
  git(repo, ['push', 'origin', 'main']);

  const onMain = syncRepo(repo, { remote: 'origin', base: 'main' });
  assert.equal(onMain.updated, false, 'the repo that pushed is already current');

  const behind = syncRepo(other, { remote: 'origin', base: 'main' });
  assert.equal(behind.updated, true);
  assert.equal(git(other, ['branch', '--show-current']), 'agent/old');
  assert.equal(git(other, ['rev-parse', 'main']), git(origin, ['rev-parse', 'main']));

  git(other, ['checkout', 'main']);
  await writeFile(join(repo, 'README.md'), 'three\n');
  git(repo, ['commit', '-am', 'again']);
  git(repo, ['push', 'origin', 'main']);
  const checkedOut = syncRepo(other, { remote: 'origin', base: 'main' });
  assert.equal(checkedOut.updated, true);
  assert.match(await readFile(join(other, 'README.md'), 'utf8'), /three/);
});

test('a diverged main is fetched and refuses to move', async () => {
  const root = await mkdtemp(join(tmpdir(), 'gatelane-diverge-'));
  const { repo } = await pair(root);
  const clone = join(root, 'clone');
  execFileSync('git', ['clone', git(repo, ['remote', 'get-url', 'origin']), clone]);
  git(clone, ['config', 'user.email', 'repo@example.com']);
  git(clone, ['config', 'user.name', 'Repo']);
  await writeFile(join(repo, 'README.md'), 'remote side\n');
  git(repo, ['commit', '-am', 'remote side']);
  git(repo, ['push', 'origin', 'main']);
  await writeFile(join(clone, 'README.md'), 'local side\n');
  git(clone, ['commit', '-am', 'local side']);

  const synced = syncRepo(clone, { remote: 'origin', base: 'main' });
  assert.equal(synced.ok, false);
  assert.match(synced.error, /diverged/);
  assert.match(await readFile(join(clone, 'README.md'), 'utf8'), /local side/);
});

test('several repos are fetched together, and a missing folder is skipped', async () => {
  const root = await mkdtemp(join(tmpdir(), 'gatelane-sync-many-'));
  const alpha = await pair(join(root, 'alpha-root'));
  const beta = await pair(join(root, 'beta-root'));
  const synced = syncWorkRepos({
    AGENT_REPOS: `${alpha.repo}|${beta.repo}|${join(root, 'missing')}`,
    GIT_REMOTE: 'origin',
    GIT_BASE_BRANCH: 'main',
  });
  assert.equal(synced.repos[0].name, 'repo');
  assert.equal(synced.repos[0].fetched, true);
  assert.equal(synced.repos[1].fetched, true);
  assert.equal(synced.repos[2].skipped, true);
});

test('a task does not start when the repo cannot be fetched', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-sync-start-'));
  await writeFile(join(dir, 'QUEUE.md'), [
    '# Tasks',
    '',
    '### Approved for Execution',
    '',
    '1. tidy the readme',
    '',
    '### In Progress',
    '',
    '### Done',
    '',
    '### Backlog',
    '',
  ].join('\n'));
  const ctx = {
    values: { AGENT_REPO: dir, QUEUE_REPO: '', QUEUE_FILE: 'QUEUE.md', GIT_BASE_BRANCH: 'main' },
    state: {},
    git: { ensureBranch: () => ({ ok: true }) },
    syncRepos: () => ({ repos: [{ ok: false, name: 'alpha', error: 'no origin remote' }] }),
    runCline: async () => ({ ok: true, exitCode: 0, output: '' }),
    runGate: async () => ({ ok: true, output: 'ok' }),
    readRules: async () => '',
  };
  const reply = (await handleCommand({ text: 'start next', ctx })).reply;
  assert.match(reply, /Not starting: alpha was not fetched: no origin remote/);
  assert.match(await readFile(join(dir, 'QUEUE.md'), 'utf8'), /tidy the readme/);
});
