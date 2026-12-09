import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { doctor } from '../../scripts/doctor.mjs';

function fetchImpl(url) {
  const target = String(url);
  if (target.includes('getMe')) {
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ ok: true, result: { username: 'bot' } }),
    };
  }
  if (target.includes('/key')) {
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ data: { label: 'test-key' } }),
    };
  }
  return { ok: false, status: 404, text: async () => '' };
}

async function envWith(lines) {
  const dir = await mkdtemp(join(tmpdir(), 'gatelane-doctor-'));
  const envPath = join(dir, '.env');
  const body = [
    'TELEGRAM_BOT_TOKEN=1:fake',
    'TELEGRAM_CHAT_ID=1',
    'OPENROUTER_API_KEY=sk-or-test',
    'MODEL_ORDER=openrouter',
    'TASK_SOURCE=file',
    'TASK_TIMEOUT_MINUTES=45',
    'GATE_COMMAND=true',
    ...lines,
    '',
  ].join('\n');
  await writeFile(envPath, body, { mode: 0o600 });
  return envPath;
}

function modelRow(list) {
  return list.find((item) => item.label === 'OpenRouter coding model');
}

test('doctor accepts the coding model the wizard writes', async () => {
  const envPath = await envWith(['OPENROUTER_CODING_MODEL=deepseek/deepseek-v4.1-flash-1017']);
  const row = modelRow(await doctor({ envPath, fetchImpl }));
  assert.equal(row.ok, true);
  assert.equal(row.detail, 'deepseek/deepseek-v4.1-flash-1017');
});

test('doctor still accepts a legacy OPENROUTER_MODEL', async () => {
  const envPath = await envWith(['OPENROUTER_MODEL=openai/gpt-5']);
  const row = modelRow(await doctor({ envPath, fetchImpl }));
  assert.equal(row.ok, true);
  assert.equal(row.detail, 'openai/gpt-5');
});

test('doctor checks every selected work repo', async () => {
  const root = await mkdtemp(join(tmpdir(), 'gatelane-doctor-repos-'));
  const alpha = join(root, 'alpha');
  const beta = join(root, 'beta');
  await mkdir(join(alpha, '.git'), { recursive: true });
  await mkdir(join(beta, '.git'), { recursive: true });
  const envPath = await envWith([
    `AGENT_REPO=${alpha}`,
    `AGENT_REPOS=${alpha}|${beta}`,
    `AGENT_WORKSPACE=${root}`,
    `QUEUE_REPO=${alpha}`,
    `QUEUE_FILE=QUEUE.md`,
  ]);
  await writeFile(join(alpha, 'QUEUE.md'), '### Approved for Execution\n### In Progress\n### Done\n### Backlog\n');
  const list = await doctor({ envPath, fetchImpl });
  const rows = list.filter((item) => item.label.startsWith('work repo '));
  assert.deepEqual(rows.map((item) => item.ok), [true, true]);
});

test('doctor fails when no OpenRouter model is set', async () => {
  const envPath = await envWith([]);
  const row = modelRow(await doctor({ envPath, fetchImpl }));
  assert.equal(row.ok, false);
  assert.match(row.fix, /OPENROUTER_CODING_MODEL/);
});
