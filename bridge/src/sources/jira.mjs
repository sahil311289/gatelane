// Jira Cloud as a task source: a JQL search for approved work, a transition when
// a task starts, and a comment plus transition when it finishes. Status names
// are configuration, because every Jira project names its columns differently.

import { errorText, requestJson } from '../http.mjs';

export function createJiraSource({
  baseUrl,
  email,
  apiToken,
  jql,
  backlogJql = '',
  projectKey: projectKeyValue = '',
  statuses = {},
  fetchImpl = fetch,
} = {}) {
  const base = String(baseUrl ?? '').trim().replace(/\/+$/, '');
  const auth = `Basic ${Buffer.from(`${String(email ?? '').trim()}:${String(apiToken ?? '').trim()}`).toString('base64')}`;
  const headers = { authorization: auth, accept: 'application/json' };
  const aimed = {
    approved: statuses.approved ?? 'Approved',
    inProgress: statuses.inProgress ?? 'In Progress',
    done: statuses.done ?? 'Done',
  };

  const query = String(jql ?? '').trim() || 'assignee = currentUser() AND status = "Approved" ORDER BY created ASC';
  const backlogQuery =
    String(backlogJql ?? '').trim() || 'assignee = currentUser() AND status = "Backlog" ORDER BY created ASC';
  const projectKey = String(projectKeyValue ?? '').trim();

  function toTask(issue, status) {
    const fields = issue.fields ?? {};
    return {
      id: issue.key,
      title: String(fields.summary ?? '').trim(),
      body: jiraText(fields.description),
      status,
      url: `${base}/browse/${issue.key}`,
      statusName: String(fields.status?.name ?? '').trim(),
    };
  }

  async function search(jqlText, status) {
    const search = await requestJson(`${base}/rest/api/3/search`, {
      method: 'POST',
      headers,
      fetchImpl,
      body: { jql: jqlText, maxResults: 50, fields: ['summary', 'description', 'status'] },
    });
    if (!search.ok) return { ok: false, error: errorText(search, 'could not search Jira'), tasks: [] };
    return { ok: true, tasks: (search.body?.issues ?? []).map((issue) => toTask(issue, status)) };
  }

  async function list({ status = 'approved' } = {}) {
    return search(query, status);
  }

  async function listBacklog() {
    return search(backlogQuery, 'backlog');
  }

  // A new issue in the project, optionally moved straight to the approved status.
  async function create({ title, body = '', approve = false } = {}) {
    const cleanTitle = String(title ?? '').trim();
    if (!cleanTitle) return { ok: false, error: 'a title is required' };
    if (!projectKey) return { ok: false, error: 'JIRA_PROJECT_KEY is required to create an issue' };
    const created = await requestJson(`${base}/rest/api/3/issue`, {
      method: 'POST',
      headers,
      fetchImpl,
      body: {
        fields: {
          project: { key: projectKey },
          summary: cleanTitle,
          issuetype: { name: 'Task' },
          description: {
            type: 'doc',
            version: 1,
            content: String(body ?? '').trim()
              ? [{ type: 'paragraph', content: [{ type: 'text', text: String(body).trim() }] }]
              : [],
          },
        },
      },
    });
    if (!created.ok) return { ok: false, error: errorText(created, 'could not create the issue') };
    const key = created.body?.key ?? '';
    if (approve && key) {
      const moved = await transitionTo(key, aimed.approved);
      if (!moved.ok) return { ok: false, error: moved.error, key };
    }
    return { ok: true, key, task: { id: key, title: cleanTitle, status: approve ? 'approved' : 'backlog' } };
  }

  async function transitionTo(key, targetName) {
    const available = await requestJson(`${base}/rest/api/3/issue/${key}/transitions`, { headers, fetchImpl });
    if (!available.ok) return { ok: false, error: errorText(available, 'could not read transitions') };
    const match = (available.body?.transitions ?? []).find(
      (t) => String(t?.to?.name ?? '').toLowerCase() === targetName.toLowerCase(),
    );
    if (!match) {
      const names = (available.body?.transitions ?? []).map((t) => t?.to?.name).filter(Boolean);
      return { ok: false, error: `no transition to "${targetName}" (available: ${names.join(', ') || 'none'})` };
    }
    const moved = await requestJson(`${base}/rest/api/3/issue/${key}/transitions`, {
      method: 'POST',
      headers,
      fetchImpl,
      body: { transition: { id: match.id } },
    });
    return moved.ok ? { ok: true } : { ok: false, error: errorText(moved, 'transition failed') };
  }

  async function comment(key, text) {
    const result = await requestJson(`${base}/rest/api/3/issue/${key}/comment`, {
      method: 'POST',
      headers,
      fetchImpl,
      body: {
        body: {
          type: 'doc',
          version: 1,
          content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
        },
      },
    });
    return result.ok ? { ok: true } : { ok: false, error: errorText(result, 'could not comment') };
  }

  return {
    name: 'jira',
    jql: query,
    backlogJql: backlogQuery,
    list,
    listBacklog,
    create,
    async claim(task) {
      return transitionTo(task.id, aimed.inProgress);
    },

    // Backlog -> approved is a workflow transition, named by JIRA_STATUS_APPROVED.
    async approve(task) {
      return transitionTo(task.id, aimed.approved);
    },
    async complete(task, { summary = '', branch = '', gates = '' } = {}) {
      const lines = ['Gatelane finished this task.'];
      if (branch) lines.push(`Branch: ${branch}`);
      if (gates) lines.push(`Gates: ${gates}`);
      if (summary) lines.push('', summary);
      const posted = await comment(task.id, lines.join('\n'));
      if (!posted.ok) return posted;
      return transitionTo(task.id, aimed.done);
    },
    comment,
  };
}

// Jira Cloud descriptions are Atlassian documents; flatten the text so the
// agent gets prose instead of JSON.
export function jiraText(node) {
  if (!node) return '';
  if (typeof node === 'string') return node.trim();
  if (Array.isArray(node)) {
    // Inline runs belong to one sentence; blocks belong on their own line.
    const inline = node.every((child) => child?.type === 'text');
    return node
      .map(jiraText)
      .filter(Boolean)
      .join(inline ? ' ' : '\n')
      .trim();
  }
  const own = node.type === 'text' ? String(node.text ?? '') : '';
  const children = jiraText(node.content);
  return [own, children].filter(Boolean).join(' ').trim();
}
