// One git handle for every repo the bot is allowed to touch. A single repo is
// the ordinary git handle. Several repos share one task branch: each checkout
// is branched, and only the ones that actually changed are committed and shipped.

import { spawnSync } from 'node:child_process';
import { basename } from 'node:path';

import { createGit, syncRepo } from './git.mjs';
import { workRepos } from './repo.mjs';

// Every checkout the bridge is allowed to touch. Used at process start, and
// again before a task, so the base branch includes what GitHub has.
export function syncWorkRepos(values, { runCommand = spawnSync } = {}) {
  const remote = values?.GIT_REMOTE || 'origin';
  const base = values?.GIT_BASE_BRANCH || 'main';
  const repos = workRepos(values).map((cwd) => syncRepo(cwd, { remote, base, runCommand }));
  return { ok: repos.every((repo) => repo.ok || repo.skipped), repos };
}

export function createWorkspaceGit({ values, repos, runCommand = spawnSync } = {}) {
  const list = repos?.length ? repos : workRepos(values);
  if (list.length <= 1) return createGit({ cwd: list[0] || values?.AGENT_REPO || '', runCommand });

  const gits = list.map((cwd) => ({
    cwd,
    name: basename(cwd),
    git: createGit({ cwd, runCommand }),
  }));
  let lastCommitted = [];

  function withCommits(method, args) {
    const targets = lastCommitted.length ? lastCommitted : gits;
    const done = [];
    const errors = [];
    for (const item of targets) {
      const result = item.git[method](args);
      if (!result.ok) errors.push(`${item.name}: ${result.error}`);
      else done.push(item.name);
    }
    if (errors.length) return { ok: false, error: errors.join('; '), repos: done };
    return { ok: true, repos: done };
  }

  return {
    repos: gits,

    changesByRepo() {
      return gits.map((item) => ({ cwd: item.cwd, name: item.name, lines: item.git.changedFiles() }));
    },

    headSha() {
      const targets = lastCommitted.length ? lastCommitted : gits;
      const found = targets
        .map((item) => ({ name: item.name, sha: item.git.headSha?.() || '' }))
        .filter((item) => item.sha);
      if (!found.length) return '';
      if (found.length === 1) return found[0].sha;
      return found.map((item) => `${item.name}@${item.sha.slice(0, 12)}`).join(', ');
    },

    setCommitStatus(args) {
      const targets = lastCommitted.length ? lastCommitted : gits;
      const results = [];
      for (const item of targets) {
        const sha = item.git.headSha?.() || args.sha;
        results.push(item.git.setCommitStatus({ ...args, sha }));
      }
      const errors = results.filter((result) => !result.ok).map((result) => result.error);
      return errors.length ? { ok: false, error: errors.join('; ') } : { ok: true };
    },

    changedFiles() {
      return this.changesByRepo().flatMap((repo) => repo.lines.map((line) => `${repo.name}: ${line}`));
    },

    diff() {
      return gits
        .map((item) => {
          const text = item.git.diff();
          return text ? `# ${item.name}\n${text}` : '';
        })
        .filter(Boolean)
        .join('\n');
    },

    ensureBranch(args) {
      const errors = [];
      for (const item of gits) {
        const result = item.git.ensureBranch(args);
        if (!result.ok) errors.push(`${item.name}: ${result.error}`);
      }
      return errors.length ? { ok: false, error: errors.join('; ') } : { ok: true, branch: args.branch };
    },

    commit(message) {
      lastCommitted = [];
      const errors = [];
      for (const item of gits) {
        if (!item.git.changedFiles().length) continue;
        const result = item.git.commit(message);
        if (!result.ok) errors.push(`${item.name}: ${result.error}`);
        else lastCommitted.push(item);
      }
      if (errors.length) return { ok: false, error: errors.join('; ') };
      if (!lastCommitted.length) return { ok: false, error: 'nothing to commit' };
      return { ok: true, repos: lastCommitted.map((item) => item.name) };
    },

    push(args) {
      return withCommits('push', args);
    },

    openPr(args) {
      const targets = lastCommitted.length ? lastCommitted : gits;
      const urls = [];
      const errors = [];
      let reused = false;
      for (const item of targets) {
        const result = item.git.openPr(args);
        if (!result.ok) errors.push(`${item.name}: ${result.error}`);
        else {
          urls.push(result.url || `#${result.number}` || item.name);
          reused = reused || Boolean(result.reused);
        }
      }
      if (!urls.length) return { ok: false, error: errors.join('; ') || 'no pull request' };
      return { ok: true, url: urls.join(', '), reused, repos: targets.map((item) => item.name) };
    },

    merge(args) {
      return mergeWhereAhead(gits, 'merge', args);
    },

    mergePr(args) {
      return mergeWhereAhead(gits, 'mergePr', args);
    },
  };
}

function mergeWhereAhead(gits, method, args) {
  const merged = [];
  const errors = [];
  for (const item of gits) {
    const ahead = item.git.commitsAhead({ branch: args.branch, base: args.base || 'main' });
    if (!ahead.ok || ahead.count === 0) {
      const abandoned = abandonEmptyBranch(item.git, args);
      if (!abandoned.ok) errors.push(`${item.name}: ${abandoned.error}`);
      continue;
    }
    const result = item.git[method](args);
    if (!result.ok) errors.push(`${item.name}: ${result.error}`);
    else merged.push(item.name);
  }
  if (errors.length) return { ok: false, error: errors.join('; '), repos: merged };
  if (!merged.length) return { ok: false, error: 'no repo had commits to merge' };
  return { ok: true, repos: merged };
}

// A selected repo that the agent never touched is still sitting on the empty
// task branch. Put it back on the base branch and drop that branch.
function abandonEmptyBranch(git, { branch, base = 'main' }) {
  if (!branch) return { ok: true };
  if (git.currentBranch() === branch) {
    const back = git.run(['checkout', base]);
    if (!back.ok) return { ok: false, error: back.stderr || `could not return to ${base}` };
  }
  const deleted = git.run(['branch', '-D', branch]);
  if (!deleted.ok && !/not found/i.test(`${deleted.stderr} ${deleted.stdout}`)) {
    return { ok: false, error: deleted.stderr || deleted.stdout || `could not delete ${branch}` };
  }
  return { ok: true };
}
