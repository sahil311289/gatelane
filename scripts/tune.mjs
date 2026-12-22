#!/usr/bin/env node
// `make tune` - improve the queue's harness with harness2's Propose-Probe-Compose
// loop. Python sidecar lives in tools/harness2; this wrapper finds or bootstraps
// its venv (pinned to one harness2 commit) and forwards every argument.

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const HARNESS2_PIN = '6868817518876de8fd170c6a8354daca273b6191';
const HARNESS2_SPEC = `harness2 @ git+https://github.com/google-research/harness2.git@${HARNESS2_PIN}`;
const VENV = join(ROOT, 'tools', 'harness2', '.venv');
const VENV_PY = process.platform === 'win32' ? join(VENV, 'Scripts', 'python.exe') : join(VENV, 'bin', 'python');
const TUNE = join(ROOT, 'tools', 'harness2', 'tune.py');

function canImportHarness2(python) {
  return spawnSync(python, ['-c', 'import harness2'], { stdio: 'ignore' }).status === 0;
}

function bootstrap() {
  const uv = spawnSync('uv', ['--version'], { encoding: 'utf8' });
  if (uv.status !== 0) {
    console.error(
      'gatelane tune needs uv on PATH to install harness2 into tools/harness2/.venv.\n' +
        'Install it from https://docs.astral.sh/uv/getting-started/installation/ and run make tune again.',
    );
    process.exit(1);
  }
  console.error(`gatelane tune: installing harness2 into ${VENV} (first run only)...`);
  let made = spawnSync('uv', ['venv', '--python', '3.13', VENV], { stdio: 'inherit' });
  if (made.status !== 0) made = spawnSync('uv', ['venv', '--python', '3.12', VENV], { stdio: 'inherit' });
  if (made.status !== 0) {
    console.error('gatelane tune: could not create a Python 3.12/3.13 venv with uv.');
    process.exit(1);
  }
  const installed = spawnSync('uv', ['pip', 'install', '--python', VENV_PY, HARNESS2_SPEC], {
    stdio: 'inherit',
  });
  if (installed.status !== 0) {
    console.error('gatelane tune: installing harness2 failed. Check network access to GitHub.');
    process.exit(1);
  }
  return VENV_PY;
}

function resolvePython() {
  const explicit = String(process.env.GATELANE_TUNE_PYTHON || '').trim();
  if (explicit) {
    if (!existsSync(explicit) || !canImportHarness2(explicit)) {
      console.error(`gatelane tune: GATELANE_TUNE_PYTHON=${explicit} cannot import harness2.`);
      process.exit(1);
    }
    return explicit;
  }
  if (existsSync(VENV_PY) && canImportHarness2(VENV_PY)) return VENV_PY;
  return bootstrap();
}

const python = resolvePython();
const result = spawnSync(python, [TUNE, ...process.argv.slice(2)], {
  stdio: 'inherit',
  cwd: ROOT,
  env: {
    ...process.env,
    GATELANE_ROOT: ROOT,
    GATELANE_NODE: process.env.GATELANE_NODE || process.execPath,
  },
});
process.exit(result.status ?? 1);
