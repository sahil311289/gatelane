import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { applyCliMaxTokens, cliMaxOutputTokens, providersSettingsPath } from '../src/cli-config.mjs';

test('cli output cap prefers CLI_MAX_OUTPUT_TOKENS and falls back to the chat cap', () => {
  assert.equal(cliMaxOutputTokens({}), 16_000);
  assert.equal(cliMaxOutputTokens({ CHAT_MAX_OUTPUT_TOKENS: '9000' }), 9000);
  assert.equal(cliMaxOutputTokens({ CHAT_MAX_OUTPUT_TOKENS: '9000', CLI_MAX_OUTPUT_TOKENS: '4000' }), 4000);
  assert.equal(cliMaxOutputTokens({ CLI_MAX_OUTPUT_TOKENS: '0' }), 0);
  assert.equal(cliMaxOutputTokens({ CLI_MAX_OUTPUT_TOKENS: 'nope' }), 16_000);
});

test('applyCliMaxTokens sets maxTokens on the matching provider only and is idempotent', async () => {
  const home = await mkdtemp(join(tmpdir(), 'gatelane-cli-config-'));
  const path = providersSettingsPath(home);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(
    path,
    JSON.stringify({
      providers: {
        openrouter: { settings: { provider: 'openrouter', model: 'deepseek/v4', reasoning: { effort: 'high' } } },
        OpenRouter: { settings: { provider: 'OpenRouter', model: 'other' } },
        local: { settings: { provider: 'local', model: 'qwen' } },
      },
    }),
  );
  const first = await applyCliMaxTokens({ home, provider: 'openrouter', maxTokens: 12_345 });
  assert.equal(first.ok, true);
  assert.equal(first.changed, 2);
  const saved = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(saved.providers.openrouter.settings.maxTokens, 12_345);
  assert.equal(saved.providers.openrouter.settings.model, 'deepseek/v4', 'other settings stay');
  assert.deepEqual(saved.providers.openrouter.settings.reasoning, { effort: 'high' });
  assert.equal(saved.providers.OpenRouter.settings.maxTokens, 12_345);
  assert.equal(saved.providers.local.settings.maxTokens, undefined, 'another provider is untouched');
  assert.equal((await stat(path)).mode & 0o777, 0o600);

  const second = await applyCliMaxTokens({ home, provider: 'openrouter', maxTokens: 12_345 });
  assert.equal(second.ok, true);
  assert.equal(second.changed, 0, 'a second start does not rewrite the file');

  const off = await applyCliMaxTokens({ home, provider: 'openrouter', maxTokens: 0 });
  assert.equal(off.ok, true);
  assert.equal(off.changed, 2, '0 removes the cap so the model default applies');
  const cleared = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(cleared.providers.openrouter.settings.maxTokens, undefined);
  assert.equal(cleared.providers.OpenRouter.settings.maxTokens, undefined);
  assert.equal('maxTokens' in cleared.providers.openrouter.settings, false);
});

test('applyCliMaxTokens tolerates a missing provider settings file and bad JSON', async () => {
  const home = await mkdtemp(join(tmpdir(), 'gatelane-cli-config-'));
  const missing = await applyCliMaxTokens({ home, maxTokens: 5000 });
  assert.equal(missing.ok, true);
  assert.equal(missing.missing, true);
  assert.equal(missing.changed, 0);

  const path = providersSettingsPath(home);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, '{not json');
  const bad = await applyCliMaxTokens({ home, maxTokens: 5000 });
  assert.equal(bad.ok, false);
  assert.equal(bad.changed, 0);
  assert.match(bad.error, /cannot parse/);
});
