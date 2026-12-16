import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createGit, githubRepoSlugFromUrl } from '../src/git.mjs';

const repo = '/repo';

function gh(routes) {
  const calls = [];
  const runCommand = (cmd, args) => {
    calls.push([cmd, ...args].join(' '));
    const key = args.join(' ');
    for (const [match, reply] of routes) {
      if (key.includes(match)) return reply;
    }
    return { status: 1, stdout: '', stderr: 'unexpected' };
  };
  return { runCommand, calls };
}

test('a new pull request is opened with the branch as the head', () => {
  const { runCommand, calls } = gh([
    ['pr view', { status: 1, stdout: '', stderr: 'no pull requests found' }],
    ['pr create', { status: 0, stdout: 'https://github.com/me/app/pull/7\n' }],
  ]);
  const git = createGit({ cwd: repo, runCommand });
  const pr = git.openPr({ branch: 'agent/x', base: 'main', title: 'Do the thing', body: 'gate passed' });
  assert.equal(pr.ok, true);
  assert.match(pr.url, /pull\/7/);
  assert.equal(pr.reused, false);
  assert.ok(calls.some((c) => c.includes('pr create --base main --head agent/x --title Do the thing')));
});

test('an open pull request for the branch is reused, not duplicated', () => {
  const { runCommand, calls } = gh([
    ['pr view', { status: 0, stdout: JSON.stringify({ number: 12, url: 'u', state: 'OPEN' }) }],
  ]);
  const git = createGit({ cwd: repo, runCommand });
  const pr = git.openPr({ branch: 'agent/x', title: 't' });
  assert.equal(pr.ok, true);
  assert.equal(pr.reused, true);
  assert.equal(calls.filter((c) => c.includes('pr create')).length, 0);
});

test('merging a pull request passes the style and deletes the branch', () => {
  const { runCommand, calls } = gh([['pr merge', { status: 0, stdout: '', stderr: '' }]]);
  const git = createGit({ cwd: repo, runCommand });
  assert.equal(git.mergePr({ branch: 'agent/x', style: 'squash' }).ok, true);
  assert.ok(calls[0].includes('pr merge agent/x --squash --delete-branch'));
});

test('a failed gh command is reported with its own words', () => {
  const { runCommand } = gh([['pr merge', { status: 1, stdout: '', stderr: 'not mergeable: checks failed' }]]);
  const git = createGit({ cwd: repo, runCommand });
  const merged = git.mergePr({ branch: 'agent/x' });
  assert.equal(merged.ok, false);
  assert.match(merged.error, /checks failed/);
});

test('a reused pull request gets the new proof body', () => {
  const { runCommand, calls } = gh([
    ['pr view', { status: 0, stdout: JSON.stringify({ number: 12, url: 'u', state: 'OPEN' }) }],
    ['pr edit', { status: 0, stdout: '', stderr: '' }],
  ]);
  const git = createGit({ cwd: repo, runCommand });
  const pr = git.openPr({ branch: 'agent/x', title: 't', body: '## Gatelane proof' });
  assert.equal(pr.reused, true);
  assert.ok(calls.some((c) => c.includes('pr edit agent/x --body ## Gatelane proof')));
});

test('github repo slugs come from HTTPS, SSH and ssh clone URLs', () => {
  assert.equal(githubRepoSlugFromUrl('https://github.com/acme/app.git'), 'acme/app');
  assert.equal(githubRepoSlugFromUrl('https://github.com/acme/app'), 'acme/app');
  assert.equal(githubRepoSlugFromUrl('git@github.com:acme/app.git'), 'acme/app');
  assert.equal(githubRepoSlugFromUrl('ssh://git@github.com/acme/app.git'), 'acme/app');
  assert.equal(githubRepoSlugFromUrl('/tmp/remote.git'), '');
});

test('a commit status posts to the GitHub status API for the remote repo', () => {
  const calls = [];
  const runCommand = (cmd, args) => {
    calls.push([cmd, ...args].join(' '));
    if (args[0] === 'remote') return { status: 0, stdout: 'git@github.com:acme/app.git\n', stderr: '' };
    if (args[0] === 'api') return { status: 0, stdout: '{}', stderr: '' };
    return { status: 1, stdout: '', stderr: 'unexpected' };
  };
  const git = createGit({ cwd: repo, runCommand });
  const result = git.setCommitStatus({
    sha: 'abc123',
    state: 'success',
    context: 'gatelane/gate',
    description: 'Gate passed: npm test',
    targetUrl: 'https://github.com/acme/app/pull/7',
  });
  assert.equal(result.ok, true);
  assert.ok(calls.some((c) => c.includes('api -X POST repos/acme/app/statuses/abc123')));
  assert.ok(calls.some((c) => c.includes('context=gatelane/gate')));
  assert.ok(calls.some((c) => c.includes('state=success')));
  assert.ok(calls.some((c) => c.includes('target_url=https://github.com/acme/app/pull/7')));
});
