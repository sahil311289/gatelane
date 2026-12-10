// What the wizard can work out by looking at your machine, so you are not asked
// for something that is already on disk.

import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

export const QUEUE_SECTIONS = ['Approved for Execution', 'In Progress', 'Done', 'Backlog'];

export const QUEUE_TEMPLATE = `# Tasks

Sole source of truth for what gets built. New tasks go at the bottom of their section.

### Approved for Execution

### In Progress

Nothing in progress.

### Done

### Backlog

1. Example: add a health endpoint. Delete this line.
`;

export function isDirectory(path) {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

// A worktree's .git is a file, so check for either.
export function isGitRepo(dir) {
  if (!isDirectory(dir)) return false;
  return existsSync(join(dir, '.git'));
}

export function resolveRepoPath(input, cwd = process.cwd()) {
  const raw = String(input ?? '').trim();
  if (!raw) return '';
  const expanded = raw.startsWith('~') ? join(process.env.HOME ?? '', raw.slice(1)) : raw;
  return resolve(cwd, expanded);
}

// The gate command for a repo, in the order that matters: a repo with several
// manifests gets the one whose test suite covers the most.
export function detectGateCommand(dir) {
  const has = (name) => existsSync(join(dir, name));
  if (has('go.mod')) return 'go test ./...';
  if (has('pubspec.yaml')) return 'flutter analyze && flutter test';
  if (has('Cargo.toml')) return 'cargo test';
  if (has('pyproject.toml') || has('setup.py') || has('pytest.ini') || has('tox.ini')) return 'pytest -q';
  if (has('Gemfile') && existsSync(join(dir, 'spec'))) return 'bundle exec rspec';
  if (has('package.json')) return packageGate(dir);
  if (has('Makefile')) return 'make test';
  return '';
}

function packageGate(dir) {
  try {
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    const test = pkg?.scripts?.test;
    if (typeof test === 'string' && test.trim() && !test.includes('no test specified')) return 'npm test';
    if (pkg?.scripts?.lint) return 'npm run lint';
    if (pkg?.scripts?.build) return 'npm run build';
  } catch {
    // a broken package.json is the repo's problem, not the wizard's
  }
  return '';
}

export function detectLanguages(dir) {
  const found = new Set();
  const check = [
    ['go.mod', 'Go'],
    ['pubspec.yaml', 'Dart'],
    ['package.json', 'Node'],
    ['Cargo.toml', 'Rust'],
    ['pyproject.toml', 'Python'],
    ['setup.py', 'Python'],
    ['Gemfile', 'Ruby'],
    ['composer.json', 'PHP'],
    ['pom.xml', 'Java'],
    ['build.gradle', 'Java'],
    ['Makefile', 'Make'],
  ];
  for (const [file, language] of check) {
    if (existsSync(join(dir, file))) found.add(language);
  }
  return [...found];
}

export const QUEUE_FILE_CANDIDATES = ['README.md', 'QUEUE.md', 'TASKS.md', 'docs/QUEUE.md'];

export function findQueueFile(dir) {
  for (const name of QUEUE_FILE_CANDIDATES) {
    const path = join(dir, name);
    if (!existsSync(path)) continue;
    const text = readFileSync(path, 'utf8');
    if (queueSections(text).approved !== null) return name;
  }
  return '';
}

// Counts the entries under each queue heading. null means the heading is
// missing, which is what makes a file not a queue.
export function queueSections(text) {
  const lines = String(text ?? '').split('\n');
  const out = { approved: null, inProgress: null, done: null, backlog: null };
  const keyOf = {
    'approved for execution': 'approved',
    'in progress': 'inProgress',
    done: 'done',
    backlog: 'backlog',
  };
  let current = null;
  for (const line of lines) {
    const heading = /^###\s+(.+?)\s*$/.exec(line);
    if (heading) {
      current = keyOf[heading[1].toLowerCase()] ?? null;
      if (current && out[current] === null) out[current] = 0;
      continue;
    }
    if (!current) continue;
    if (/^\d+\.\s+\S/.test(line.trim())) out[current] += 1;
  }
  return out;
}

export function looksLikeQueue(text) {
  const sections = queueSections(text);
  return QUEUE_SECTIONS.every((name) => {
    const key = {
      'Approved for Execution': 'approved',
      'In Progress': 'inProgress',
      Done: 'done',
      Backlog: 'backlog',
    }[name];
    return sections[key] !== null;
  });
}
