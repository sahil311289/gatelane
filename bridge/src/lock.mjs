// One process per bot token on this machine. Two pollers split updates and
// Telegram answers both with 409 Conflict; a pid lock stops that before the poll
// starts. A lock whose pid is gone is stale and is taken over.

import { createHash } from 'node:crypto';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { isAlive } from './daemon.mjs';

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
