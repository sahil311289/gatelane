// Picks the task source from .env. The queue file is the default and needs no
// account anywhere; GitHub and Jira are opt-in with their own credentials.

import { createGithubSource, GITHUB_LABELS } from './github.mjs';
import { createJiraSource } from './jira.mjs';

export const TASK_SOURCES = ['file', 'github', 'jira'];

export function createSource(values = {}, { fetchImpl = fetch } = {}) {
  const kind = String(values.TASK_SOURCE ?? 'file').trim().toLowerCase() || 'file';

  if (kind === 'github') {
    const token = values.GITHUB_TOKEN ?? '';
    const repo = values.GITHUB_REPO ?? '';
    if (!token || !repo) {
      return { ok: false, error: 'GITHUB_TOKEN and GITHUB_REPO are required for the GitHub source' };
    }
    const labels = {
      approved: values.GITHUB_LABEL_APPROVED || GITHUB_LABELS.approved,
      inProgress: values.GITHUB_LABEL_IN_PROGRESS || GITHUB_LABELS.inProgress,
      done: values.GITHUB_LABEL_DONE || GITHUB_LABELS.done,
    };
    const projectNumber = Number(values.GITHUB_PROJECT_NUMBER || 0);
    const project = projectNumber
      ? {
          number: projectNumber,
          statusField: values.GITHUB_PROJECT_STATUS_FIELD || 'Status',
          inProgressOption: values.GITHUB_PROJECT_IN_PROGRESS || 'In Progress',
          doneOption: values.GITHUB_PROJECT_DONE || 'Done',
        }
      : null;
    return {
      ok: true,
      kind,
      source: createGithubSource({ token, repo, labels, project, fetchImpl }),
    };
  }

  if (kind === 'jira') {
    const baseUrl = values.JIRA_BASE_URL ?? '';
    const email = values.JIRA_EMAIL ?? '';
    const apiToken = values.JIRA_API_TOKEN ?? '';
    if (!baseUrl || !email || !apiToken) {
      return { ok: false, error: 'JIRA_BASE_URL, JIRA_EMAIL and JIRA_API_TOKEN are required for the Jira source' };
    }
    return {
      ok: true,
      kind,
      source: createJiraSource({
        baseUrl,
        email,
        apiToken,
        jql: values.JIRA_JQL ?? '',
        backlogJql: values.JIRA_JQL_BACKLOG ?? '',
        projectKey: values.JIRA_PROJECT_KEY ?? '',
        statuses: {
          approved: values.JIRA_STATUS_APPROVED || 'Approved',
          inProgress: values.JIRA_STATUS_IN_PROGRESS || 'In Progress',
          done: values.JIRA_STATUS_DONE || 'Done',
        },
        fetchImpl,
      }),
    };
  }

  return { ok: true, kind: 'file', source: null };
}
