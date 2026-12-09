// The git calls the bridge makes. Every one returns a plain result so the chat
// can say what happened, and every one runs scoped to the repo it was given.

import { spawnSync } from 'node:child_process';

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
      const add = run(['add', '-A']);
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
      if (existing.ok && existing.state === 'OPEN') return { ok: true, reused: true, ...existing };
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
