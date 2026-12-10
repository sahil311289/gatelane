// Repo specs: a local path or a GitHub repo, cloned or reused. The wizard and
// the bridge both take a repo the same way, so there is one parser.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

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

// origin URL from a checkout, including a linked worktree whose .git is a file.
export function readOriginUrl(dir) {
  const gitPath = join(dir, '.git');
  if (!existsSync(gitPath)) return '';
  let configPath = join(gitPath, 'config');
  try {
    if (statSync(gitPath).isFile()) {
      const pointer = readFileSync(gitPath, 'utf8');
      const match = /^gitdir:\s*(.+)$/m.exec(pointer);
      if (!match) return '';
      configPath = join(resolve(dir, match[1].trim()), 'config');
    }
  } catch {
    return '';
  }
  if (!existsSync(configPath)) return '';
  return originUrlFromConfig(readFileSync(configPath, 'utf8'));
}

export function originUrlFromConfig(text) {
  const remotes = [];
  for (const block of String(text ?? '').split(/\n(?=\[)/)) {
    const header = /^\[remote "([^"]+)"\]/.exec(block);
    if (!header) continue;
    const url = /^\s*url\s*=\s*(\S+)/m.exec(block);
    if (url) remotes.push({ name: header[1], url: url[1] });
  }
  return (remotes.find((remote) => remote.name === 'origin') ?? remotes[0])?.url ?? '';
}

export function parseGithubRemote(url) {
  const match = GITHUB_URL.exec(String(url ?? '').trim());
  if (!match) return null;
  return { owner: match[1], name: match[2], slug: `${match[1]}/${match[2]}` };
}

export function githubRemote(dir) {
  return parseGithubRemote(readOriginUrl(dir));
}

// Immediate children that are checkouts of a GitHub repo. The folder itself is
// not included; a path that is already a repo is handled on its own.
export function listGithubRepos(dir) {
  if (!isDirectory(dir)) return [];
  let entries = [];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const found = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const path = join(dir, entry.name);
    if (!isGitRepo(path)) continue;
    const remote = githubRemote(path);
    if (!remote) continue;
    found.push({ ...remote, path });
  }
  found.sort((a, b) => a.name.localeCompare(b.name) || a.slug.localeCompare(b.slug));
  const counts = new Map();
  for (const repo of found) counts.set(repo.name, (counts.get(repo.name) ?? 0) + 1);
  return found.map((repo) => ({
    ...repo,
    label: counts.get(repo.name) > 1 ? repo.slug : repo.name,
  }));
}

// A typed path is either one checkout (absolute or relative) or a directory of
// GitHub checkouts the user can pick from.
export function inspectWorkPath(raw, cwd = process.cwd()) {
  const parsed = parseRepoInput(raw, cwd);
  if (!parsed.kind) return { ok: false, error: 'Enter a path to a repo, or a folder of GitHub repos' };
  if (parsed.kind === 'github') {
    return { ok: false, kind: 'github', error: 'The work repo must already be on this machine. Clone it yourself, then enter its path.' };
  }
  if (isGitRepo(parsed.path)) {
    const remote = githubRemote(parsed.path);
    return {
      ok: true,
      kind: 'repo',
      path: parsed.path,
      remote,
      repos: [{ name: remote?.name || basename(parsed.path), label: remote?.name || basename(parsed.path), path: parsed.path, slug: remote?.slug || '' }],
    };
  }
  if (!isDirectory(parsed.path)) return { ok: false, error: `${parsed.path} does not exist` };
  const repos = listGithubRepos(parsed.path);
  if (!repos.length) {
    return { ok: false, error: `${parsed.path} is not a git repo and has no GitHub repos inside it` };
  }
  return { ok: true, kind: 'directory', path: parsed.path, repos };
}

export function joinRepoList(paths) {
  return (paths ?? []).map((path) => String(path).trim()).filter(Boolean).join('|');
}

export function workRepos(values) {
  const listed = String(values?.AGENT_REPOS ?? '')
    .split('|')
    .map((path) => path.trim())
    .filter((path) => path && path !== 'undefined');
  if (listed.length) return listed;
  const one = String(values?.AGENT_REPO ?? '').trim();
  return one && one !== 'undefined' ? [one] : [];
}

// Cline's working directory: the repo itself, or the folder that holds every
// selected checkout so one run can edit all of them.
export function workspaceCwd(values) {
  const repos = workRepos(values);
  const workspace = String(values?.AGENT_WORKSPACE ?? '').trim();
  if (repos.length > 1 && workspace) return workspace;
  return repos[0] || String(values?.AGENT_REPO ?? '').trim();
}

// A chat session has to reach the code and the queue. When the queue repo sits
// beside the code, the session opens in the folder that holds both.
export function sessionCwd(values) {
  const code = workspaceCwd(values);
  const queue = String(values?.QUEUE_REPO ?? '').trim();
  if (!code || !queue || queue === code || queue.startsWith(`${code}/`) || code.startsWith(`${queue}/`)) return code;
  const parent = dirname(code);
  if (queue === parent || queue.startsWith(`${parent}/`)) return parent;
  return code;
}

export function parseGateMap(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return {};
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed;
  } catch {
    return {};
  }
}

export function gateFor(values, repo) {
  const mapped = parseGateMap(values?.GATE_BY_REPO)[repo];
  return String(mapped || values?.GATE_COMMAND || '').trim();
}

export function gateSummary(values) {
  const repos = workRepos(values);
  if (repos.length <= 1) return String(values?.GATE_COMMAND ?? '').trim();
  return repos.map((repo) => `${basename(repo)}: ${gateFor(values, repo) || 'true'}`).join('\n');
}
