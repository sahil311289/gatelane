#!/usr/bin/env node
// Check OpenRouter's most popular model and switch every bridge on this machine
// to it. The bridge does this itself once a day after MODEL_SYNC_TIME
// (default 03:00); this script is the same job for cron, a terminal, or the
// Hermes cron job: `node scripts/model-sync.mjs [--env PATH] [--force] [--json]`.

import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import process from 'node:process';

import { readEnvFile } from '../bridge/src/env.mjs';
import { runModelSync } from '../bridge/src/model-sync.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv = []) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = String(argv[i] ?? '');
    if (token === '--force' || token === '-f') args.force = true;
    else if (token === '--json') args.json = true;
    else if (token === '--env') args.env = String(argv[++i] ?? '');
    else if (token.startsWith('--env=')) args.env = token.slice('--env='.length);
  }
  return args;
}

export async function main(argv = process.argv.slice(2), { fetchImpl = fetch, runCommand } = {}) {
  const args = parseArgs(argv);
  const envPath = resolve(args.env || process.env.GATELANE_ENV || join(ROOT, '.env'));
  const { values } = await readEnvFile(envPath);
  const result = await runModelSync({
    values,
    envPath,
    queueRoot: String(values.QUEUE_REPO || '').trim() || String(values.AGENT_REPO || '').trim(),
    force: Boolean(args.force),
    fetchImpl,
    hermesCommand: String(values.HERMES_COMMAND || '').trim() || 'hermes',
    ...(runCommand ? { runCommand } : {}),
  });
  if (args.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else if (result.ok && result.skipped) {
    process.stdout.write(`Not syncing: ${result.reason}.\n`);
  } else if (result.ok) {
    process.stdout.write(`${result.message}\n`);
  } else {
    process.stdout.write(`Model sync failed: ${result.error}\n`);
  }
  return result.ok ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((code) => {
    process.exitCode = code;
  }).catch((error) => {
    console.error(error?.stack ?? error);
    process.exitCode = 1;
  });
}
