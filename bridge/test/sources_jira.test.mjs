import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createJiraSource, jiraText } from '../src/sources/jira.mjs';
import { createSource, TASK_SOURCES } from '../src/sources/index.mjs';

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

const ADF = {
  type: 'doc',
  version: 1,
  content: [
    { type: 'paragraph', content: [{ type: 'text', text: 'Add CSV export' }, { type: 'text', text: 'to reports' }] },
    { type: 'paragraph', content: [{ type: 'text', text: 'Keep the header row.' }] },
  ],
};

test('jira descriptions are flattened to prose', () => {
  assert.equal(jiraText(ADF), 'Add CSV export to reports\nKeep the header row.');
  assert.equal(jiraText('plain string'), 'plain string');
  assert.equal(jiraText(null), '');
});

test('jira searches with the configured JQL and maps issues', async () => {
  const { fetchImpl, calls } = responder([
    [
      '/rest/api/3/search',
      {
        method: 'POST',
        body: {
          issues: [{ key: 'ABC-3', fields: { summary: 'Add export', description: ADF, status: { name: 'Approved' } } }],
        },
      },
    ],
  ]);
  const jira = createJiraSource({
    baseUrl: 'https://me.atlassian.net/',
    email: 'me@example.com',
    apiToken: 'tok',
    jql: 'project = ABC AND status = "Approved"',
    fetchImpl,
  });
  const result = await jira.list();
  assert.equal(result.ok, true);
  assert.equal(result.tasks[0].id, 'ABC-3');
  assert.equal(result.tasks[0].url, 'https://me.atlassian.net/browse/ABC-3');
  assert.match(result.tasks[0].body, /CSV export/);
  assert.equal(calls[0].body.jql, 'project = ABC AND status = "Approved"');
  assert.match(calls[0].headers.authorization, /^Basic /);
});

test('jira claim finds the transition by the status name it leads to', async () => {
  const { fetchImpl, calls } = responder([
    [
      '/transitions',
      {
        method: 'GET',
        body: { transitions: [{ id: '11', to: { name: 'To Do' } }, { id: '21', to: { name: 'In Progress' } }] },
      },
    ],
    ['/transitions', { method: 'POST', status: 204 }],
  ]);
  const jira = createJiraSource({ baseUrl: 'https://me.atlassian.net', email: 'e', apiToken: 't', fetchImpl });
  const result = await jira.claim({ id: 'ABC-3' });
  assert.equal(result.ok, true);
  assert.deepEqual(calls[1].body, { transition: { id: '21' } });
});

test('jira says which statuses exist when the target one does not', async () => {
  const { fetchImpl } = responder([
    ['/transitions', { method: 'GET', body: { transitions: [{ id: '11', to: { name: 'To Do' } }] } }],
  ]);
  const jira = createJiraSource({ baseUrl: 'https://me.atlassian.net', email: 'e', apiToken: 't', fetchImpl });
  const result = await jira.claim({ id: 'ABC-3' });
  assert.equal(result.ok, false);
  assert.match(result.error, /no transition to "In Progress"/);
  assert.match(result.error, /To Do/);
});

test('jira complete comments first, then transitions', async () => {
  const { fetchImpl, calls } = responder([
    ['/comment', { method: 'POST', body: { id: 'c1' } }],
    ['/transitions', { method: 'GET', body: { transitions: [{ id: '31', to: { name: 'Done' } }] } }],
    ['/transitions', { method: 'POST', status: 204 }],
  ]);
  const jira = createJiraSource({ baseUrl: 'https://me.atlassian.net', email: 'e', apiToken: 't', fetchImpl });
  const result = await jira.complete({ id: 'ABC-3' }, { branch: 'agent/x', gates: 'pytest 9 passed' });
  assert.equal(result.ok, true);
  const commentCall = calls.find((c) => c.url.includes('/comment'));
  const text = commentCall.body.body.content[0].content[0].text;
  assert.match(text, /agent\/x/);
  assert.match(text, /pytest 9 passed/);
  assert.deepEqual(calls[calls.length - 1].body, { transition: { id: '31' } });
});

test('the factory defaults to the queue file and needs no account', () => {
  assert.deepEqual(TASK_SOURCES, ['file', 'github', 'jira']);
  const result = createSource({});
  assert.equal(result.ok, true);
  assert.equal(result.kind, 'file');
  assert.equal(result.source, null);
});

test('the factory refuses a provider without its credentials', () => {
  const gh = createSource({ TASK_SOURCE: 'github', GITHUB_REPO: 'me/app' });
  assert.equal(gh.ok, false);
  assert.match(gh.error, /GITHUB_TOKEN/);

  const jira = createSource({ TASK_SOURCE: 'jira', JIRA_BASE_URL: 'https://x.atlassian.net' });
  assert.equal(jira.ok, false);
  assert.match(jira.error, /JIRA_EMAIL/);
});

test('the factory builds both providers from .env values', () => {
  const gh = createSource({
    TASK_SOURCE: 'github',
    GITHUB_TOKEN: 't',
    GITHUB_REPO: 'me/app',
    GITHUB_PROJECT_NUMBER: '7',
  });
  assert.equal(gh.ok, true);
  assert.equal(gh.source.name, 'github');
  assert.equal(gh.source.repo, 'me/app');

  const jira = createSource({
    TASK_SOURCE: 'jira',
    JIRA_BASE_URL: 'https://me.atlassian.net',
    JIRA_EMAIL: 'me@example.com',
    JIRA_API_TOKEN: 'tok',
    JIRA_JQL: 'project = ABC',
  });
  assert.equal(jira.ok, true);
  assert.equal(jira.source.name, 'jira');
  assert.equal(jira.source.jql, 'project = ABC');
});

test('jira backlog uses its own JQL and approve is a transition', async () => {
  const { fetchImpl, calls } = responder([
    ['/rest/api/3/search', { method: 'POST', body: { issues: [] } }],
    ['/transitions', { method: 'GET', body: { transitions: [{ id: '41', to: { name: 'Approved' } }] } }],
    ['/transitions', { method: 'POST', status: 204 }],
  ]);
  const jira = createJiraSource({
    baseUrl: 'https://me.atlassian.net',
    email: 'e',
    apiToken: 't',
    jql: 'project = ABC AND status = "Approved"',
    backlogJql: 'project = ABC AND status = "Backlog"',
    fetchImpl,
  });
  await jira.listBacklog();
  assert.equal(calls[0].body.jql, 'project = ABC AND status = "Backlog"');

  const ok = await jira.approve({ id: 'ABC-5' });
  assert.equal(ok.ok, true);
  assert.deepEqual(calls[calls.length - 1].body, { transition: { id: '41' } });
});

test('jira create needs a project key and can approve straight away', async () => {
  const { fetchImpl, calls } = responder([
    ['/rest/api/3/issue', { method: 'POST', body: { key: 'ABC-9' } }],
    ['/transitions', { method: 'GET', body: { transitions: [{ id: '41', to: { name: 'Approved' } }] } }],
    ['/transitions', { method: 'POST', status: 204 }],
  ]);
  const noKey = createJiraSource({ baseUrl: 'https://x.atlassian.net', email: 'e', apiToken: 't', fetchImpl });
  const refused = await noKey.create({ title: 'Thing' });
  assert.equal(refused.ok, false);
  assert.match(refused.error, /JIRA_PROJECT_KEY/);

  const jira = createJiraSource({
    baseUrl: 'https://me.atlassian.net',
    email: 'e',
    apiToken: 't',
    projectKey: 'ABC',
    fetchImpl,
  });
  const created = await jira.create({ title: 'Thing', body: 'details', approve: true });
  assert.equal(created.ok, true);
  assert.equal(created.key, 'ABC-9');
  const post = calls.find((c) => c.url.endsWith('/rest/api/3/issue'));
  assert.equal(post.body.fields.summary, 'Thing');
  assert.equal(post.body.fields.project.key, 'ABC');
});
