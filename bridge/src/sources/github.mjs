// GitHub as a task source: issues carrying one status label, optionally mirrored
// onto a Projects v2 board column. Labels alone work on any repo; the project
// move is used when a project number is configured.

import { errorText, requestJson } from '../http.mjs';
import { moveProjectCard } from './github_projects.mjs';

export const GITHUB_LABELS = {
  approved: 'gatelane:approved',
  inProgress: 'gatelane:in-progress',
  done: 'gatelane:done',
  backlog: 'gatelane:backlog',
};

const API = 'https://api.github.com';
const GRAPHQL = 'https://api.github.com/graphql';

export function createGithubSource({
  token,
  repo,
  labels = GITHUB_LABELS,
  project = null,
  fetchImpl = fetch,
  apiBase = API,
  graphqlBase = GRAPHQL,
} = {}) {
  const cleanRepo = String(repo ?? '').trim();
  const [owner, name] = cleanRepo.split('/');
  const headers = {
    authorization: `Bearer ${String(token ?? '').trim()}`,
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
  };

  const issueUrl = (suffix = '') => `${apiBase}/repos/${cleanRepo}/issues${suffix}`;
  const numberFor = (task) => task.number ?? Number(String(task.id).replace(/^gh#/, ''));

  function toTask(issue, status) {
    return {
      id: `gh#${issue.number}`,
      number: issue.number,
      title: String(issue.title ?? '').trim(),
      body: String(issue.body ?? '').trim(),
      status,
      url: issue.html_url ?? `https://github.com/${cleanRepo}/issues/${issue.number}`,
      labels: (issue.labels ?? []).map((l) => (typeof l === 'string' ? l : l.name)).filter(Boolean),
    };
  }

  async function list({ status = 'approved' } = {}) {
    const label = labels[status];
    const url = issueUrl(`?state=open&per_page=50${label ? `&labels=${encodeURIComponent(label)}` : ''}`);
    const result = await requestJson(url, { headers, fetchImpl });
    if (!result.ok) return { ok: false, error: errorText(result, 'could not list issues'), tasks: [] };
    return { ok: true, tasks: (result.body ?? []).map((issue) => toTask(issue, status)) };
  }

  async function addLabel(number, label) {
    if (!label) return { ok: true, status: 200 };
    return requestJson(issueUrl(`/${number}/labels`), {
      method: 'POST',
      headers,
      body: { labels: [label] },
      fetchImpl,
    });
  }

  async function removeLabel(number, label) {
    if (!label) return { ok: true, status: 200 };
    const result = await requestJson(issueUrl(`/${number}/labels/${encodeURIComponent(label)}`), {
      method: 'DELETE',
      headers,
      fetchImpl,
    });
    // 404 means the label was not there, which is the state we wanted.
    return result.status === 404 ? { ok: true, status: 200 } : result;
  }

  // Open issues that are NOT approved yet: the backlog, in provider order.
  async function listBacklog() {
    const result = await requestJson(issueUrl('?state=open&per_page=50'), { headers, fetchImpl });
    if (!result.ok) return { ok: false, error: errorText(result, 'could not list issues'), tasks: [] };
    const tasks = (result.body ?? [])
      .map((issue) => toTask(issue, 'backlog'))
      .filter((task) => !labels.approved || !task.labels.includes(labels.approved));
    return { ok: true, tasks };
  }

  async function comment(number, text) {
    return requestJson(issueUrl(`/${number}/comments`), {
      method: 'POST',
      headers,
      body: { body: text },
      fetchImpl,
    });
  }

  return {
    name: 'github',
    repo: cleanRepo,
    list,
    addLabel,
    removeLabel,
    comment: async (task, text) => {
      const result = await comment(numberFor(task), text);
      return result.ok ? { ok: true } : { ok: false, error: errorText(result, 'could not comment') };
    },

    // Approved -> in progress: label swap, then the board column if configured.
    async claim(task) {
      const number = numberFor(task);
      await removeLabel(number, labels.approved);
      const added = await addLabel(number, labels.inProgress);
      if (!added.ok) return { ok: false, error: errorText(added, 'could not label the issue') };
      if (!project?.number) return { ok: true };
      const moved = await moveProjectCard({ owner, name, number, optionName: project.inProgressOption, statusField: project.statusField, projectNumber: project.number, headers, fetchImpl, graphqlBase });
      return moved.ok ? { ok: true } : { ok: false, error: moved.error };
    },

    // In progress -> done: comment with the branch and gates, label swap, column.
    listBacklog,

    // Backlog -> approved: the label is the consent step, same as the queue file.
    async approve(task) {
      const number = numberFor(task);
      const added = await addLabel(number, labels.approved);
      if (!added.ok) return { ok: false, error: errorText(added, 'could not label the issue') };
      return { ok: true };
    },

    // A new issue is the tracker's version of "add to the backlog".
    async create({ title, body = '', approve = false } = {}) {
      const cleanTitle = String(title ?? '').trim();
      if (!cleanTitle) return { ok: false, error: 'a title is required' };
      const result = await requestJson(issueUrl(''), {
        method: 'POST',
        headers,
        fetchImpl,
        body: {
          title: cleanTitle,
          body: String(body ?? '').trim(),
          ...(approve && labels.approved ? { labels: [labels.approved] } : {}),
        },
      });
      if (!result.ok) return { ok: false, error: errorText(result, 'could not create the issue') };
      return { ok: true, task: toTask(result.body ?? {}, approve ? 'approved' : 'backlog') };
    },

    async complete(task, { summary = '', branch = '', gates = '' } = {}) {
      const number = numberFor(task);
      const lines = ['**Gatelane finished this task.**'];
      if (branch) lines.push(`Branch: \`${branch}\``);
      if (gates) lines.push(`Gates: ${gates}`);
      if (summary) lines.push('', summary);
      const posted = await comment(number, lines.join('\n'));
      if (!posted.ok) return { ok: false, error: errorText(posted, 'could not comment on the issue') };
      await removeLabel(number, labels.inProgress);
      const added = await addLabel(number, labels.done);
      if (!added.ok) return { ok: false, error: errorText(added, 'could not mark the issue done') };
      if (!project?.number) return { ok: true };
      const moved = await moveProjectCard({ owner, name, number, optionName: project.doneOption, statusField: project.statusField, projectNumber: project.number, headers, fetchImpl, graphqlBase });
      return moved.ok ? { ok: true } : { ok: false, error: moved.error };
    },
  };
}
