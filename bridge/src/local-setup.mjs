// Setup-time downloads for local engines: pull the model the user picked and
// start Ollama with Docker when it is not already answering. Everything runs
// through runCommand so tests can watch the exact commands.

import { spawnSync } from 'node:child_process';

import { checkLocalModel } from './probe.mjs';

// The command that downloads one model for an engine, or null when this machine
// has no way to run it (the wizard then prints the manual command).
export function pullPlan({ engine, model, binPath = '', dockerPath = '', baseUrl = '' } = {}) {
  const name = String(model ?? '').trim();
  if (!engine || !name) return null;
  if (engine.value === 'magnitude' && binPath) {
    return { command: binPath, args: ['models', 'pull', name], label: `magnitude models pull ${name}` };
  }
  if (engine.value === 'ollama') {
    if (binPath) {
      return {
        command: binPath,
        args: ['pull', name],
        label: `ollama pull ${name}`,
        env: baseUrl ? { OLLAMA_HOST: baseUrl } : null,
      };
    }
    if (dockerPath) {
      return {
        command: dockerPath,
        args: ['exec', 'gatelane-ollama', 'ollama', 'pull', name],
        label: `docker exec gatelane-ollama ollama pull ${name}`,
      };
    }
  }
  return null;
}

export function localModelManualCommand(engine, model) {
  const name = String(model ?? '').trim();
  if (!engine || !name) return '';
  if (engine.value === 'magnitude') return `magnitude models pull ${name}`;
  if (engine.value === 'ollama') return `ollama pull ${name}`;
  return '';
}

export async function ensureLocalModel({
  engine,
  model,
  present = false,
  baseUrl = '',
  prompter,
  findCommand = () => '',
  runCommand = spawnSync,
  checkLocal = checkLocalModel,
  fetchImpl = fetch,
  timeoutMs = 30 * 60_000,
  verify = true,
} = {}) {
  if (!engine || !String(model ?? '').trim()) return { ok: true, skipped: true };
  const name = String(model).trim();
  if (present) {
    prompter.ok(`Local model ready: ${name}`);
    return { ok: true, present: true };
  }
  const binName = engine.value === 'magnitude' ? 'magnitude' : engine.value === 'ollama' ? 'ollama' : '';
  const binPath = binName ? findCommand(binName) : '';
  const dockerPath = engine.value === 'ollama' ? findCommand('docker') : '';
  const plan = pullPlan({ engine, model: name, binPath, dockerPath, baseUrl });
  if (!plan) {
    const manual = localModelManualCommand(engine, name);
    prompter.warn(`${engine.label} cannot download ${name} automatically${manual ? `; run: ${manual}` : '.'}`);
    return { ok: false, reason: 'manual', missing: name };
  }
  prompter.info(`Downloading ${name} (${plan.label}); this can take a few minutes...`);
  let result;
  try {
    result = await runCommand(plan.command, plan.args, {
      encoding: 'utf8',
      timeout: timeoutMs,
      ...(plan.env ? { env: { ...process.env, ...plan.env } } : {}),
    });
  } catch (error) {
    result = { status: 1, stderr: error?.message ?? String(error) };
  }
  if (result?.status !== 0) {
    const detail =
      String(result?.stderr || result?.stdout || result?.error?.message || '')
        .trim()
        .split('\n')[0] || '';
    prompter.warn(`Could not download ${name}${detail ? `: ${detail}` : ''}.`);
    prompter.info(`Try it by hand: ${plan.label}`);
    return { ok: false, reason: 'failed', error: detail };
  }
  if (verify) {
    const check = await checkLocal(baseUrl, '', { fetchImpl }).catch(() => ({ ok: false, models: [] }));
    if (check.ok && Array.isArray(check.models) && check.models.includes(name)) {
      prompter.ok(`Local model ready: ${name}`);
      return { ok: true, pulled: true, models: check.models };
    }
    prompter.warn(`${name} downloaded, but the server at ${baseUrl} does not list it yet.`);
    return { ok: false, reason: 'not-listed', pulled: true };
  }
  prompter.ok(`Local model ready: ${name}`);
  return { ok: true, pulled: true };
}

export function startOllamaCompose({ dockerPath, stackDir, runCommand = spawnSync, timeoutMs = 15 * 60_000 } = {}) {
  if (!dockerPath) return { ok: false, error: 'docker is not installed' };
  let result;
  try {
    result = runCommand(dockerPath, ['compose', 'up', '-d'], {
      cwd: stackDir || undefined,
      encoding: 'utf8',
      timeout: timeoutMs,
    });
  } catch (error) {
    return { ok: false, error: error?.message ?? String(error) };
  }
  if (result?.status !== 0) {
    const detail =
      String(result?.stderr || result?.stdout || result?.error?.message || '')
        .trim()
        .split('\n')[0] || '';
    return { ok: false, error: detail || 'docker compose up failed' };
  }
  return { ok: true };
}