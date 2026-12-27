// Cline CLI has no --max-tokens flag, but its provider settings file carries
// `maxTokens`. Applying the bridge's output cap there gives every CLI task and
// CLI chat model call the same ceiling as a hub session instead of letting a
// runaway reply spend the model's default output budget. The daily model sync
// also writes the chosen model into the same file.

import { randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export function providersSettingsPath(home = homedir()) {
  return join(home, '.cline', 'data', 'settings', 'providers.json');
}

export function cliMaxOutputTokens(values = {}) {
  const explicit = String(values.CLI_MAX_OUTPUT_TOKENS ?? '').trim();
  const raw = explicit || String(values.CHAT_MAX_OUTPUT_TOKENS ?? '').trim();
  if (!raw) return 16_000;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 16_000;
}

export function providerSettingsMatch(key, settings, provider) {
  const want = String(provider || 'openrouter').trim().toLowerCase();
  if (!want) return false;
  const id = String(settings?.provider || '').trim().toLowerCase();
  const name = String(key || '').trim().toLowerCase();
  return id === want || name === want;
}

// Shared read-modify-write for the Cline provider settings file. `mutate`
// returns true when it changed the entry; the file is only rewritten then.
async function mutateProviderSettings({
  path,
  provider,
  mutate,
  read = readFile,
  write = writeFile,
  renameImpl = rename,
  chmodImpl = chmod,
  mkdirImpl = mkdir,
}) {
  let raw;
  try {
    raw = await read(path, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return { ok: true, changed: 0, missing: true, path };
    return { ok: false, error: error?.message ?? String(error), changed: 0, path };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return { ok: false, error: `cannot parse ${path}: ${error?.message ?? error}`, changed: 0, path };
  }
  const entries = parsed?.providers && typeof parsed.providers === 'object' ? parsed.providers : null;
  if (!entries) return { ok: true, changed: 0, missingProvider: true, path };
  let changed = 0;
  for (const [key, entry] of Object.entries(entries)) {
    if (!entry || typeof entry !== 'object') continue;
    const settings = entry.settings;
    if (!settings || typeof settings !== 'object') continue;
    if (!providerSettingsMatch(key, settings, provider)) continue;
    if (mutate(settings, entry, key)) changed += 1;
  }
  if (!changed) return { ok: true, changed: 0, path };
  try {
    await mkdirImpl(dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    await write(tmp, `${JSON.stringify(parsed, null, 2)}\n`, { mode: 0o600 });
    await renameImpl(tmp, path);
    try {
      await chmodImpl(path, 0o600);
    } catch {
      // best effort on platforms without chmod
    }
  } catch (error) {
    return { ok: false, error: error?.message ?? String(error), changed: 0, path };
  }
  return { ok: true, changed, path };
}

export async function applyCliMaxTokens({
  home = homedir(),
  provider = 'openrouter',
  maxTokens = 16_000,
  path = providersSettingsPath(home),
  read = readFile,
  write = writeFile,
  renameImpl = rename,
  chmodImpl = chmod,
  mkdirImpl = mkdir,
} = {}) {
  const cap = Math.round(Number(maxTokens));
  if (!Number.isFinite(cap) || cap < 0) return { ok: true, changed: 0, skipped: true, path };
  return mutateProviderSettings({
    path,
    provider,
    read,
    write,
    renameImpl,
    chmodImpl,
    mkdirImpl,
    mutate: (settings) => {
      if (cap === 0) {
        if (!('maxTokens' in settings)) return false;
        delete settings.maxTokens;
        return true;
      }
      if (Number(settings.maxTokens) === cap) return false;
      settings.maxTokens = cap;
      return true;
    },
  });
}

// Write the model the bridge is switching to into Cline's matching provider
// entry, so a Cline CLI run uses the same model as the bridge.
export async function applyCliModel({
  home = homedir(),
  provider = 'openrouter',
  model = '',
  path = providersSettingsPath(home),
  read = readFile,
  write = writeFile,
  renameImpl = rename,
  chmodImpl = chmod,
  mkdirImpl = mkdir,
} = {}) {
  const wanted = String(model ?? '').trim();
  if (!wanted) return { ok: true, changed: 0, skipped: true, path };
  return mutateProviderSettings({
    path,
    provider,
    read,
    write,
    renameImpl,
    chmodImpl,
    mkdirImpl,
    mutate: (settings) => {
      if (String(settings.model ?? '') === wanted) return false;
      settings.model = wanted;
      return true;
    },
  });
}
