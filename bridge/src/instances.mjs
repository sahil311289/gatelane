// Where a second bridge lives. The free bridge stays in the checkout's .env.
// Paid bridges are one directory each, so a second wizard cannot overwrite the first.

import { randomBytes, randomUUID } from 'node:crypto';
import { readdir, readFile, writeFile, mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readEnvFile } from './env.mjs';
import { bridgePaths, isAlive, readBridgePid } from './daemon.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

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

// The free bridge is the checkout's own .env; every other one is a directory under
// ~/.config/gatelane/bridges. `bridges` in the chat lists this, and the number it
// reports is what the machine is allowed to run.
export async function listBridges({ values = {}, dir = gatelaneHome(), freeEnvPath = join(ROOT, '.env') } = {}) {
  const bridges = [];
  const free = freeEnvPath ? (await readEnvFile(freeEnvPath)).values : {};
  bridges.push(describeBridge({ id: '', envPath: freeEnvPath, values: { ...free, ...values } }));
  for (const paid of await listPaidBridges(dir)) {
    const read = await readEnvFile(paid.envPath);
    bridges.push(describeBridge({ id: paid.id, envPath: paid.envPath, values: read.values }));
  }
  return bridges;
}

function describeBridge({ id, envPath, values }) {
  const { pidPath } = bridgePaths(undefined, { id });
  const pid = readBridgePid(pidPath);
  const token = String(values.TELEGRAM_BOT_TOKEN || '');
  return {
    id,
    // The free bridge has no id, and is the one started from this checkout.
    name: id || 'main',
    envPath,
    token,
    bot: token ? `${token.slice(0, 4)}…${token.slice(-4)}` : '',
    repo: values.AGENT_REPO || '',
    queue: values.QUEUE_REPO || values.AGENT_REPO || '',
    pid,
    running: isAlive(pid),
  };
}
