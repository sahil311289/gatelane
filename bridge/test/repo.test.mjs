import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  cloneUrlFor,
  defaultCloneDir,
  ensureRepo,
  gateFor,
  inspectWorkPath,
  listGithubRepos,
  parseRepoInput,
  recommendedQueuePath,
  repoName,
  workRepos,
  workspaceCwd,
} from '../src/repo.mjs';

test('a local path in any shape stays local', () => {
  const abs = parseRepoInput('/srv/app');
  assert.deepEqual({ kind: abs.kind, path: abs.path }, { kind: 'local', path: '/srv/app' });

  const home = parseRepoInput('~/code/app');
  assert.equal(home.kind, 'local');
  assert.equal(home.path, join(process.env.HOME ?? '', 'code/app'));

  const rel = parseRepoInput('./sibling', '/tmp/base');
  assert.equal(rel.path, '/tmp/base/sibling');
});

test('owner/repo and github urls both mean a clone', () => {
  for (const raw of [
    'sahil311289/gatelane',
    'https://github.com/sahil311289/gatelane',
    'https://github.com/sahil311289/gatelane.git',
    'git@github.com:sahil311289/gatelane.git',
  ]) {
    const parsed = parseRepoInput(raw);
    assert.equal(parsed.kind, 'github', raw);
    assert.equal(parsed.slug, 'sahil311289/gatelane', raw);
    assert.equal(cloneUrlFor(parsed), 'https://github.com/sahil311289/gatelane.git', raw);
    assert.equal(repoName(parsed), 'gatelane', raw);
  }
});

test('an empty answer is not a repo', () => {
  assert.equal(parseRepoInput('   ').kind, '');
  assert.equal(ensureRepo('').ok, false);
});

test('the clone folder defaults under ~/gatelane-repos', () => {
  const parsed = parseRepoInput('owner/thing');
  assert.equal(
    defaultCloneDir(parsed, { parentDir: '', homeDir: '/home/me' }),
    '/home/me/gatelane-repos/thing',
  );
  assert.equal(
    defaultCloneDir(parsed, { parentDir: '/opt/repos', homeDir: '/home/me' }),
    '/opt/repos/thing',
  );
});

test('a github repo is cloned once and reused after that', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'gatelane-clone-'));
  const calls = [];
  const syncRun = (cmd, args) => {
    calls.push([cmd, ...args].join(' '));
    const target = args[args.length - 1];
    mkdirSync(join(target, '.git'), { recursive: true });
    writeFileSync(join(target, 'README.md'), '# cloned\n');
    return { status: 0, stdout: '', stderr: '' };
  };

  const first = ensureRepo('owner/thing', { parentDir: parent, runCommand: syncRun });
  assert.equal(first.ok, true);
  assert.equal(first.cloned, true);
  assert.equal(first.path, join(parent, 'thing'));
  assert.equal(calls.length, 1);

  const second = ensureRepo('owner/thing', { parentDir: parent, runCommand: syncRun });
  assert.equal(second.ok, true);
  assert.equal(second.cloned, false, 'an existing clone is reused');
  assert.equal(calls.length, 1, 'no second git clone');

});

test('a clone that git refuses is reported, not swallowed', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'gatelane-clone-'));
  const fail = () => ({ status: 128, stdout: '', stderr: 'fatal: repository not found\n' });
  const result = ensureRepo('owner/missing', { parentDir: parent, runCommand: fail });
  assert.equal(result.ok, false);
  assert.match(result.error, /repository not found/);
});

test('a local folder without .git is refused with a usable message', async () => {
  const plain = await mkdtemp(join(tmpdir(), 'gatelane-plain-'));
  const result = ensureRepo(plain);
  assert.equal(result.ok, false);
  assert.match(result.error, /not a git repo/);
});

test('the recommended queue repo sits next to the work repo', () => {
  assert.equal(
    recommendedQueuePath('/Users/me/code/app'),
    '/Users/me/code/app-queue',
  );
  assert.equal(recommendedQueuePath('/Users/me/code/app/'), '/Users/me/code/app-queue');
  assert.equal(recommendedQueuePath('/app'), '/app-queue');
  assert.equal(recommendedQueuePath(''), '');
  assert.equal(recommendedQueuePath('/a/b', { suffix: '-tasks' }), '/a/b-tasks');
});

test('a missing local folder is only created when asked', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'gatelane-new-queue-'));
  const target = join(parent, 'app-queue');

  const refused = ensureRepo(target, {});
  assert.equal(refused.ok, false);
  assert.match(refused.error, /does not exist/);

  const inited = [];
  const created = ensureRepo(target, {
    create: true,
    runCommand: (cmd, args, opts) => {
      inited.push(`${cmd} ${args.join(' ')} @ ${opts?.cwd}`);
      return { status: 0, stdout: '', stderr: '' };
    },
  });
  assert.equal(created.ok, true);
  assert.equal(created.created, true);
  assert.equal(created.path, target);
  assert.deepEqual(inited, [`git init -q -b main @ ${target}`]);
  assert.equal((await stat(target)).isDirectory(), true);
});

test('a folder lists GitHub checkouts by name and ignores everything else', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'gatelane-org-'));
  const alpha = githubCheckout(parent, 'alpha', 'acme/alpha');
  const beta = githubCheckout(parent, 'beta', 'acme/beta');
  githubCheckout(parent, 'mirror', 'elsewhere/beta', 'https://gitlab.com/elsewhere/beta.git');
  mkdirSync(join(parent, 'notes'));

  const repos = listGithubRepos(parent);
  assert.deepEqual(repos.map((repo) => repo.label), ['alpha', 'beta']);
  assert.deepEqual(repos.map((repo) => repo.path), [alpha, beta]);

  const direct = inspectWorkPath(alpha);
  assert.equal(direct.kind, 'repo');
  assert.equal(direct.path, alpha);
  assert.equal(direct.remote.slug, 'acme/alpha');

  const relative = inspectWorkPath('./alpha', parent);
  assert.equal(relative.kind, 'repo');
  assert.equal(relative.path, alpha);

  const folder = inspectWorkPath(parent);
  assert.equal(folder.kind, 'directory');
  assert.equal(folder.repos.length, 2);

  const empty = await mkdtemp(join(tmpdir(), 'gatelane-empty-'));
  assert.match(inspectWorkPath(empty).error, /not a git repo/);
});

test('several saved repos share the folder as the working directory', () => {
  const values = {
    AGENT_REPO: '/work/alpha',
    AGENT_REPOS: '/work/alpha|/work/beta',
    AGENT_WORKSPACE: '/work',
    GATE_COMMAND: 'npm test',
    GATE_BY_REPO: JSON.stringify({ '/work/alpha': 'go test ./...', '/work/beta': 'npm test' }),
  };
  assert.deepEqual(workRepos(values), ['/work/alpha', '/work/beta']);
  assert.equal(workspaceCwd(values), '/work');
  assert.equal(gateFor(values, '/work/alpha'), 'go test ./...');
  assert.equal(workRepos({ AGENT_REPO: '/work/alpha' }).join(), '/work/alpha');
  assert.deepEqual(workRepos({ AGENT_REPO: '/work/alpha', AGENT_REPOS: 'undefined' }), ['/work/alpha']);
  assert.equal(workspaceCwd({ AGENT_REPO: '/work/alpha' }), '/work/alpha');
});

function githubCheckout(parent, folder, slug, url = `https://github.com/${slug}.git`) {
  const path = join(parent, folder);
  mkdirSync(join(path, '.git'), { recursive: true });
  writeFileSync(join(path, '.git', 'config'), `[remote "origin"]\n\turl = ${url}\n`);
  return path;
}

test('a failed git init is reported', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'gatelane-bad-queue-'));
  const target = join(parent, 'app-queue');
  const result = ensureRepo(target, {
    create: true,
    runCommand: () => ({ status: 1, stdout: '', stderr: 'fatal: not possible\n' }),
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /not possible/);
});
