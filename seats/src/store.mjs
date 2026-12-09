// One JSON file is the whole database. A seat count lives here; the bridge
// processes on someone's laptop do not. Cancelling a subscription changes this
// file, and the wizard reads it before it creates another bridge.

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export function emptyState() {
  return { installs: {}, events: [] };
}

export function seatsOf(record) {
  if (!record || record.blocked || record.refunded) return 0;
  if (record.status !== 'active' && record.status !== 'trialing') return 0;
  const quantity = Number(record.quantity);
  return Number.isInteger(quantity) && quantity > 0 ? quantity : 0;
}

export function findInstallBySubscription(state, subscriptionId) {
  if (!subscriptionId) return '';
  for (const [installId, record] of Object.entries(state.installs ?? {})) {
    if (record?.subscriptionId === subscriptionId) return installId;
  }
  return '';
}

export function ensureInstall(state, installId) {
  if (!state.installs[installId]) {
    state.installs[installId] = {
      customerId: '',
      subscriptionId: '',
      quantity: 0,
      status: '',
      blocked: false,
      refunded: false,
    };
  }
  return state.installs[installId];
}

export async function loadState(path, read = readFile) {
  try {
    const parsed = JSON.parse(await read(path, 'utf8'));
    return {
      installs: parsed.installs && typeof parsed.installs === 'object' ? parsed.installs : {},
      events: Array.isArray(parsed.events) ? parsed.events.map(String) : [],
    };
  } catch {
    return emptyState();
  }
}

export async function saveState(path, state, { write = writeFile, mkdirImpl = mkdir, renameImpl = rename } = {}) {
  await mkdirImpl(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  await write(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  await renameImpl(tmp, path);
}
