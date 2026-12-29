import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import { applyCliModel, applyCliMaxTokens, providersSettingsPath } from '../src/cli-config.mjs';
import { parseCommand } from '../src/commands.mjs';
import { parseEnv, readEnvFile, writeEnvFile } from '../src/env.mjs';
import { handleCommand } from '../src/handlers.mjs';
import { createLlm } from '../src/llm.mjs';
import {
  DEFAULT_MODEL_SYNC_TIME,
  dueForModelSync,
  fetchTopModel,
  modelSyncEnabled,
  modelSyncStatePath,
  modelSyncTime,
  parseRankingsTopModel,
  readModelSyncState,
  runModelSync,
  updateBridgeEnvModels,
  updateBridgeProfileModels,
} from '../src/model-sync.mjs';

const response = (body, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
});

function rankingsPage(entries = [
  { position: 2, name: 'Second Model', url: 'https://openrouter.ai/acme/second-model' },
  { position: 1, name: 'Top Model', url: 'https://openrouter.ai/acme/top-model' },
]) {
  const list = {
    '@context': 'https://schema.org',
    '@type': 'ItemList',
    '@id': 'https://openrouter.ai/rankings#leaderboard',
    name: 'Top LLMs by weekly token usage on OpenRouter',
    itemListElement: entries.map((entry) => ({
      '@type': 'ListItem',
      position: entry.position,
      name: entry.name,
      item: entry.url,
    })),
  };
  const org = { '@context': 'https://schema.org', '@type': 'Organization', name: 'OpenRouter' };
  return `<html><head><script type="application/ld+json">${JSON.stringify(org)}</script>
<script type="application/ld+json">${JSON.stringify(list)}</script></head><body>rankings</body></html>`;
}

function syncFetch({ top = 'acme/top-model', models = ['acme/top-model', 'other/model'], rankingsStatus = 200, modelsStatus = 200 } = {}) {
  const calls = [];
  const fetchImpl = async (url) => {
    const target = String(url);
    calls.push(target);
    if (target.includes('openrouter.ai/rankings')) {
      if (rankingsStatus !== 200) return response('nope', rankingsStatus);
      return response(rankingsPage([
        { position: 1, name: 'Top Model', url: `https://openrouter.ai/${top}` },
      ]));
    }
    if (target.includes('/api/v1/models')) {
      if (modelsStatus !== 200) return response('nope', modelsStatus);
      return response({ data: models.map((id) => ({ id })) });
    }
    return response('', 404);
  };
  return { fetchImpl, calls };
}

test('the rankings page parser takes position 1 from the leaderboard JSON-LD', () => {
  const top = parseRankingsTopModel(rankingsPage());
  assert.equal(top.ok, true);
  assert.equal(top.model, 'acme/top-model');
  assert.equal(top.name, 'Top Model');
  assert.equal(top.rank, 1);

  const single = parseRankingsTopModel(
    rankingsPage([{ position: 1, name: 'Flash', url: 'https://openrouter.ai/deepseek/deepseek-v4.1-flash-1214' }]),
  );
  assert.equal(single.model, 'deepseek/deepseek-v4.1-flash-1214');

  assert.equal(parseRankingsTopModel('<html>no rankings here</html>').ok, false);
  const bad = parseRankingsTopModel(rankingsPage([{ position: 1, name: 'Broken', url: 'https://openrouter.ai/not-a-model' }]));
  assert.equal(bad.ok, false);
  assert.match(bad.error, /no usable model id/);
});

test('fetchTopModel reads the live ranking and checks the model is still offered', async () => {
  const ok = syncFetch();
  const top = await fetchTopModel({ fetchImpl: ok.fetchImpl });
  assert.equal(top.ok, true);
  assert.equal(top.model, 'acme/top-model');
  assert.equal(ok.calls.length, 2);
  assert.match(ok.calls[0], /openrouter\.ai\/rankings$/);
  assert.match(ok.calls[1], /api\/v1\/models$/);

  const missing = syncFetch({ models: ['other/model'] });
  const notOffered = await fetchTopModel({ fetchImpl: missing.fetchImpl });
  assert.equal(notOffered.ok, false);
  assert.match(notOffered.error, /not in OpenRouter's live model list/);

  const down = syncFetch({ rankingsStatus: 503 });
  const failed = await fetchTopModel({ fetchImpl: down.fetchImpl });
  assert.equal(failed.ok, false);
  assert.match(failed.error, /could not read OpenRouter rankings/);
});

test('the daily check runs once a day after 03:00 local and backs off after a failure', () => {
  assert.equal(DEFAULT_MODEL_SYNC_TIME, '03:00');
  assert.equal(modelSyncTime({}), '03:00');
  assert.equal(modelSyncTime({ MODEL_SYNC_TIME: '6:05' }), '06:05');
  assert.equal(modelSyncTime({ MODEL_SYNC_TIME: 'nonsense' }), '03:00');

  const before = new Date(2026, 11, 27, 2, 59);
  assert.equal(dueForModelSync({ now: before }).due, false);
  const after = new Date(2026, 11, 27, 3, 1);
  assert.equal(dueForModelSync({ now: after }).due, true);

  const doneToday = { lastSuccessAt: new Date(2026, 11, 27, 3, 0, 5).toISOString() };
  assert.equal(dueForModelSync({ state: doneToday, now: after }).due, false);
  assert.match(dueForModelSync({ state: doneToday, now: after }).reason, /already checked today/);

  const yesterday = { lastSuccessAt: new Date(2026, 11, 26, 3, 0, 5).toISOString() };
  assert.equal(dueForModelSync({ state: yesterday, now: after }).due, true);

  const recentFail = { lastAttemptAt: new Date(2026, 11, 27, 2, 55).toISOString() };
  assert.equal(dueForModelSync({ state: recentFail, now: after }).due, false);
  const oldFail = { lastAttemptAt: new Date(2026, 11, 27, 2, 20).toISOString() };
  assert.equal(dueForModelSync({ state: oldFail, now: after }).due, true);
});

test('auto model sync is on by default and can be turned off', () => {
  assert.equal(modelSyncEnabled({}), true);
  assert.equal(modelSyncEnabled({ AUTO_MODEL_SYNC: 'true' }), true);
  assert.equal(modelSyncEnabled({ AUTO_MODEL_SYNC: 'off' }), false);
  assert.equal(modelSyncEnabled({ AUTO_MODEL_SYNC: 'false' }), false);
  assert.equal(modelSyncEnabled({ AUTO_MODEL_SYNC: '0' }), false);
});

test('updateBridgeEnvModels writes coding, sorting and legacy model keys and keeps the rest', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-model-env-'));
  const path = join(dir, '.env');
  await writeEnvFile(
    path,
    {
      TELEGRAM_BOT_TOKEN: '123:abc',
      AGENT_REPO: '/repo',
      OPENROUTER_CODING_MODEL: 'old/model',
      OPENROUTER_SORT_MODEL: 'old/model',
      EXTRA_KEY: 'kept',
    },
    ['EXTRA_KEY'],
  );
  const first = await updateBridgeEnvModels(path, 'acme/top-model');
  assert.equal(first.changed, true);
  const after = parseEnv(await readFile(path, 'utf8')).values;
  assert.equal(after.OPENROUTER_CODING_MODEL, 'acme/top-model');
  assert.equal(after.OPENROUTER_SORT_MODEL, 'acme/top-model');
  assert.equal(after.OPENROUTER_MODEL, 'acme/top-model');
  assert.equal(after.TELEGRAM_BOT_TOKEN, '123:abc');
  assert.equal(after.EXTRA_KEY, 'kept');
  const second = await updateBridgeEnvModels(path, 'acme/top-model');
  assert.equal(second.changed, false);
});

test('applyCliModel writes only the matching provider model and is idempotent', async () => {
  const home = await mkdtemp(join(tmpdir(), 'gatelane-cli-model-'));
  const path = providersSettingsPath(home);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(
    path,
    JSON.stringify({
      providers: {
        openrouter: { settings: { provider: 'openrouter', model: 'old/model', reasoning: { effort: 'high' } } },
        local: { settings: { provider: 'local', model: 'qwen' } },
      },
    }),
  );
  const first = await applyCliModel({ home, provider: 'openrouter', model: 'acme/top-model' });
  assert.equal(first.ok, true);
  assert.equal(first.changed, 1);
  const saved = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(saved.providers.openrouter.settings.model, 'acme/top-model');
  assert.deepEqual(saved.providers.openrouter.settings.reasoning, { effort: 'high' });
  assert.equal(saved.providers.local.settings.model, 'qwen');
  const second = await applyCliModel({ home, provider: 'openrouter', model: 'acme/top-model' });
  assert.equal(second.changed, 0);

  // The max-tokens writer still works after the shared helper was extracted.
  const cap = await applyCliMaxTokens({ home, provider: 'openrouter', maxTokens: 9000 });
  assert.equal(cap.changed, 1);
});

test('runModelSync switches every bridge env, Cline settings, Hermes default and records state', async () => {
  const root = await mkdtemp(join(tmpdir(), 'gatelane-model-sync-'));
  const home = join(root, 'home');
  const queue = join(root, 'queue');
  const repo = join(root, 'repo');
  await mkdir(queue, { recursive: true });
  await mkdir(repo, { recursive: true });
  const freeEnv = join(root, '.env');
  const paidEnv = join(home, '.config', 'gatelane', 'bridges', 'abc123', '.env');
  await mkdir(dirname(paidEnv), { recursive: true });
  const values = {
    QUEUE_REPO: queue,
    AGENT_REPO: repo,
    OPENROUTER_API_KEY: 'sk-or-test',
    OPENROUTER_CODING_MODEL: 'old/model',
    OPENROUTER_SORT_MODEL: 'old/model',
    AUTO_MODEL_SYNC: 'true',
    MODEL_SYNC_TIME: '03:00',
    AGENT_CLI: 'hermes',
    HERMES_COMMAND: 'hermes',
  };
  await writeEnvFile(freeEnv, values, []);
  await writeEnvFile(paidEnv, { ...values, AGENT_REPO: '/other/repo', TELEGRAM_BOT_TOKEN: '999:xyz' }, []);

  // A cloned bridge Hermes profile carrying the old local-only model.
  const profileDir = join(home, '.hermes', 'profiles', 'gatelane-111111111111');
  await mkdir(profileDir, { recursive: true });
  await writeFile(join(profileDir, 'config.yaml'), 'model:\n  default: qwen2.5-coder:7b\ngateway:\n  standalone: true\n');

  const clinePath = providersSettingsPath(home);
  await mkdir(dirname(clinePath), { recursive: true });
  await writeFile(
    clinePath,
    JSON.stringify({ providers: { openrouter: { settings: { provider: 'openrouter', model: 'old/model', maxTokens: 16000 } } } }),
  );

  const calls = [];
  const runCommand = (command, args) => {
    calls.push([command, ...args]);
    return { status: 0 };
  };
  const { fetchImpl, calls: fetchCalls } = syncFetch();
  const now = new Date(2026, 11, 27, 3, 1);
  const result = await runModelSync({ values, envPath: freeEnv, queueRoot: queue, home, configEnv: {}, now, fetchImpl, runCommand });
  assert.equal(result.ok, true);
  assert.equal(result.model, 'acme/top-model');
  assert.equal(result.changed, true);
  assert.equal(result.changedFiles.length, 2);
  assert.equal(result.changedProfiles.length, 1);
  assert.equal(fetchCalls.length, 2);
  assert.equal(values.OPENROUTER_CODING_MODEL, 'acme/top-model');
  assert.equal(values.OPENROUTER_SORT_MODEL, 'acme/top-model');

  for (const path of [freeEnv, paidEnv]) {
    const saved = (await readEnvFile(path)).values;
    assert.equal(saved.OPENROUTER_CODING_MODEL, 'acme/top-model');
    assert.equal(saved.OPENROUTER_SORT_MODEL, 'acme/top-model');
  }
  const paid = (await readEnvFile(paidEnv)).values;
  assert.equal(paid.TELEGRAM_BOT_TOKEN, '999:xyz');
  assert.equal(paid.AGENT_REPO, '/other/repo');

  const cline = JSON.parse(await readFile(clinePath, 'utf8'));
  assert.equal(cline.providers.openrouter.settings.model, 'acme/top-model');
  assert.equal(cline.providers.openrouter.settings.maxTokens, 16000);
  assert.match(await readFile(join(profileDir, 'config.yaml'), 'utf8'), /^  default: acme\/top-model$/m);
  assert.deepEqual(calls[0], ['hermes', 'config', 'set', 'model.default', 'acme/top-model']);

  const state = await readModelSyncState(queue);
  assert.equal(state.model, 'acme/top-model');
  assert.equal(state.rank, 1);
  assert.ok(state.lastSuccessAt);
  assert.equal(modelSyncStatePath(queue), join(queue, '.gatelane', 'model-sync.json'));

  // A second run the same day does nothing and does not hit the network.
  const second = await runModelSync({ values, envPath: freeEnv, queueRoot: queue, home, configEnv: {}, now: new Date(2026, 11, 27, 9, 0), fetchImpl, runCommand });
  assert.equal(second.ok, true);
  assert.equal(second.skipped, true);
  assert.match(second.reason, /already checked today/);
  assert.equal(fetchCalls.length, 2);
});

test('a failed ranking read leaves every model alone and retries later', async () => {
  const root = await mkdtemp(join(tmpdir(), 'gatelane-model-fail-'));
  const home = join(root, 'home');
  const queue = join(root, 'queue');
  await mkdir(queue, { recursive: true });
  const envPath = join(root, '.env');
  const values = {
    QUEUE_REPO: queue,
    AGENT_REPO: queue,
    OPENROUTER_CODING_MODEL: 'old/model',
    OPENROUTER_SORT_MODEL: 'old/model',
    AUTO_MODEL_SYNC: 'true',
  };
  await writeEnvFile(envPath, values, []);
  const { fetchImpl } = syncFetch({ rankingsStatus: 503 });
  const result = await runModelSync({
    values,
    envPath,
    queueRoot: queue,
    home,
    configEnv: {},
    now: new Date(2026, 11, 27, 3, 1),
    fetchImpl,
    runCommand: () => ({ status: 1, stderr: 'not used' }),
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /could not read OpenRouter rankings/);
  const saved = (await readEnvFile(envPath)).values;
  assert.equal(saved.OPENROUTER_CODING_MODEL, 'old/model');
  assert.equal(values.OPENROUTER_CODING_MODEL, 'old/model');
  const state = await readModelSyncState(queue);
  assert.match(state.lastError, /could not read OpenRouter rankings/);
  assert.equal(state.model, undefined, 'a failure does not record a model as current');
});

test('the daily check is off when disabled, unless it is asked for now', async () => {
  const root = await mkdtemp(join(tmpdir(), 'gatelane-model-off-'));
  const queue = join(root, 'queue');
  await mkdir(queue, { recursive: true });
  const envPath = join(root, '.env');
  const values = { QUEUE_REPO: queue, AGENT_REPO: queue, AUTO_MODEL_SYNC: 'off', OPENROUTER_CODING_MODEL: 'old/model' };
  await writeEnvFile(envPath, values, []);
  const fetch = syncFetch();
  const skipped = await runModelSync({
    values,
    envPath,
    queueRoot: queue,
    home: join(root, 'home'),
    configEnv: {},
    now: new Date(2026, 11, 27, 3, 1),
    fetchImpl: fetch.fetchImpl,
    runCommand: () => ({ status: 0 }),
  });
  assert.equal(skipped.ok, true);
  assert.equal(skipped.skipped, true);
  assert.match(skipped.reason, /off/);
  assert.equal(fetch.calls.length, 0);

  const forced = await runModelSync({
    values,
    envPath,
    queueRoot: queue,
    home: join(root, 'home'),
    configEnv: {},
    now: new Date(2026, 11, 27, 3, 1),
    fetchImpl: fetch.fetchImpl,
    runCommand: () => ({ status: 0 }),
    force: true,
  });
  assert.equal(forced.ok, true);
  assert.equal(forced.model, 'acme/top-model');
  assert.equal(fetch.calls.length, 2);
});

test('the model router can be switched while running and the chat command syncs now', async () => {
  const seen = [];
  const llm = createLlm({
    mode: 'openrouter',
    apiKey: 'sk-or-test',
    codingModel: 'old/model',
    sortModel: 'old/model',
    fetchImpl: async (url, init) => {
      seen.push(JSON.parse(init.body).model);
      return response({ choices: [{ message: { content: 'ok' } }] });
    },
  });
  await llm.chat({ messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(llm.codingModel, 'old/model');
  llm.setModels({ codingModel: 'acme/top-model', sortModel: 'acme/top-model' });
  await llm.chat({ messages: [{ role: 'user', content: 'hi' }] });
  await llm.chat({ forSort: true, messages: [{ role: 'user', content: 'order' }] });
  assert.deepEqual(seen, ['old/model', 'acme/top-model', 'acme/top-model']);

  for (const phrase of ['best model', 'bestmodel', '/bestmodel', 'sync model', 'model sync', 'top model', '/update model']) {
    assert.equal(parseCommand(phrase).kind, 'modelSync', phrase);
  }
  assert.equal(parseCommand('what is the best model for rust?').kind, 'message');

  const switched = [];
  const ctx = {
    values: {},
    llm: { setModels: (next) => switched.push(next) },
    runModelSync: async (args) => {
      assert.equal(args.force, true);
      return { ok: true, model: 'acme/top-model', message: 'Model sync: switched.' };
    },
  };
  const reply = await handleCommand({ text: 'best model', ctx });
  assert.equal(reply.reply, 'Model sync: switched.');
  assert.deepEqual(switched, [{ codingModel: 'acme/top-model', sortModel: 'acme/top-model' }]);
});
