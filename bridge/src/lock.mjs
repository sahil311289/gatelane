// One process per bot token on this machine. Two pollers split updates and
// Telegram answers both with 409 Conflict; a pid lock stops that before the poll
// starts. A lock whose pid is gone is stale and is taken over.

import { createHash } from 'node:crypto';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';

import { homedir } from 'node:os';

import { isAlive } from './daemon.mjs';

// Hermes' own per-bot token lock lives in a shared machine directory. A
// standalone bridge profile gateway would otherwise poll the same bot the
// bridge already polls and Telegram answers both with 409. Holding the Hermes
// lock with metadata.owner_kind=process tells that gateway the token belongs
// to an external poller, so it stays alive for cron jobs and delivers through
// its standalone sender without calling getUpdates.
export function hermesLockDir({ env = process.env, home = homedir() } = {}) {
  if (env.HERMES_GATEWAY_LOCK_DIR) return String(env.HERMES_GATEWAY_LOCK_DIR);
  const xdg = String(env.XDG_STATE_HOME ?? '');
  if (xdg && isAbsolute(xdg)) return join(xdg, 'hermes', 'gateway-locks');
  return join(String(home || homedir()), '.local', 'state', 'hermes', 'gateway-locks');
}

export function hermesLockPathFor({ dir, token }) {
  const hash = createHash('sha256').update(String(token ?? '')).digest('hex').slice(0, 16);
  return join(dir || '.', `telegram-bot-token-${hash}.lock`);
}

export async function acquireHermesBotLock({
  token,
  profileHome = '',
  profileName = '',
  dir,
  pid = process.pid,
  env = process.env,
  home = homedir(),
  read = readFile,
  write = writeFile,
  mkdirImpl = mkdir,
  alive = isAlive,
} = {}) {
  if (!String(token ?? '').trim()) return { ok: true, path: '', skipped: true };
  const lockDir = dir || hermesLockDir({ env, home });
  const path = hermesLockPathFor({ dir: lockDir, token });
  try {
    const existing = JSON.parse(String(await read(path, 'utf8')));
    if (
      existing?.kind === 'gatelane-bridge'
      && Number(existing?.pid) !== Number(pid)
      && Number(existing?.pid) > 0
      && alive(Number(existing.pid))
    ) {
      return { ok: false, path, pid: Number(existing.pid), error: `another bridge already owns this bot token (pid ${existing.pid})` };
    }
  } catch {
    // no lock yet, or it belongs to a Hermes gateway (which we are replacing)
  }
  const record = {
    pid,
    kind: 'gatelane-bridge',
    argv: ['bridge'],
    start_time: null,
    hermes_home: profileHome,
    pidns: null,
    scope: 'telegram-bot-token',
    identity_hash: createHash('sha256').update(String(token)).digest('hex').slice(0, 16),
    metadata: { owner_kind: 'process', platform: 'telegram' },
    updated_at: new Date().toISOString(),
    ...(profileName ? { profile: profileName } : {}),
  };
  await mkdirImpl(dirname(path), { recursive: true });
  await write(path, JSON.stringify(record), { mode: 0o600 });
  return { ok: true, path };
}

export async function releaseHermesBotLock(path, { pid = process.pid, read = readFile, unlinkImpl = unlink } = {}) {
  if (!path) return;
  try {
    const parsed = JSON.parse(String(await read(path, 'utf8')));
    if (Number(parsed?.pid) !== Number(pid)) return;
  } catch {
    return;
  }
  await unlinkImpl(path).catch(() => {});
}

export function releaseHermesBotLockSync(path, { pid = process.pid, readSync, unlinkSync } = {}) {
  if (!path) return;
  try {
    const parsed = JSON.parse(String(readSync(path, 'utf8')));
    if (Number(parsed?.pid) !== Number(pid)) return;
    unlinkSync(path);
  } catch {
    // missing or not ours
  }
}

export function lockPathFor({ dir, token }) {
  const hash = createHash('sha256').update(String(token ?? '')).digest('hex').slice(0, 16);
  return join(dir || '.', 'locks', `bot-${hash}.lock`);
}

export async function acquireBotLock({
  dir,
  token,
  pid = process.pid,
  alive = isAlive,
  read = readFile,
  write = writeFile,
  mkdirImpl = mkdir,
} = {}) {
  if (!String(token ?? '').trim()) return { ok: true, path: '', skipped: true };
  const path = lockPathFor({ dir, token });
  try {
    const existing = Number(String(await read(path, 'utf8')).trim());
    if (Number.isInteger(existing) && existing > 0 && existing !== pid && alive(existing)) {
      return {
        ok: false,
        path,
        pid: existing,
        error: `another bridge is already polling this bot token (pid ${existing})`,
      };
    }
  } catch {
    // no lock yet, or it was removed
  }
  await mkdirImpl(dirname(path), { recursive: true });
  await write(path, `${pid}\n`);
  return { ok: true, path };
}

export async function releaseBotLock(path, { unlinkImpl = unlink } = {}) {
  if (!path) return;
  await unlinkImpl(path).catch(() => {});
}
