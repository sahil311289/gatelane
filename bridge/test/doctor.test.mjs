import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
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

test('doctor reports where queue commits go', async () => {
  const root = await mkdtemp(join(tmpdir(), 'gatelane-doctor-queue-'));
  const work = join(root, 'work');
  const queue = join(root, 'queue');
  execFileSync('git', ['init', '-q', '-b', 'main', work]);
  execFileSync('git', ['init', '-q', '-b', 'main', queue]);
  await writeFile(join(queue, 'QUEUE.md'), '### Approved for Execution\n### In Progress\n### Done\n### Backlog\n');
  const localPath = await envWith([
    `AGENT_REPO=${work}`,
    `QUEUE_REPO=${queue}`,
    'QUEUE_FILE=QUEUE.md',
    'QUEUE_PUSH=false',
    'OPENROUTER_CODING_MODEL=deepseek/deepseek-v4.1-flash-1017',
  ]);
  const local = (await doctor({ envPath: localPath, fetchImpl })).find((item) => item.label === 'queue commits');
  assert.equal(local.ok, true);
  assert.match(local.detail, /this machine/);

  const missingPath = await envWith([
    `AGENT_REPO=${work}`,
    `QUEUE_REPO=${queue}`,
    'QUEUE_FILE=QUEUE.md',
    'QUEUE_PUSH=true',
    'OPENROUTER_CODING_MODEL=deepseek/deepseek-v4.1-flash-1017',
  ]);
  const missing = (await doctor({ envPath: missingPath, fetchImpl })).find((item) => item.label === 'queue remote origin');
  assert.equal(missing.ok, false);
  assert.match(missing.fix, /QUEUE_PUSH=false/);

  execFileSync('git', ['-C', queue, 'remote', 'add', 'origin', 'https://github.com/ada/queue.git']);
  const present = (await doctor({ envPath: missingPath, fetchImpl })).find((item) => item.label === 'queue remote origin');
  assert.equal(present.ok, true);
  assert.match(present.detail, /ada\/queue/);
});

test('doctor checks an optional OpenRouter budget against the key limit', async () => {
  const listed = async (limit) => {
    const envPath = await envWith([
      'OPENROUTER_CODING_MODEL=deepseek/deepseek-v4.1-flash-1017',
      'OPENROUTER_KEY_LIMIT=20',
    ]);
    return doctor({
      envPath,
      fetchImpl: (url) => {
        if (String(url).includes('/key')) {
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ data: { label: 'test-key', limit } }),
          };
        }
        return fetchImpl(url);
      },
    });
  };
  const match = (await listed(20)).find((item) => item.label === 'OpenRouter key budget');
  assert.equal(match.ok, true);
  assert.equal(match.detail, '$20');
  const miss = (await listed(null)).find((item) => item.label === 'OpenRouter key budget');
  assert.equal(miss.ok, false);
  assert.match(miss.fix, /\$20/);
});

test('doctor fails when no OpenRouter model is set', async () => {
  const envPath = await envWith([]);
  const row = modelRow(await doctor({ envPath, fetchImpl }));
  assert.equal(row.ok, false);
  assert.match(row.fix, /OPENROUTER_CODING_MODEL/);
});
