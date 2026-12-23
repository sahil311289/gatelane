import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  CODEGRAPH_MCP_SERVER,
  codeGraphMcpSettingsPath,
  codeGraphNote,
  ensureCodeGraphHermesMcp,
  ensureCodeGraphMcp,
  hasCodeGraphIndex,
  indexCodeGraphRepo,
  installCodeGraph,
  syncCodeGraphRepo,
} from '../src/codegraph.mjs';
import { runStart } from '../src/runs.mjs';

async function indexedRepo() {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-cg-'));
  await mkdir(join(dir, '.codegraph'), { recursive: true });
  await writeFile(join(dir, '.codegraph', 'codegraph.db'), 'sqlite');
  return dir;
}

test('a repo is indexed only when .codegraph/codegraph.db exists', async () => {
  const plain = await mkdtemp(join(tmpdir(), 'gatelane-cg-plain-'));
  assert.equal(hasCodeGraphIndex(plain), false);
  assert.equal(codeGraphNote([plain]), '');
  assert.equal(codeGraphNote([]), '');
  assert.equal(codeGraphNote(null), '');

  const indexed = await indexedRepo();
  assert.equal(hasCodeGraphIndex(indexed), true);
  const note = codeGraphNote([indexed]);
  assert.match(note, /This repository has a CodeGraph index\./);
  assert.match(note, /codegraph_explore/);
  assert.match(note, /Exclude `\.codegraph` from any text search\./);
});

test('with several repos the note names only the indexed ones', async () => {
  const indexed = await indexedRepo();
  const plain = await mkdtemp(join(tmpdir(), 'gatelane-cg-plain-'));
  const note = codeGraphNote([indexed, plain]);
  assert.match(note, /Repositories with a CodeGraph index:/);
  assert.ok(note.includes(indexed));
  assert.ok(!note.includes(plain));
});

test('the MCP settings merge keeps other servers and is idempotent', async () => {
  const home = await mkdtemp(join(tmpdir(), 'gatelane-cg-home-'));
  const path = codeGraphMcpSettingsPath({ home, env: {} });
  assert.equal(path, join(home, '.cline', 'data', 'settings', 'cline_mcp_settings.json'));
  await mkdir(join(home, '.cline', 'data', 'settings'), { recursive: true });
  await writeFile(
    path,
    JSON.stringify({ mcpServers: { other: { command: 'other' } }, theme: 'dark' }, null, 2),
  );

  const first = await ensureCodeGraphMcp(path);
  assert.equal(first.ok, true);
  const saved = JSON.parse(await readFile(path, 'utf8'));
  assert.deepEqual(saved.mcpServers.other, { command: 'other' });
  assert.deepEqual(saved.mcpServers.codegraph, CODEGRAPH_MCP_SERVER);
  assert.equal(saved.theme, 'dark');

  const second = await ensureCodeGraphMcp(path);
  assert.equal(second.ok, true);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), saved);

  const custom = join(home, 'custom', 'deep', 'mcp.json');
  assert.equal((await ensureCodeGraphMcp(custom)).ok, true);
  assert.deepEqual(JSON.parse(await readFile(custom, 'utf8')).mcpServers.codegraph, CODEGRAPH_MCP_SERVER);
  assert.equal(
    codeGraphMcpSettingsPath({ home, env: { CLINE_MCP_SETTINGS_PATH: '/tmp/custom-mcp.json' } }),
    '/tmp/custom-mcp.json',
  );
});

test('a malformed MCP settings file is left alone and reported', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-cg-bad-'));
  const path = join(dir, 'cline_mcp_settings.json');
  await writeFile(path, '{ not json');
  const result = await ensureCodeGraphMcp(path);
  assert.equal(result.ok, false);
  assert.match(result.error, /JSON/);
  assert.equal(await readFile(path, 'utf8'), '{ not json');
});

test('the Hermes MCP wiring adds codegraph with a non-interactive yes', () => {
  const calls = [];
  const result = ensureCodeGraphHermesMcp({
    command: '/opt/hermes',
    env: { PATH: '/bin' },
    runCommand: (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      return { status: 0, stdout: '', stderr: '' };
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.server, 'codegraph');
  assert.equal(calls[0].cmd, '/opt/hermes');
  assert.deepEqual(calls[0].args, [
    'mcp', 'add', 'codegraph',
    '--command', 'codegraph',
    '--args', 'serve', '--mcp', '--no-telemetry',
  ]);
  assert.equal(calls[0].opts.input, 'y\n');
  assert.equal(calls[0].opts.env.PATH, '/bin');

  const failed = ensureCodeGraphHermesMcp({
    runCommand: () => ({ status: 1, stderr: 'unknown command mcp\nmore' }),
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.error, 'unknown command mcp');
});

test('index, sync and install run the documented commands with telemetry off', () => {
  const calls = [];
  const runCommand = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    return { status: 0, stdout: '', stderr: '' };
  };
  indexCodeGraphRepo('/repo', { runCommand, env: { PATH: '/bin' } });
  syncCodeGraphRepo('/repo', { runCommand, env: { PATH: '/bin' } });
  installCodeGraph({ runCommand, env: { PATH: '/bin' } });

  assert.equal(calls[0].cmd, 'codegraph');
  assert.deepEqual(calls[0].args, ['init', '-y', '--local-only']);
  assert.equal(calls[0].opts.cwd, '/repo');
  assert.equal(calls[0].opts.env.CODEGRAPH_TELEMETRY, '0');
  assert.deepEqual(calls[1].args, ['sync']);
  assert.equal(calls[1].opts.cwd, '/repo');
  assert.equal(calls[2].cmd, 'npm');
  assert.deepEqual(calls[2].args, ['i', '-g', '@colbymchenry/codegraph']);
});

test('a task prompt points at codegraph_explore only when the repo has an index', async () => {
  async function queueDir(withIndex) {
    const dir = await mkdtemp(join(tmpdir(), 'gatelane-cg-task-'));
    await writeFile(
      join(dir, 'QUEUE.md'),
      ['# Tasks', '', '### Approved for Execution', '', '1. Add a health endpoint', '', '### In Progress', '', '_Empty._', '', '### Done', '', '### Backlog', ''].join('\n'),
    );
    if (withIndex) {
      await mkdir(join(dir, '.codegraph'), { recursive: true });
      await writeFile(join(dir, '.codegraph', 'codegraph.db'), 'sqlite');
    }
    return dir;
  }
  const ran = [];
  const ctxFor = (dir) => ({
    values: {
      QUEUE_REPO: dir,
      QUEUE_FILE: 'QUEUE.md',
      AGENT_REPO: dir,
      GATE_COMMAND: 'true',
      BRANCH_PREFIX: 'agent/',
      MODEL_ORDER: 'local',
      LOCAL_LLM_BASE_URL: 'http://127.0.0.1:10100/inference',
      TOKEN_SAVINGS: 'off',
      AUTO_REFLECT: 'off',
      AUTO_TUNE: 'off',
    },
    state: {},
    log() {},
    syncRepos: async () => ({ repos: [] }),
    git: null,
    runCline: async ({ args }) => {
      ran.push(args);
      return { ok: true, output: 'did the work', exitCode: 0 };
    },
    runGate: async () => ({ ok: true, output: 'ok' }),
  });

  await runStart({ ctx: ctxFor(await queueDir(true)), target: 'next' });
  const withIndex = ran[0].at(-1);
  assert.match(withIndex, /# Code graph\n.*codegraph_explore/);
  assert.match(withIndex, /Exclude `\.codegraph` from any text search\./);

  ran.length = 0;
  await runStart({ ctx: ctxFor(await queueDir(false)), target: 'next' });
  assert.doesNotMatch(ran[0].at(-1), /# Code graph/);
});
