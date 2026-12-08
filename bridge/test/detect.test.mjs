import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  detectGateCommand,
  detectLanguages,
  findQueueFile,
  isGitRepo,
  looksLikeQueue,
  queueSections,
  QUEUE_TEMPLATE,
  resolveRepoPath,
} from '../src/detect.mjs';

async function repo(files) {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-detect-'));
  await mkdir(join(dir, '.git'), { recursive: true });
  for (const [name, body] of Object.entries(files)) {
    await mkdir(join(dir, name, '..'), { recursive: true });
    await writeFile(join(dir, name), body);
  }
  return dir;
}

test('a git worktree is a repo, a plain folder is not', async () => {
  const dir = await repo({});
  assert.equal(isGitRepo(dir), true);
  const plain = await mkdtemp(join(tmpdir(), 'gatelane-plain-'));
  assert.equal(isGitRepo(plain), false);
});

test('the gate command follows the manifest', async () => {
  const cases = [
    [{ 'go.mod': 'module x' }, 'go test ./...'],
    [{ 'pubspec.yaml': 'name: x' }, 'flutter analyze && flutter test'],
    [{ 'Cargo.toml': '[package]' }, 'cargo test'],
    [{ 'pyproject.toml': '[tool.pytest]' }, 'pytest -q'],
    [{ 'package.json': '{"scripts":{"test":"jest"}}' }, 'npm test'],
    [{ 'package.json': '{"scripts":{"lint":"eslint ."}}' }, 'npm run lint'],
    [{ 'package.json': '{"scripts":{"test":"echo Error: no test specified && exit 1"}}' }, ''],
  ];
  for (const [files, expected] of cases) {
    const dir = await repo(files);
    assert.equal(detectGateCommand(dir), expected, JSON.stringify(files));
  }
});

test('a repo with no manifest gets no gate command', async () => {
  const dir = await repo({ 'notes.txt': 'hi' });
  assert.equal(detectGateCommand(dir), '');
  assert.deepEqual(detectLanguages(dir), []);
});

test('languages are detected for the summary', async () => {
  const dir = await repo({ 'go.mod': 'module x', 'package.json': '{}' });
  assert.deepEqual(detectLanguages(dir).sort(), ['Go', 'Node']);
});

test('queue sections are counted, and a missing heading is null', () => {
  const counts = queueSections(
    [
      '### Approved for Execution',
      '1. one',
      '2. two',
      '### In Progress',
      '1. three',
      '### Done',
      '1. four',
      '### Backlog',
      '- a bullet does not count',
      '2. five',
    ].join('\n'),
  );
  assert.deepEqual(counts, { approved: 2, inProgress: 1, done: 1, backlog: 1 });
  const partial = queueSections('### Approved for Execution\n1. one\n');
  assert.equal(partial.approved, 1);
  assert.equal(partial.inProgress, null);
});

test('the shipped template is a valid queue', () => {
  assert.equal(looksLikeQueue(QUEUE_TEMPLATE), true);
  assert.equal(looksLikeQueue('# Tasks\n'), false);
});

test('findQueueFile prefers README.md and accepts another qualified file', async () => {
  const withReadme = await repo({ 'README.md': QUEUE_TEMPLATE });
  assert.equal(findQueueFile(withReadme), 'README.md');

  const withTasks = await repo({ 'TASKS.md': QUEUE_TEMPLATE });
  assert.equal(findQueueFile(withTasks), 'TASKS.md');

  const plain = await repo({ 'README.md': '# just a readme\n' });
  assert.equal(findQueueFile(plain), '');
});

test('resolveRepoPath expands ~ and relative paths', () => {
  assert.equal(resolveRepoPath('', '/tmp'), '');
  assert.equal(resolveRepoPath('~/code/app', '/tmp'), join(process.env.HOME ?? '', 'code/app'));
  assert.equal(resolveRepoPath('sub/dir', '/tmp'), '/tmp/sub/dir');
});
