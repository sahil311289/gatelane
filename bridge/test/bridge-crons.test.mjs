import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { migrateBridgeCrons, ownerBridge } from '../../scripts/bridge-crons.mjs';
import { bridgeHermesHome } from '../src/hermes.mjs';
import { updateBridgeProfileModels } from '../src/model-sync.mjs';

test('a job belongs to the bridge whose repo it works in or names', () => {
  const bridges = [
    { id: '', values: { TELEGRAM_BOT_TOKEN: '1:main' }, repos: ['/work/gatelane'] },
    { id: 'abc', values: { TELEGRAM_BOT_TOKEN: '2:job' }, repos: ['/work/JobFinder', '/work/JobFinder-queue'] },
  ];
  assert.equal(
    ownerBridge({ workdir: '/work/JobFinder', prompt: 'find jobs' }, bridges).id,
    'abc',
  );
  assert.equal(
    ownerBridge({ workdir: null, prompt: 'Work in /work/JobFinder. Read CRITERIA.md' }, bridges).id,
    'abc',
  );
  // gatelane-content is a different folder from the gatelane repo.
  assert.equal(
    ownerBridge({ workdir: null, prompt: 'save to /work/gatelane-content/used.md' }, bridges),
    null,
  );
  assert.equal(
    ownerBridge({ workdir: null, prompt: 'Read /work/gatelane/docs/ops.md' }, bridges).id,
    '',
  );
  // A job that carries its own notification routing note belongs to that bridge,
  // even when its work repo is elsewhere.
  const content = { id: 'hc', values: { TELEGRAM_BOT_TOKEN: '3:hc' }, repos: ['/work/HumanConnection'] };
  assert.equal(
    ownerBridge({
      workdir: '/work/zelo-content',
      prompt: 'Notifications: this job\'s notification must go to the HumanConnection bridge (this chat), not any other bot. Reference /work/gatelane/README.md',
    }, [...bridges, content]).id,
    'hc',
  );
});

test('migrating moves bridge crons out of the host store into the bridge profile', async () => {
  const home = await mkdtemp(join(tmpdir(), 'gatelane-crons-'));
  const bridgeValues = { TELEGRAM_BOT_TOKEN: '222:job', TELEGRAM_CHAT_ID: '8614315103' };
  const bridgeDir = bridgeHermesHome(bridgeValues, home);
  mkdirSync(join(bridgeDir, 'cron'), { recursive: true });
  const jobs = {
    jobs: [
      { id: 'job1', name: 'JobFinder cron', workdir: '/work/JobFinder', deliver: 'telegram:8614315103' },
      { id: 'main1', name: 'other', workdir: '/work/other', deliver: 'local' },
    ],
    updated_at: 'old',
  };
  const defaultPath = join(home, '.hermes', 'cron', 'jobs.json');
  mkdirSync(join(home, '.hermes', 'cron'), { recursive: true });
  writeFileSync(defaultPath, JSON.stringify(jobs));
  const bridges = [
    { id: 'abc', values: bridgeValues, repos: ['/work/JobFinder'] },
    { id: '', values: { TELEGRAM_BOT_TOKEN: '111:main' }, repos: ['/work/gatelane'] },
  ];

  const result = migrateBridgeCrons({ home, bridges, defaultJobsPath: defaultPath });
  assert.deepEqual(result.moved.map((entry) => entry.id), ['job1']);
  const remaining = JSON.parse(readFileSync(defaultPath, 'utf8')).jobs;
  assert.deepEqual(remaining.map((job) => job.id), ['main1']);
  const profileJobs = JSON.parse(readFileSync(join(bridgeDir, 'cron', 'jobs.json'), 'utf8')).jobs;
  assert.deepEqual(profileJobs.map((job) => job.id), ['job1']);

  // Running again does not duplicate or move anything else.
  const again = migrateBridgeCrons({ home, bridges, defaultJobsPath: defaultPath });
  assert.equal(again.moved.length, 0);
  assert.equal(JSON.parse(readFileSync(join(bridgeDir, 'cron', 'jobs.json'), 'utf8')).jobs.length, 1);
  assert.equal(existsSync(defaultPath), true);
});

test('updating bridge profile models replaces a local-only cloned default', async () => {
  const home = await mkdtemp(join(tmpdir(), 'gatelane-profile-models-'));
  const dir = join(home, '.hermes', 'profiles', 'gatelane-222222222222');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'config.yaml'), 'model:\n  default: qwen2.5-coder:7b\n');
  const updated = await updateBridgeProfileModels(home, 'acme/top-model');
  assert.equal(updated.length, 1);
  assert.equal(updated[0].changed, true);
  assert.match(readFileSync(join(dir, 'config.yaml'), 'utf8'), /^  default: acme\/top-model$/m);
  const again = await updateBridgeProfileModels(home, 'acme/top-model');
  assert.equal(again[0].changed, false);
});
