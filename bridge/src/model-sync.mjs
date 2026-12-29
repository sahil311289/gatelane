// The daily "most popular model" check. Once a day after MODEL_SYNC_TIME
// (default 03:00 local), the bridge reads OpenRouter's public rankings page,
// takes the model at #1 by weekly token usage, and switches every model
// setting on this machine to it: every bridge's .env (the free one in the
// checkout and the paid ones under ~/.config/gatelane/bridges), the Cline
// provider settings file, and Hermes's default model. Nothing changes when
// the ranking cannot be read or the model is not in OpenRouter's live list.

import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { applyCliModel } from './cli-config.mjs';
import { parseEnv, writeEnvFile } from './env.mjs';
import { listBridgeProfileDirs, profileConfigModel } from './hermes-profile.mjs';
import { requestJson } from './http.mjs';
import { gatelaneHome, listPaidBridges } from './instances.mjs';
import { parseSortTime, stampOf } from './sort.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

export const RANKINGS_URL = 'https://openrouter.ai/rankings';
export const MODELS_URL = 'https://openrouter.ai/api/v1/models';
export const DEFAULT_MODEL_SYNC_TIME = '03:00';
export const MODEL_ENV_KEYS = ['OPENROUTER_MODEL', 'OPENROUTER_CODING_MODEL', 'OPENROUTER_SORT_MODEL'];

const RETRY_MS = 30 * 60_000;
const MODEL_ID = /^[a-z0-9][a-z0-9._~-]*\/[a-z0-9][a-z0-9._:~-]*$/i;

export function modelSyncEnabled(values = {}) {
  const raw = String(values.AUTO_MODEL_SYNC ?? process.env.AUTO_MODEL_SYNC ?? '').trim().toLowerCase();
  if (!raw) return true;
  if (['off', 'false', '0', 'no'].includes(raw)) return false;
  return true;
}

export function modelSyncTime(values = {}) {
  const parsed = parseSortTime(values.MODEL_SYNC_TIME, DEFAULT_MODEL_SYNC_TIME);
  return parsed.ok ? parsed.text : DEFAULT_MODEL_SYNC_TIME;
}

function itemUrl(entry) {
  const item = entry?.item;
  if (typeof item === 'string') return item;
  if (item && typeof item === 'object') return String(item['@id'] ?? item.url ?? entry?.url ?? '');
  return String(entry?.url ?? '');
}

// The rankings page publishes its top ten as schema.org ItemList JSON-LD
// ("Top LLMs by weekly token usage on OpenRouter"). The first entry is the
// model we want; the link itself carries the OpenRouter slug.
export function parseRankingsTopModel(html) {
  const text = String(html ?? '');
  const lists = [];
  const blocks = text.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi);
  for (const match of blocks) {
    let parsed;
    try {
      parsed = JSON.parse(match[1]);
    } catch {
      continue;
    }
    const nodes = Array.isArray(parsed) ? parsed : [parsed];
    for (const node of nodes) {
      if (!node || typeof node !== 'object') continue;
      const graph = Array.isArray(node['@graph']) ? node['@graph'] : [];
      for (const item of [node, ...graph]) {
        if (!item || typeof item !== 'object') continue;
        if (String(item['@type']) !== 'ItemList') continue;
        if (!Array.isArray(item.itemListElement) || !item.itemListElement.length) continue;
        lists.push(item);
      }
    }
  }
  if (!lists.length) return { ok: false, error: 'OpenRouter rankings page has no model list' };
  const leaderboard =
    lists.find((list) => /token/i.test(String(list.name ?? '')) || /leaderboard/i.test(String(list['@id'] ?? ''))) ??
    lists[0];
  const entries = [...leaderboard.itemListElement].sort((a, b) => {
    const pa = Number(a?.position ?? Number.MAX_SAFE_INTEGER);
    const pb = Number(b?.position ?? Number.MAX_SAFE_INTEGER);
    return pa - pb;
  });
  const first = entries[0];
  const pageItem = itemUrl(first);
  let slug = '';
  try {
    slug = decodeURIComponent(new URL(pageItem).pathname.replace(/^\/+/, '').replace(/\/+$/, ''));
  } catch {
    slug = String(pageItem).replace(/^https?:\/\/[^/]+\//, '').replace(/^\/+/, '');
  }
  slug = slug.split(/[?#]/)[0];
  if (!MODEL_ID.test(slug)) {
    return { ok: false, error: `OpenRouter rankings entry has no usable model id (got "${pageItem}")` };
  }
  const rank = Number(first?.position);
  return {
    ok: true,
    model: slug,
    name: String(first?.name ?? slug).trim() || slug,
    rank: Number.isFinite(rank) && rank > 0 ? rank : 1,
    url: pageItem,
    source: RANKINGS_URL,
  };
}

// Read the live ranking, then confirm the winner is still in the public model
// list before anyone switches to it.
export async function fetchTopModel({ fetchImpl = fetch, timeoutMs = 20_000 } = {}) {
  const page = await requestJson(RANKINGS_URL, {
    headers: { accept: 'text/html,application/xhtml+xml', 'user-agent': 'gatelane (https://github.com/sahil311289/gatelane)' },
    fetchImpl,
    timeoutMs,
  });
  if (!page.ok) {
    return { ok: false, error: `could not read OpenRouter rankings (HTTP ${page.status}${page.error ? `: ${page.error}` : ''})` };
  }
  const top = parseRankingsTopModel(page.text);
  if (!top.ok) return top;

  const models = await requestJson(MODELS_URL, {
    headers: { accept: 'application/json', 'user-agent': 'gatelane (https://github.com/sahil311289/gatelane)' },
    fetchImpl,
    timeoutMs,
  });
  if (!models.ok || !Array.isArray(models.body?.data)) {
    return { ok: false, error: `could not read OpenRouter's model list (HTTP ${models.status}${models.error ? `: ${models.error}` : ''})` };
  }
  if (!models.body.data.some((entry) => entry?.id === top.model)) {
    return { ok: false, error: `${top.model} is ranked #${top.rank} but is not in OpenRouter's live model list` };
  }
  return top;
}

export function modelSyncStatePath(queueRoot) {
  return join(String(queueRoot || '.'), '.gatelane', 'model-sync.json');
}

export async function readModelSyncState(queueRoot, { read = readFile } = {}) {
  if (!queueRoot) return {};
  try {
    const parsed = JSON.parse(await read(modelSyncStatePath(queueRoot), 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export async function writeModelSyncState(queueRoot, state, { write = writeFile, mkdirImpl = mkdir, renameImpl = rename } = {}) {
  if (!queueRoot) return null;
  const path = modelSyncStatePath(queueRoot);
  await mkdirImpl(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  await write(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  await renameImpl(tmp, path);
  return path;
}

// Once a day after the configured time. A failed check is retried after half
// an hour instead of hammering OpenRouter on every poll; a success closes the
// day out.
export function dueForModelSync({ state = {}, now = new Date(), syncTime = DEFAULT_MODEL_SYNC_TIME, retryMs = RETRY_MS } = {}) {
  const at = now instanceof Date ? now : new Date(now);
  const today = stampOf(at);
  if (state?.lastSuccessAt) {
    const successAt = new Date(state.lastSuccessAt);
    if (!Number.isNaN(successAt.getTime()) && stampOf(successAt) >= today) {
      return { due: false, reason: 'already checked today' };
    }
  }
  const parsed = parseSortTime(syncTime, DEFAULT_MODEL_SYNC_TIME);
  const time = parsed.ok ? parsed : parseSortTime(DEFAULT_MODEL_SYNC_TIME);
  const minutesNow = at.getHours() * 60 + at.getMinutes();
  const minutesAt = time.hour * 60 + time.minute;
  if (minutesNow < minutesAt) return { due: false, reason: `waits until ${time.text}` };
  if (state?.lastAttemptAt) {
    const attemptAt = Date.parse(state.lastAttemptAt);
    if (Number.isFinite(attemptAt)) {
      const since = at.getTime() - attemptAt;
      if (since >= 0 && since < retryMs) return { due: false, reason: 'retrying after a failed check later' };
    }
  }
  return { due: true, at: `${today}T${time.text}`, syncTime: time.text };
}

// The free bridge's .env (its envPath) and every paid bridge's .env.
export async function listBridgeEnvPaths({ envPath = '', home = homedir(), configEnv = process.env } = {}) {
  const paths = [];
  const add = (path) => {
    const text = String(path || '').trim();
    if (!text) return;
    const full = resolve(text);
    if (!paths.includes(full)) paths.push(full);
  };
  add(envPath || join(ROOT, '.env'));
  try {
    for (const bridge of await listPaidBridges(gatelaneHome(home, configEnv))) {
      if (bridge?.envPath) add(bridge.envPath);
    }
  } catch {
    // no paid bridges directory is the normal single-bridge case
  }
  return paths;
}

export async function updateBridgeEnvModels(path, model, { read = readFile, writeEnv = writeEnvFile } = {}) {
  let raw;
  try {
    raw = await read(path, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return { path, changed: false, missing: true };
    return { path, changed: false, error: error?.message ?? String(error) };
  }
  const { values, order } = parseEnv(raw);
  if (MODEL_ENV_KEYS.every((key) => values[key] === model)) return { path, changed: false };
  for (const key of MODEL_ENV_KEYS) values[key] = model;
  await writeEnv(path, values, order);
  return { path, changed: true };
}

function hermesSetModel(command, model, runCommand, cwd = ROOT) {
  try {
    const result = runCommand(command, ['config', 'set', 'model.default', model], { encoding: 'utf8', cwd, timeout: 15_000 });
    if (result?.status === 0) return { ok: true, changed: true, command };
    const detail = String(result?.stderr || result?.stdout || '').trim().split('\n')[0];
    return { ok: false, error: detail || `exit ${result?.status ?? 'unknown'}`, command };
  } catch (error) {
    return { ok: false, error: error?.message ?? String(error), command };
  }
}

// Every bridge Hermes profile keeps its own model.default. A cloned profile can
// carry a local-only model that OpenRouter rejects, so the daily sync updates
// them along with the host Hermes config.
export async function updateBridgeProfileModels(home, model, { read = readFile, write = writeFile } = {}) {
  const results = [];
  for (const profile of listBridgeProfileDirs(home)) {
    const path = join(profile.dir, 'config.yaml');
    try {
      const before = await read(path, 'utf8');
      const after = profileConfigModel(before, model);
      if (after !== before) {
        await write(path, after, 'utf8');
        results.push({ name: profile.name, path, changed: true });
      } else {
        results.push({ name: profile.name, path, changed: false });
      }
    } catch (error) {
      results.push({ name: profile.name, path, changed: false, error: error?.message ?? String(error) });
    }
  }
  return results;
}

// Check the ranking (unless it already ran today) and switch everything.
export async function runModelSync({
  values = {},
  envPath = '',
  queueRoot = '',
  now = new Date(),
  fetchImpl = fetch,
  home = homedir(),
  configEnv = process.env,
  force = false,
  hermesCommand = '',
  runCommand = spawnSync,
  applyCliModelImpl = applyCliModel,
  writeEnv = writeEnvFile,
  write = writeFile,
  read = readFile,
  log = () => {},
} = {}) {
  const root = String(queueRoot || values.QUEUE_REPO || '').trim() || String(values.AGENT_REPO || '').trim() || ROOT;
  if (!force && !modelSyncEnabled(values)) return { ok: true, skipped: true, reason: 'automatic model sync is off' };
  const previous = await readModelSyncState(root, { read });
  const at = now instanceof Date ? now : new Date(now);
  const due = force ? { due: true, reason: 'forced' } : dueForModelSync({ state: previous, now: at, syncTime: modelSyncTime(values) });
  if (!due.due) return { ok: true, skipped: true, reason: due.reason, state: previous };
  const iso = at.toISOString();

  const top = await fetchTopModel({ fetchImpl });
  if (!top.ok) {
    const next = { ...previous, lastAttemptAt: iso, lastError: top.error };
    await writeModelSyncState(root, next, { write }).catch(() => {});
    log(`model sync: ${top.error}`);
    return { ok: false, due: true, error: top.error, state: next };
  }

  const current = String(values.OPENROUTER_CODING_MODEL || '').trim();
  const envPaths = await listBridgeEnvPaths({ envPath, home, configEnv });
  const envResults = [];
  for (const path of envPaths) {
    try {
      envResults.push(await updateBridgeEnvModels(path, top.model, { read, writeEnv }));
    } catch (error) {
      envResults.push({ path, changed: false, error: error?.message ?? String(error) });
    }
  }
  for (const key of MODEL_ENV_KEYS) values[key] = top.model;

  let cline = { ok: true, changed: 0, skipped: true };
  try {
    cline = await applyCliModelImpl({ home, provider: values.CLINE_PROVIDER || 'openrouter', model: top.model });
  } catch (error) {
    cline = { ok: false, changed: 0, error: error?.message ?? String(error) };
  }

  const command = String(hermesCommand || values.HERMES_COMMAND || 'hermes').trim() || 'hermes';
  const hermes = hermesSetModel(command, top.model, runCommand);
  const profiles = await updateBridgeProfileModels(home, top.model, { read, write });

  const changedFiles = envResults.filter((row) => row.changed).map((row) => row.path);
  const changedProfiles = profiles.filter((row) => row.changed).map((row) => row.path);
  const warnings = [];
  for (const row of envResults) if (row.error) warnings.push(`${row.path}: ${row.error}`);
  for (const row of profiles) if (row.error) warnings.push(`${row.path}: ${row.error}`);
  if (cline?.ok === false) warnings.push(`Cline settings: ${cline.error}`);
  if (hermes.ok === false) warnings.push(`Hermes model.default: ${hermes.error}`);

  const next = {
    ...previous,
    lastAttemptAt: iso,
    lastSuccessAt: iso,
    model: top.model,
    name: top.name,
    rank: top.rank,
    previousModel: current || String(previous.model || ''),
    changedFiles,
    changedProfiles,
    cline: { ok: cline?.ok !== false, changed: Number(cline?.changed ?? 0), ...(cline?.error ? { error: cline.error } : {}) },
    hermes: { ok: hermes.ok, changed: Boolean(hermes.changed), ...(hermes.error ? { error: hermes.error } : {}) },
    lastError: '',
  };
  await writeModelSyncState(root, next, { write }).catch(() => {});

  const switched =
    changedFiles.length > 0 ||
    changedProfiles.length > 0 ||
    Number(cline?.changed ?? 0) > 0 ||
    Boolean(hermes.changed) ||
    (current && current !== top.model);
  const meta = `OpenRouter's most popular model is ${top.name || top.model} (${top.model}, #${top.rank} by weekly tokens)`;
  const warningText = warnings.length ? `\nWarnings: ${warnings.join('; ')}` : '';
  const message = switched
    ? `Model sync: ${meta}. Switched ${changedFiles.length + changedProfiles.length} bridge config(s) to it.${warningText}`
    : `Model sync: already on ${meta}.${warningText}`;
  log(message);
  return {
    ok: true,
    due: true,
    model: top.model,
    name: top.name,
    rank: top.rank,
    previousModel: next.previousModel,
    changed: Boolean(switched),
    changedFiles,
    changedProfiles,
    envResults,
    profiles,
    cline,
    hermes,
    warnings,
    state: next,
    message,
  };
}
