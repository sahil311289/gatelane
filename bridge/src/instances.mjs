// Where a second bridge lives. The free bridge stays in the checkout's .env.
// Paid bridges are one directory each, so a second wizard cannot overwrite the first.

import { randomBytes, randomUUID } from 'node:crypto';
import { readdir, readFile, writeFile, mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readEnvFile } from './env.mjs';

const INSTALL_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function gatelaneHome(home = homedir(), env = process.env) {
  return env.GATELANE_HOME || join(home, '.config', 'gatelane');
}

export function bridgeEnvPath(dir, id) {
  return join(dir, 'bridges', id, '.env');
}

export function newBridgeId() {
  return randomBytes(4).toString('hex');
}

export async function ensureInstallId(dir, { read = readFile, write = writeFile, mkdirImpl = mkdir, uuid = randomUUID } = {}) {
  const path = join(dir, 'install-id');
  try {
    const existing = String(await read(path, 'utf8')).trim();
    if (INSTALL_ID.test(existing)) return existing;
  } catch {
    // first extra bridge on this machine
  }
  const id = uuid();
  await mkdirImpl(dir, { recursive: true });
  await write(path, `${id}\n`, { mode: 0o600 });
  return id;
}

export async function listPaidBridges(dir) {
  const root = join(dir, 'bridges');
  let names = [];
  try {
    names = await readdir(root);
  } catch {
    return [];
  }
  const bridges = [];
  for (const id of names) {
    if (!/^[a-z0-9]+$/.test(id)) continue;
    const envPath = bridgeEnvPath(dir, id);
    try {
      const { values } = await readEnvFile(envPath);
      bridges.push({ id, envPath, token: values.TELEGRAM_BOT_TOKEN || '' });
    } catch {
      // a half-written directory is not a bridge
    }
  }
  return bridges;
}
