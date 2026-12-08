import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createGithubSource } from '../src/sources/github.mjs';
import { createJiraSource, jiraText } from '../src/sources/jira.mjs';
import { createSource } from '../src/sources/index.mjs';

function responder(routes) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ url: String(url), method: init.method ?? 'GET', body, headers: init.headers ?? {} });
    for (const [match, reply] of routes) {
      if (String(url).includes(match) && (!reply.method || reply.method === (init.method ?? 'GET'))) {
        const status = reply.status ?? 200;
        return {
          ok: status >= 200 && status < 300,
          status,
          text: async () => (reply.body === undefined ? '' : JSON.stringify(reply.body)),
        };
      }
    }
    return { ok: false, status: 404, text: async () => JSON.stringify({ message: 'not found' }) };
  };
  return { fetchImpl, calls };
}

test('github lists approved issues and maps them to tasks', async () => {
  const { fetchImpl, calls } = responder([
    [
      '/repos/me/app/issues?',
      {
        body: [
          { number: 12, title: 'Add export', body: 'csv please', html_url: 'u', labels: [{ name: 'gatelane:approved' }] },
        ],
      },
    ],
  ]);
  const gh = createGithubSource({ token: 't', repo: 'me/app', fetchImpl });
  const result = await gh.list();
  assert.equal(result.ok, true);
  assert.equal(result.tasks.length, 1);
  assert.deepEqual(
    { id: result.tasks[0].id, title: result.tasks[0].title, status: result.tasks[0].status },
    { id: 'gh#12', title: 'Add export', status: 'approved' },
  );
  assert.match(calls[0].url, /labels=gatelane%3Aapproved/);
  assert.equal(calls[0].headers.authorization, 'Bearer t');
});

test('github claim swaps the labels', async () => {
  const { fetchImpl, calls } = responder([
    ['/labels/gatelane%3Aapproved', { method: 'DELETE', status: 200 }],
    ['/labels', { method: 'POST', body: [] }],
  ]);
  const gh = createGithubSource({ token: 't', repo: 'me/app', fetchImpl });
  const result = await gh.claim({ id: 'gh#12' });
  assert.equal(result.ok, true);
  assert.deepEqual(calls.map((c) => c.method), ['DELETE', 'POST']);
  assert.deepEqual(calls[1].body, { labels: ['gatelane:in-progress'] });
});

test('github complete comments then marks it done', async () => {
  const { fetchImpl, calls } = responder([
    ['/comments', { method: 'POST', body: { id: 1 } }],
    ['/labels/gatelane%3Ain-progress', { method: 'DELETE', status: 200 }],
    ['/labels', { method: 'POST', body: [] }],
  ]);
  const gh = createGithubSource({ token: 't', repo: 'me/app', fetchImpl });
  const result = await gh.complete({ id: 'gh#12' }, { branch: 'agent/x', gates: 'npm test 12/12' });
  assert.equal(result.ok, true);
  assert.match(calls[0].body.body, /agent\/x/);
  assert.match(calls[0].body.body, /npm test 12\/12/);
  assert.deepEqual(calls[2].body, { labels: ['gatelane:done'] });
});

test('github errors are surfaced, not swallowed', async () => {
  const { fetchImpl } = responder([['/repos/me/app/issues', { status: 401, body: { message: 'Bad credentials' } }]]);
  const gh = createGithubSource({ token: 'bad', repo: 'me/app', fetchImpl });
  const result = await gh.list();
  assert.equal(result.ok, false);
  assert.match(result.error, /Bad credentials/);
});

test('github with a board moves the card when a task starts', async () => {
  const { fetchImpl, calls } = responder([
    ['/labels/gatelane%3Aapproved', { method: 'DELETE', status: 200 }],
    ['/labels', { method: 'POST', body: [] }],
    [
      'graphql',
      {
        method: 'POST',
        body: {
          data: {
            repository: {
              issue: { projectItems: { nodes: [{ id: 'ITEM1', project: { number: 7 } }] } },
              projectV2: { id: 'PROJ', field: { id: 'F1', name: 'Status', options: [{ id: 'O2', name: 'In Progress' }] } },
            },
          },
        },
      },
    ],
  ]);
  const gh = createGithubSource({
    token: 't',
    repo: 'me/app',
    fetchImpl,
    project: { number: 7, statusField: 'Status', inProgressOption: 'In Progress' },
  });
  const result = await gh.claim({ id: 'gh#12', number: 12 });
  assert.equal(result.ok, true);
  const graphqlCalls = calls.filter((c) => c.url.includes('graphql'));
  assert.equal(graphqlCalls.length, 3, 'item, then field, then the move mutation');
  assert.match(graphqlCalls[0].body.query, /projectItems/);
  assert.match(graphqlCalls[1].body.query, /ProjectV2SingleSelectField/);
  assert.match(graphqlCalls[2].body.query, /updateProjectV2ItemFieldValue/);
  assert.equal(graphqlCalls[2].body.variables.option, 'O2');
  assert.equal(graphqlCalls[2].body.variables.item, 'ITEM1');
});

test('github backlog is the open issues without the approved label', async () => {
  const { fetchImpl } = responder([
    [
      '/issues?state=open',
      {
        body: [
          { number: 1, title: 'not approved', labels: [{ name: 'bug' }] },
          { number: 2, title: 'approved', labels: [{ name: 'gatelane:approved' }] },
        ],
      },
    ],
  ]);
  const gh = createGithubSource({ token: 't', repo: 'me/app', fetchImpl });
  const result = await gh.listBacklog();
  assert.equal(result.ok, true);
  assert.deepEqual(result.tasks.map((t) => t.id), ['gh#1']);
});

test('github approve adds the approved label, create makes an issue', async () => {
  const { fetchImpl, calls } = responder([
    ['/labels', { method: 'POST', body: [] }],
    ['/issues', { method: 'POST', body: { number: 42, title: 'New thing', html_url: 'u' } }],
  ]);
  const gh = createGithubSource({ token: 't', repo: 'me/app', fetchImpl });

  assert.equal((await gh.approve({ id: 'gh#7' })).ok, true);
  assert.deepEqual(calls[0].body, { labels: ['gatelane:approved'] });

  const created = await gh.create({ title: 'New thing', body: 'details', approve: true });
  assert.equal(created.ok, true);
  assert.equal(created.task.id, 'gh#42');
  const createCall = calls.find((c) => c.url.endsWith('/issues') && c.method === 'POST');
  assert.deepEqual(createCall.body, { title: 'New thing', body: 'details', labels: ['gatelane:approved'] });
});
