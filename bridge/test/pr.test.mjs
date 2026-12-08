import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createGit } from '../src/git.mjs';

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
