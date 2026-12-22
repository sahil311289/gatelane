import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  autoTuneEnabled,
  autoTuneHours,
  autoTuneStatePath,
  maybeStartAutoTune,
  shouldAutoTune,
} from '../src/autotune.mjs';
import { runStart } from '../src/runs.mjs';

async function queueDir() {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-autotune-'));
  await mkdir(join(dir, '.gatelane', 'harness'), { recursive: true });
  await writeFile(
    join(dir, 'QUEUE.md'),
    ['# Tasks', '', '### Approved for Execution', '', '1. Fix the gate', '', '### In Progress', '', '_Empty._', '', '### Done', '', '### Backlog', ''].join('\n'),
  );
  return dir;
}

test('automatic tune is weekly by default and the failure/cooldown rules hold', async () => {
  assert.equal(autoTuneHours({}), 168);
  assert.equal(autoTuneHours({ AUTO_TUNE_HOURS: 'off' }), 0);
  assert.equal(autoTuneHours({ AUTO_TUNE_HOURS: '24' }), 24);
  assert.equal(autoTuneEnabled({}), true);
  assert.equal(autoTuneEnabled({ AUTO_TUNE: 'off' }), false);
  assert.equal(autoTuneEnabled({ AUTO_TUNE_HOURS: '0' }), false);

  const dir = await queueDir();
  const clean = await shouldAutoTune({ values: {}, queueRoot: dir, gatePassed: true, rework: false });
  assert.equal(clean.ok, false, 'a clean successful task does not pay for the full loop');
  const failed = await shouldAutoTune({ values: {}, queueRoot: dir, gatePassed: false, rework: false });
  assert.equal(failed.ok, true);
  assert.equal(failed.path, autoTuneStatePath(dir));

  const now = Date.UTC(2026, 11, 22, 12, 0, 0);
  await mkdir(join(dir, '.gatelane', 'tune'), { recursive: true });
  await writeFile(failed.path, `${JSON.stringify({ lastStartedAt: now })}\n`);
  const soon = await shouldAutoTune({ values: {}, queueRoot: dir, gatePassed: false, rework: false, now: now + 3600_000 });
  assert.equal(soon.ok, false);
  assert.match(soon.reason, /last automatic tune/);
  const later = await shouldAutoTune({ values: {}, queueRoot: dir, gatePassed: false, rework: false, now: now + 169 * 3600_000 });
  assert.equal(later.ok, true);
  const off = await shouldAutoTune({ values: { AUTO_TUNE_HOURS: '0' }, queueRoot: dir, gatePassed: false });
  assert.equal(off.ok, false);
});

test('maybeStartAutoTune records the run, passes explicit options and throttles', async () => {
  const dir = await queueDir();
  const spawned = [];
  const ctx = {
    envPath: '/tmp/bridge.env',
    spawnTune: async (payload) => {
      spawned.push(payload);
      return { ok: true };
    },
  };
  const values = {
    AGENT_REPO: dir,
    QUEUE_REPO: dir,
    QUEUE_FILE: 'QUEUE.md',
    GATE_COMMAND: 'make test',
    GIT_BASE_BRANCH: 'main',
  };
  const first = await maybeStartAutoTune({ values, ctx, task: 'Fix the gate', gatePassed: false });
  assert.equal(first.started, true);
  assert.equal(spawned.length, 1);
  const args = spawned[0].args;
  assert.ok(args.includes('--env'));
  assert.equal(args[args.indexOf('--env') + 1], '/tmp/bridge.env');
  assert.equal(args[args.indexOf('--queue-repo') + 1], dir);
  assert.equal(args[args.indexOf('--task') + 1], 'Fix the gate');
  assert.match(spawned[0].logPath, /\.gatelane\/tune\/auto\.log$/);
  const state = JSON.parse(await readFile(autoTuneStatePath(dir), 'utf8'));
  assert.ok(state.lastStartedAt > 0);

  const second = await maybeStartAutoTune({ values, ctx, task: 'Fix the gate', gatePassed: false });
  assert.equal(second.started, false);
  assert.match(second.reason, /last automatic tune/);
  assert.equal(spawned.length, 1);

  const noEnv = await maybeStartAutoTune({ values, ctx: { spawnTune: ctx.spawnTune }, gatePassed: false });
  assert.equal(noEnv.started, false);
});

test('a failed task starts the background tune hook and a clean one does not', async () => {
  async function run(gateOk) {
    const dir = await queueDir();
    const started = [];
    const ctx = {
      values: {
        QUEUE_REPO: dir,
        QUEUE_FILE: 'QUEUE.md',
        AGENT_REPO: dir,
        GATE_COMMAND: 'make test',
        BRANCH_PREFIX: 'agent/',
        MODEL_ORDER: 'local',
        LOCAL_LLM_BASE_URL: 'http://127.0.0.1:10100/inference',
        TOKEN_SAVINGS: 'off',
        AUTO_REFLECT: 'off',
        AUTO_TUNE_HOURS: '168',
      },
      envPath: '/tmp/bridge.env',
      state: {},
      log() {},
      syncRepos: async () => ({ repos: [] }),
      git: null,
      runCline: async () => ({ ok: true, output: 'did the work', exitCode: 0 }),
      runGate: async () => ({ ok: gateOk, output: gateOk ? 'passed' : 'failed' }),
      startAutoTune: async (payload) => {
        started.push(payload);
        return { started: true };
      },
    };
    const reply = await runStart({ ctx, target: 'next' });
    return { dir, reply, started };
  }
  const failed = await run(false);
  assert.equal(failed.started.length, 1);
  assert.equal(failed.started[0].gatePassed, false);
  assert.match(failed.reply, /Started a background harness tune for this run/);

  const clean = await run(true);
  assert.equal(clean.started.length, 0);
  assert.doesNotMatch(clean.reply, /Started a background harness tune/);
});
