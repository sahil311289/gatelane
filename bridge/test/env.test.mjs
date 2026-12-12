import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parseEnv, serializeEnv, writeEnvFile, readEnvFile, envSummary } from '../src/env.mjs';

test('parseEnv reads plain, quoted and commented lines', () => {
  const { values, order } = parseEnv(
    [
      '# a comment',
      '',
      'TELEGRAM_BOT_TOKEN=123:abc',
      'AGENT_REPO="/tmp/with space"',
      "LOCAL_LLM_MODEL='qwen2.5-coder:7b'",
      'not a pair',
      '1BAD=x',
      'EXTRA_KEY=kept',
    ].join('\n'),
  );
  assert.equal(values.TELEGRAM_BOT_TOKEN, '123:abc');
  assert.equal(values.AGENT_REPO, '/tmp/with space');
  assert.equal(values.LOCAL_LLM_MODEL, 'qwen2.5-coder:7b');
  assert.equal(values.EXTRA_KEY, 'kept');
  assert.equal(values['1BAD'], undefined);
  assert.ok(order.includes('EXTRA_KEY'));
});

test('serializeEnv groups keys and keeps unknown ones last', () => {
  const text = serializeEnv(
    { TELEGRAM_CHAT_ID: '42', AGENT_REPO: '/repo', OPENROUTER_MODEL: 'm', EXTRA_KEY: 'v' },
    ['EXTRA_KEY'],
  );
  assert.match(text, /# Telegram/);
  assert.match(text, /TELEGRAM_CHAT_ID=42/);
  assert.match(text, /# Models/);
  assert.match(text, /# Kept from your previous file\nEXTRA_KEY=v/);
});

test('a deleted repo setting is not written back as the word undefined', () => {
  const text = serializeEnv(
    { AGENT_REPO: '/repo' },
    ['AGENT_REPOS', 'AGENT_WORKSPACE', 'GATE_BY_REPO'],
  );
  assert.doesNotMatch(text, /undefined/);
  assert.match(text, /AGENT_REPO=\/repo/);
  const parsed = parseEnv('AGENT_REPO=/repo\nAGENT_REPOS=undefined\nAGENT_WORKSPACE=undefined\n');
  assert.equal(parsed.values.AGENT_REPO, '/repo');
  assert.equal(parsed.values.AGENT_REPOS, undefined);
  assert.equal(parsed.values.AGENT_WORKSPACE, undefined);
});

test('writeEnvFile round-trips and is private', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-env-'));
  const path = join(dir, '.env');
  await writeEnvFile(path, { TELEGRAM_BOT_TOKEN: '1:a', GATE_COMMAND: 'go test ./...' }, []);
  const mode = (await stat(path)).mode & 0o777;
  assert.equal(mode, 0o600, 'the token file must not be world readable');
  const back = await readEnvFile(path);
  assert.equal(back.values.TELEGRAM_BOT_TOKEN, '1:a');
  assert.equal(back.values.GATE_COMMAND, 'go test ./...');
  assert.match(await readFile(path, 'utf8'), /GATE_COMMAND=go test \.\/\.\.\./);
});

test('readEnvFile returns empty values when the file is missing', async () => {
  const back = await readEnvFile('/nonexistent/gatelane/.env');
  assert.deepEqual(back.values, {});
});

test('envSummary masks the secrets to their first and last four characters', () => {
  const rows = envSummary({ TELEGRAM_BOT_TOKEN: '123456789:AAHsecretvalue', OPENROUTER_API_KEY: 'sk-or-1234567890' });
  const text = rows.map(([k, v]) => `${k}:${v}`).join('|');
  assert.ok(!text.includes('AAHsecretvalue'));
  assert.ok(!text.includes('sk-or-1234567890'));
  assert.match(text, /Bot token:1234…alue/);
  assert.match(text, /OpenRouter key:sk-o…7890/);
  assert.match(text, /Chat id:\(not set\)/);
});

test('the local model line names the engine answering it', () => {
  const rows = (values) => envSummary(values).map(([k, v]) => `${k}:${v}`).join('|');
  assert.match(
    rows({ LOCAL_LLM_BASE_URL: 'http://127.0.0.1:10100/inference', LOCAL_LLM_MODEL: 'qwen3-coder-30b' }),
    /Local model:qwen3-coder-30b on Magnitude/,
  );
  assert.match(
    rows({ LOCAL_LLM_BASE_URL: 'http://localhost:11434', LOCAL_LLM_MODEL: 'qwen2.5-coder:7b' }),
    /Local model:qwen2.5-coder:7b on Ollama/,
  );
  assert.match(rows({ LOCAL_LLM_BASE_URL: 'http://localhost:1234', LOCAL_LLM_MODEL: 'x' }), /Local model:x\|/);
});

test('a task-source token is masked, and only listed when that source is in use', () => {
  const rows = (values) => envSummary(values).map(([k, v]) => `${k}:${v}`).join('|');
  assert.match(rows({ TASK_SOURCE: 'github', GITHUB_TOKEN: 'ghp_abcdefghijklmnopqrst' }), /GitHub token:ghp_…qrst/);
  assert.match(rows({ TASK_SOURCE: 'jira', JIRA_API_TOKEN: 'ATATTsecretvalue-9876' }), /Jira token:ATAT…9876/);
  assert.doesNotMatch(rows({ TASK_SOURCE: 'file', GITHUB_TOKEN: 'ghp_abcdefghijklmnopqrst' }), /GitHub token/);
});
