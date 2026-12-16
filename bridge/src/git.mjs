// The git calls the bridge makes. Every one returns a plain result so the chat
// can say what happened, and every one runs scoped to the repo it was given.

import { spawnSync } from 'node:child_process';
import { basename, resolve } from 'node:path';

function commandText(result) {
  return String(result?.stderr || result?.stdout || result?.error?.message || '').trim();
}

function firstLine(text) {
  return String(text ?? '')
    .split('\n')
    .map((line) => line.trim())
    .find(Boolean) || '';
}

// HTTPS, SSH and ssh:// clone URLs all point at the same owner/repo. The proof
// status check needs that slug; anything that is not GitHub returns empty.
export function githubRepoSlugFromUrl(url) {
  const clean = String(url ?? '').trim();
  if (!clean) return '';
  const match = /github\.com[:/]+([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(clean);
  if (!match) return '';
  return `${match[1]}/${match[2].replace(/\.git$/i, '')}`;
}

// Unset means push, so a .env written before this question still publishes.
export function queuePushEnabled(values) {
  const raw = String(values?.QUEUE_PUSH ?? '').trim().toLowerCase();
  if (!raw) return true;
  return raw === 'true' || raw === '1' || raw === 'yes' || raw === 'on';
}

export function readRemoteUrl(cwd, remote = 'origin', { runCommand = spawnSync } = {}) {
  const found = createGit({ cwd, runCommand }).run(['remote', 'get-url', remote]);
  return found.ok ? found.stdout : '';
}

export function githubCliReady({ runCommand = spawnSync } = {}) {
  return runCommand('gh', ['auth', 'status'], { encoding: 'utf8' })?.status === 0;
}

// A private GitHub repo for a queue that should be pushed and has no remote yet.
// An existing repo of the same name on the logged-in account is attached instead.
export function ensureQueueRemote(cwd, { remote = 'origin', runCommand = spawnSync } = {}) {
  const existing = readRemoteUrl(cwd, remote, { runCommand });
  if (existing) return { ok: true, url: existing, created: false };
  const name = basename(cwd);
  const created = runCommand(
    'gh',
    ['repo', 'create', name, '--private', '--source', cwd, '--remote', remote, '--description', 'Gatelane task queue'],
    { cwd, encoding: 'utf8' },
  );
  if (created?.status === 0) {
    const url = readRemoteUrl(cwd, remote, { runCommand });
    if (url) return { ok: true, url, created: true };
    return { ok: false, error: `the GitHub repo was created but ${remote} was not set` };
  }
  const detail = commandText(created);
  if (/already exists/i.test(detail)) {
    const login = runCommand('gh', ['api', 'user', '--jq', '.login'], { cwd, encoding: 'utf8' });
    const owner = String(login?.stdout ?? '').trim();
    if (login?.status === 0 && owner) {
      const url = `https://github.com/${owner}/${name}.git`;
      const added = createGit({ cwd, runCommand }).run(['remote', 'add', remote, url]);
      if (!added.ok) return { ok: false, error: firstLine(added.stderr || added.stdout) || `could not add ${remote}` };
      return { ok: true, url, created: false };
    }
  }
  if (created?.error?.code === 'ENOENT') {
    return { ok: false, error: 'gh is not installed, so a private GitHub repo could not be created' };
  }
  return { ok: false, error: firstLine(detail) || `could not create a GitHub repo named ${name}` };
}

export function createGit({ runCommand = spawnSync, cwd } = {}) {
  function run(args, { in: workdir = cwd } = {}) {
    const result = runCommand('git', args, { cwd: workdir, encoding: 'utf8' });
    return {
      ok: result?.status === 0,
      stdout: String(result?.stdout ?? '').trim(),
      stderr: String(result?.stderr ?? '').trim(),
      status: result?.status ?? -1,
    };
  }

  return {
    run,

    currentBranch: () => run(['rev-parse', '--abbrev-ref', 'HEAD']).stdout,

    headSha() {
      const result = run(['rev-parse', 'HEAD']);
      return result.ok ? result.stdout : '';
    },

    isDirty: () => run(['status', '--porcelain']).stdout.length > 0,

    ensureBranch({ branch, base = 'main' }) {
      const current = run(['rev-parse', '--abbrev-ref', 'HEAD']);
      if (!current.ok) return { ok: false, error: 'not a git repo' };
      if (current.stdout === branch) return { ok: true, created: false, branch };
      const exists = run(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]);
      const checkout = exists.ok
        ? run(['checkout', branch])
        : run(['checkout', '-b', branch, base]);
      return checkout.ok
        ? { ok: true, created: !exists.ok, branch }
        : { ok: false, error: checkout.stderr || `could not check out ${branch}` };
    },

    changedFiles: () => run(['status', '--porcelain']).stdout.split('\n').filter(Boolean),

    diffStat: () => run(['diff', '--stat', 'HEAD']).stdout,

    diff: () => run(['diff', 'HEAD']).stdout,

    // Commits on the task branch that are not in the base branch. 0 means the
    // branch was created and never used.
    commitsAhead({ branch, base = 'main' } = {}) {
      const result = run(['rev-list', '--count', `${base}..${branch}`]);
      if (!result.ok) return { ok: false, count: 0, error: result.stderr };
      return { ok: true, count: Number(result.stdout) || 0 };
    },

    commit(message) {
      // .gatelane is the bridge's own state. It changes again after the commit,
      // and a later checkout (ship) refuses to move if that file is in the commit.
      const add = run(['add', '-A', '--', '.', ':(exclude).gatelane']);
      if (!add.ok) return { ok: false, error: add.stderr };
      const commit = run(['commit', '-m', message]);
      if (!commit.ok) return { ok: false, error: commit.stderr || 'nothing to commit' };
      return { ok: true, stdout: commit.stdout };
    },

    push({ remote = 'origin', branch }) {
      const result = run(['push', '-u', remote, branch]);
      return result.ok ? { ok: true } : { ok: false, error: result.stderr || result.stdout };
    },

    fetch({ remote = 'origin' } = {}) {
      const result = run(['fetch', remote]);
      return result.ok ? { ok: true } : { ok: false, error: result.stderr };
    },

    // Pull requests, when PR_MODE is on. `gh` must be installed and authenticated.
    prFor({ branch, ghCommand = 'gh' }) {
      const result = runCommand(ghCommand, ['pr', 'view', branch, '--json', 'number,url,state'], {
        cwd,
        encoding: 'utf8',
      });
      if (result?.status !== 0) return { ok: false, none: true };
      try {
        const parsed = JSON.parse(String(result.stdout ?? '{}'));
        return { ok: true, number: parsed.number, url: parsed.url, state: parsed.state };
      } catch {
        return { ok: false, none: true };
      }
    },

    openPr({ branch, base = 'main', title, body = '', ghCommand = 'gh' }) {
      const existing = this.prFor({ branch, ghCommand });
      if (existing.ok && existing.state === 'OPEN') {
        // A rework replaces the old proof with the current run's proof. If the
        // edit fails, the PR still exists and the task must not fail with it.
        if (body) {
          runCommand(ghCommand, ['pr', 'edit', branch, '--body', body], { cwd, encoding: 'utf8' });
        }
        return { ok: true, reused: true, ...existing };
      }
      const created = runCommand(
        ghCommand,
        ['pr', 'create', '--base', base, '--head', branch, '--title', title, '--body', body],
        { cwd, encoding: 'utf8' },
      );
      if (created?.status !== 0) {
        return { ok: false, error: String(created?.stderr ?? created?.stdout ?? 'gh pr create failed').trim() };
      }
      const url = String(created.stdout ?? '').trim().split('\n').pop() ?? '';
      return { ok: true, url, reused: false };
    },

    // GitHub commit status: the PR shows `gatelane/gate` beside CI checks. The
    // repo slug comes from the remote, so no extra configuration is needed.
    setCommitStatus({
      sha,
      state = 'success',
      context = 'gatelane/gate',
      description = '',
      targetUrl = '',
      remote = 'origin',
      ghCommand = 'gh',
    }) {
      const commit = String(sha ?? '').trim();
      if (!commit) return { ok: false, error: 'no commit sha' };
      if (!['error', 'failure', 'pending', 'success'].includes(state)) {
        return { ok: false, error: `unknown commit status ${state}` };
      }
      const remoteUrl = run(['remote', 'get-url', remote]).stdout;
      const slug = githubRepoSlugFromUrl(remoteUrl);
      if (!slug) return { ok: true, skipped: true };
      const args = [
        'api',
        '-X',
        'POST',
        `repos/${slug}/statuses/${commit}`,
        '-f',
        `state=${state}`,
        '-f',
        `context=${context}`,
        '-f',
        `description=${String(description ?? '').slice(0, 140)}`,
      ];
      if (targetUrl) args.push('-f', `target_url=${targetUrl}`);
      const result = runCommand(ghCommand, args, { cwd, encoding: 'utf8' });
      return result?.status === 0
        ? { ok: true, slug }
        : { ok: false, error: String(result?.stderr ?? result?.stdout ?? 'gh api status failed').trim() };
    },

    mergePr({ branch, style = 'merge', ghCommand = 'gh', deleteBranch = true }) {
      const args = ['pr', 'merge', branch, `--${style}`];
      if (deleteBranch) args.push('--delete-branch');
      const result = runCommand(ghCommand, args, { cwd, encoding: 'utf8' });
      return result?.status === 0
        ? { ok: true }
        : { ok: false, error: String(result?.stderr ?? result?.stdout ?? 'gh pr merge failed').trim() };
    },

    merge({ branch, base = 'main', message = '' }) {
      const checkout = run(['checkout', base]);
      if (!checkout.ok) return { ok: false, error: checkout.stderr };
      const pull = run(['pull', '--ff-only', 'origin', base]);
      if (!pull.ok) return { ok: false, error: pull.stderr };
      const merge = run(['merge', '--no-ff', '-m', message || `Merge ${branch}`, branch]);
      return merge.ok ? { ok: true, stdout: merge.stdout } : { ok: false, error: merge.stderr };
    },
  };
}

// A branch name that is safe in git and readable in chat.
export function branchNameFor(prefix, taskText, maxSlug = 40) {
  const slug = String(taskText ?? '')
    .replace(/\*\*/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .split('-')
    .slice(0, 8)
    .join('-')
    .slice(0, maxSlug)
    .replace(/-+$/, '');
  return `${prefix || 'agent/'}${slug || 'task'}`;
}

// Fetch one checkout and fast-forward its base branch when that does not touch
// uncommitted work or a different checked-out branch. Remote commits are always
// fetched; a diverged base is reported and left where it is.
export function syncRepo(cwd, { remote = 'origin', base = 'main', runCommand = spawnSync } = {}) {
  const git = createGit({ cwd, runCommand });
  const name = basename(cwd);
  const inside = git.run(['rev-parse', '--is-inside-work-tree']);
  if (!inside.ok || inside.stdout !== 'true') return { ok: true, skipped: true, name, cwd };
  if (!git.run(['remote', 'get-url', remote]).ok) return { ok: false, name, cwd, error: `no ${remote} remote` };
  const fetched = git.fetch({ remote });
  if (!fetched.ok) return { ok: false, name, cwd, error: fetched.error || 'fetch failed' };
  const remoteRef = git.run(['rev-parse', '--verify', `${remote}/${base}`]);
  if (!remoteRef.ok) return { ok: false, name, cwd, error: `${remote}/${base} does not exist` };
  const localRef = git.run(['rev-parse', '--verify', `refs/heads/${base}`]);
  if (!localRef.ok) {
    const head = git.run(['symbolic-ref', '--short', 'HEAD']);
    const onBase = head.ok && head.stdout === base;
    if (onBase && git.isDirty()) {
      return { ok: true, name, cwd, fetched: true, held: true, reason: 'uncommitted changes' };
    }
    const landed = onBase
      ? git.run(['checkout', '-B', base, remoteRef.stdout])
      : git.run(['branch', base, remoteRef.stdout]);
    if (!landed.ok) return { ok: false, name, cwd, error: landed.stderr || landed.stdout || `could not create ${base}` };
    return { ok: true, name, cwd, fetched: true, updated: true, branch: base };
  }
  if (localRef.stdout === remoteRef.stdout) return { ok: true, name, cwd, fetched: true, updated: false, branch: base };
  const remoteAhead = git.run(['merge-base', '--is-ancestor', localRef.stdout, remoteRef.stdout]);
  if (!remoteAhead.ok) {
    const localAhead = git.run(['merge-base', '--is-ancestor', remoteRef.stdout, localRef.stdout]);
    if (localAhead.ok) return { ok: true, name, cwd, fetched: true, updated: false, branch: base };
    return { ok: false, name, cwd, error: `${base} has diverged from ${remote}/${base}` };
  }
  const head = git.run(['symbolic-ref', '--short', 'HEAD']);
  const onBase = head.ok && head.stdout === base;
  if (onBase && git.isDirty()) {
    return { ok: true, name, cwd, fetched: true, held: true, reason: 'uncommitted changes' };
  }
  const moved = onBase
    ? git.run(['merge', '--ff-only', `${remote}/${base}`])
    : git.run(['branch', '-f', base, remoteRef.stdout]);
  if (!moved.ok) return { ok: false, name, cwd, error: moved.stderr || moved.stdout || `could not fast-forward ${base}` };
  return { ok: true, name, cwd, fetched: true, updated: true, branch: base };
}

export function syncNote(repo) {
  if (!repo || repo.skipped) return '';
  const name = repo.name || 'repo';
  if (!repo.ok) return `${name} was not fetched: ${repo.error}`;
  if (repo.held) return `${name} fetched, left as-is: ${repo.reason}`;
  if (repo.updated) return `${name} updated from ${repo.branch}`;
  return `${name} is current on ${repo.branch}`;
}

// A separate queue repo, already on its base branch. A queue that lives inside a
// work repo, or a folder that is not a git repo, is skipped so that checkout is
// never switched to main.
function openQueueRepo(values, runCommand) {
  const root = String(values.QUEUE_REPO || '').trim();
  const work = String(values.AGENT_REPO || '').trim();
  if (!root || (work && resolve(root) === resolve(work))) return { skipped: true };
  const git = createGit({ cwd: root, runCommand });
  // An unborn branch has no HEAD yet, so rev-parse fails. symbolic-ref still
  // names the branch git init created.
  const probe = git.run(['symbolic-ref', '--short', 'HEAD']);
  if (!probe.ok) return { skipped: true };
  const base = values.GIT_BASE_BRANCH || 'main';
  if (probe.stdout !== base) {
    const switched = git.run(['checkout', base]);
    if (!switched.ok) return { ok: false, error: switched.stderr || `queue repo is on ${probe.stdout}` };
  }
  return { git, base, remote: values.GIT_REMOTE || 'origin' };
}

// Fast-forward the queue repo to its remote base branch. Called when the bridge
// process starts, so a restart reads the queue that was pushed, not a stale copy.
export function pullQueueRepo(values, { runCommand = spawnSync } = {}) {
  const opened = openQueueRepo(values, runCommand);
  if (opened.skipped) return { ok: true, skipped: true };
  if (!opened.git) return { ok: false, error: opened.error };
  if (!queuePushEnabled(values)) return { ok: true, skipped: true };
  const remoteUrl = opened.git.run(['remote', 'get-url', opened.remote]);
  if (!remoteUrl.ok) return { ok: false, error: `queue repo has no ${opened.remote} remote` };
  const before = opened.git.run(['rev-parse', 'HEAD']);
  const hasCommit = before.ok;
  if (!hasCommit) {
    const fetched = opened.git.run(['fetch', opened.remote, opened.base]);
    if (!fetched.ok) return { ok: false, error: fetched.stderr || fetched.stdout || 'queue fetch failed' };
    const landed = opened.git.run(['checkout', '-B', opened.base, `${opened.remote}/${opened.base}`]);
    if (!landed.ok) return { ok: false, error: landed.stderr || landed.stdout || 'queue checkout failed' };
    return { ok: true, pulled: true, updated: true, branch: opened.base };
  }
  const pull = opened.git.run(['pull', '--ff-only', opened.remote, opened.base]);
  if (!pull.ok) return { ok: false, error: pull.stderr || pull.stdout || 'queue pull failed' };
  const after = opened.git.run(['rev-parse', 'HEAD']);
  return { ok: true, pulled: true, updated: before.stdout !== after.stdout, branch: opened.base };
}

// The queue repo is not a task branch. Each move of the queue file is committed
// on its base branch. QUEUE_PUSH=false leaves that commit on this machine.
// Otherwise it is pushed to the remote. A queue inside a work repo is left
// alone, so that repo still only commits on agent branches.
export function publishQueueFile(values, message, { runCommand = spawnSync } = {}) {
  const opened = openQueueRepo(values, runCommand);
  if (opened.skipped) return { ok: true, skipped: true };
  if (!opened.git) return { ok: false, error: opened.error };
  const git = opened.git;
  const file = values.QUEUE_FILE || 'README.md';
  const add = git.run(['add', '--', file]);
  if (!add.ok) return { ok: false, error: add.stderr || 'could not stage the queue file' };
  const staged = git.run(['diff', '--cached', '--name-only', '--', file]);
  if (!staged.stdout) return { ok: true, skipped: true };
  const commit = git.run(['commit', '-m', message || 'queue: update']);
  if (!commit.ok) return { ok: false, error: commit.stderr || commit.stdout || 'queue commit failed' };
  if (!queuePushEnabled(values)) return { ok: true, committed: true, local: true, branch: opened.base };
  const remoteUrl = git.run(['remote', 'get-url', opened.remote]);
  if (!remoteUrl.ok) return { ok: false, committed: true, error: `queue repo has no ${opened.remote} remote` };
  const push = git.run(['push', opened.remote, `HEAD:${opened.base}`]);
  if (!push.ok) return { ok: false, committed: true, error: firstLine(push.stderr || push.stdout) || 'queue push failed' };
  return { ok: true, pushed: true, branch: opened.base };
}

export function queueNote(published) {
  if (!published || published.skipped) return '';
  if (published.local) return '\nQueue committed on this machine.';
  if (published.pushed) return `\nQueue pushed to ${published.branch}.`;
  if (published.committed) return `\nQueue committed, but not pushed: ${published.error}`;
  if (!published.ok) return `\nQueue was not pushed: ${published.error}`;
  return '';
}
