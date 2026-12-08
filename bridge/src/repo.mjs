// Repo specs: a local path or a GitHub repo, cloned or reused. The wizard and
// the bridge both take a repo the same way, so there is one parser.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

import { isGitRepo, isDirectory } from './detect.mjs';

const GITHUB_URL = /^(?:https?:\/\/(?:www\.)?github\.com\/|git@github\.com:)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/;
const OWNER_REPO = /^([\w.-]+)\/([\w.-]+)$/;

// Accepts, in any of these shapes:
//   /abs/path            ~/code/app            ../sibling
//   https://github.com/owner/repo(.git)       git@github.com:owner/repo.git
//   owner/repo
export function parseRepoInput(raw, cwd = process.cwd()) {
  const value = String(raw ?? '').trim();
  if (!value) return { kind: '', raw: value };

  const urlMatch = GITHUB_URL.exec(value);
  if (urlMatch) {
    return { kind: 'github', raw: value, owner: urlMatch[1], name: urlMatch[2], slug: `${urlMatch[1]}/${urlMatch[2]}` };
  }
  if (!value.startsWith('/') && !value.startsWith('.') && !value.startsWith('~') && OWNER_REPO.test(value)) {
    const [, owner, name] = OWNER_REPO.exec(value);
    return { kind: 'github', raw: value, owner, name, slug: `${owner}/${name}` };
  }
  const home = process.env.HOME ?? '';
  const expanded = value.startsWith('~') ? join(home, value.slice(1)) : value;
  return { kind: 'local', raw: value, path: resolve(cwd, expanded) };
}

export function cloneUrlFor(parsed) {
  if (parsed?.kind !== 'github') return '';
  return `https://github.com/${parsed.slug}.git`;
}

export function repoName(parsed) {
  if (!parsed) return '';
  if (parsed.kind === 'github') return parsed.name;
  if (parsed.kind === 'local') return basename(parsed.path);
  return '';
}

// Where a GitHub repo lands when it is cloned for you.
export function defaultCloneDir(parsed, { parentDir = '', homeDir = process.env.HOME ?? '' } = {}) {
  const parent = parentDir ? resolve(parentDir) : join(homeDir, 'gatelane-repos');
  return join(parent, repoName(parsed));
}

// Where a queue repo should live when nothing else is chosen: next to the work
// repo, so both are one `cd ..` apart and neither is buried in a random folder.
export function recommendedQueuePath(workRepo, { suffix = '-queue' } = {}) {
  const path = String(workRepo ?? '').trim();
  if (!path) return '';
  const clean = path.replace(/\/+$/, '');
  const parent = clean.slice(0, clean.lastIndexOf('/')) || '/';
  const name = clean.slice(clean.lastIndexOf('/') + 1);
  return join(parent, `${name}${suffix}`);
}

export function cloneRepo(parsed, { dest, runCommand = spawnSync } = {}) {
  const url = cloneUrlFor(parsed);
  if (!url) return { ok: false, error: 'not a github repo' };
  const target = dest || defaultCloneDir(parsed);
  if (existsSync(target)) {
    // Never clobber a folder that is already there; reuse it if it is a repo.
    if (isGitRepo(target)) return { ok: true, path: target, cloned: false };
    return { ok: false, error: `${target} exists and is not a git repo` };
  }
  const result = runCommand('git', ['clone', '--depth', '1', url, target], { encoding: 'utf8' });
  if (result?.status !== 0) {
    const detail = String(result?.stderr ?? result?.stdout ?? '').trim().split('\n').pop() || `git clone exited ${result?.status}`;
    return { ok: false, error: detail };
  }
  return { ok: true, path: target, cloned: true };
}

// One entry point: turn what the user typed into a usable git repo path.
export function ensureRepo(
  raw,
  { cwd = process.cwd(), parentDir = '', runCommand = spawnSync, create = false } = {},
) {
  const parsed = parseRepoInput(raw, cwd);
  if (parsed.kind === 'local') {
    if (!isDirectory(parsed.path)) {
      if (!create) {
        return { ok: false, error: `${parsed.path} does not exist`, kind: 'local', parsed };
      }
      mkdirSync(parsed.path, { recursive: true });
      const init = runCommand('git', ['init', '-q', '-b', 'main'], {
        cwd: parsed.path,
        encoding: 'utf8',
      });
      if (init?.status !== 0) {
        const detail = String(init?.stderr ?? init?.stdout ?? '').trim();
        return { ok: false, error: detail || `could not git init ${parsed.path}`, kind: 'local', parsed };
      }
      return { ok: true, path: parsed.path, cloned: false, created: true, kind: 'local', parsed };
    }
    if (!isGitRepo(parsed.path)) {
      return { ok: false, error: `${parsed.path} is not a git repo (no .git)`, kind: 'local', parsed };
    }
    return { ok: true, path: parsed.path, cloned: false, kind: 'local', parsed };
  }
  if (parsed.kind === 'github') {
    const cloned = cloneRepo(parsed, { dest: defaultCloneDir(parsed, { parentDir }), runCommand });
    return { ...cloned, kind: 'github', parsed };
  }
  return { ok: false, error: 'Enter a path, or owner/repo on GitHub', kind: '', parsed };
}
