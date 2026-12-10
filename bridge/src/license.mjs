// The wizard's view of the license service, and the check every bridge runs when
// it starts. The first bot token on an install is free and is registered here,
// so deleting a local file cannot mint a second one. The URL is the VPS.
// Override it with GATELANE_LICENSE_URL in tests.

import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ensureInstallId } from './instances.mjs';

export const LICENSE_URL = 'https://gatelane.net';

// One free bot token per machine, stored here and not under GATELANE_HOME, so a
// second checkout or a redirected home cannot mint another free bridge.
export function seatDirectory(dir) {
  return dir || join(homedir(), '.config', 'gatelane');
}

export function tokenMark(token) {
  return createHash('sha256').update(String(token ?? '')).digest('hex');
}

export function licenseBase(env = process.env) {
  return String(env.GATELANE_LICENSE_URL || LICENSE_URL || '').replace(/\/$/, '');
}

export async function getAllowance(base, installId, fetchImpl = fetch) {
  const response = await fetchImpl(`${base}/v1/allowance?install_id=${encodeURIComponent(installId)}`);
  const body = await readJson(response);
  if (!response.ok) return { ok: false, error: body.error || `license service returned ${response.status}` };
  const allowedExtra = Number(body.allowedExtra) || 0;
  return {
    ok: true,
    allowedExtra,
    maxBridges: Number(body.maxBridges) || 1 + allowedExtra,
    usedExtra: Number(body.usedExtra) || 0,
    blocked: Boolean(body.blocked),
  };
}

// Tell the license service which bot token is this install's free bridge.
// The first token it stores is free. A different token is not.
export async function registerFree({ token, seatDir, claim = true, fetchImpl = fetch, licenseUrl, env = process.env } = {}) {
  if (!token) return { ok: false, error: 'This bridge has no bot token.' };
  const dir = seatDirectory(seatDir);
  const base = String(licenseUrl ?? licenseBase(env)).replace(/\/$/, '');
  if (!base) return { ok: false, error: 'The license service URL is not set.' };
  const installId = await ensureInstallId(dir);
  let response;
  try {
    response = await (fetchImpl || fetch)(`${base}/v1/free`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ installId, tokenMark: tokenMark(token), claim: claim !== false }),
    });
  } catch (error) {
    return { ok: false, error: `Could not reach the license service (${error?.message || error}).` };
  }
  const body = await readJson(response);
  if (!response.ok) return { ok: false, error: body.error || `license service returned ${response.status}` };
  const allowedExtra = Number(body.allowedExtra) || 0;
  return {
    ok: true,
    free: Boolean(body.free),
    allowedExtra,
    maxBridges: Number(body.maxBridges) || 1 + allowedExtra,
    blocked: Boolean(body.blocked),
  };
}

export async function rememberFreeMark(dir, token) {
  const seatDir = seatDirectory(dir);
  await mkdir(seatDir, { recursive: true });
  await writeFile(freeMarkPath(seatDir), `${tokenMark(token)}\n`, { mode: 0o600 });
}

export async function startCheckout(base, installId, quantity, fetchImpl = fetch) {
  const response = await fetchImpl(`${base}/v1/checkout`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ installId, quantity }),
  });
  const body = await readJson(response);
  if (!response.ok) return { ok: false, error: body.error || `license service returned ${response.status}` };
  return {
    ok: true,
    alreadyAllowed: Boolean(body.alreadyAllowed),
    url: body.url || '',
    portalUrl: body.portalUrl || '',
    allowedExtra: Number(body.allowedExtra) || 0,
  };
}

function freeMarkPath(dir) {
  return join(dir, 'free-bridge');
}

function paidSeatDir(dir) {
  return join(dir, 'paid-seats');
}

async function readFreeMark(dir) {
  try {
    return String(await readFile(freeMarkPath(dir), 'utf8')).trim();
  } catch {
    return '';
  }
}

// The first token to claim this machine owns the free bridge. A later token does not.
export async function claimFreeMark(dir, token) {
  const seatDir = seatDirectory(dir);
  const mark = tokenMark(token);
  if (!mark) return { free: false, mark: '' };
  await mkdir(seatDir, { recursive: true });
  try {
    await writeFile(freeMarkPath(seatDir), `${mark}\n`, { flag: 'wx', mode: 0o600 });
    return { free: true, mark };
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
  }
  const existing = await readFreeMark(seatDir);
  return { free: existing === mark, mark };
}

export async function paidSeatCount(dir) {
  return (await listPaidMarks(seatDirectory(dir))).length;
}

async function listPaidMarks(dir) {
  try {
    const names = await readdir(paidSeatDir(dir));
    return names.filter((name) => /^[0-9a-f]{64}$/.test(name)).sort();
  } catch {
    return [];
  }
}

function seatError(needed, allowed) {
  return `This bridge needs a seat (${needed} extra on this machine, ${allowed} paid).`;
}

// A token that is not the free one takes one paid slot stored on the license
// service. A local file cannot raise that count, and two machines that share an
// install id share the same slots.
export async function holdPaidSeat({
  token,
  seatDir,
  fetchImpl = fetch,
  licenseUrl,
  env = process.env,
} = {}) {
  const dir = seatDirectory(seatDir);
  const mark = tokenMark(token);
  const base = String(licenseUrl ?? licenseBase(env)).replace(/\/$/, '');
  if (!base) return { ok: false, error: 'This bridge needs a seat. The license service URL is not set.' };
  const installId = await ensureInstallId(dir);
  let response;
  try {
    response = await (fetchImpl || fetch)(`${base}/v1/seat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ installId, tokenMark: mark }),
    });
  } catch (error) {
    return { ok: false, error: `Could not reach the license service (${error?.message || error}).` };
  }
  const body = await readJson(response);
  if (!response.ok) return { ok: false, error: body.error || `license service returned ${response.status}` };
  if (body.free) return { ok: false, error: 'That bot is already the free bridge on this machine.' };
  const allowed = Number(body.allowedExtra) || 0;
  const used = Number(body.usedExtra) || 0;
  if (!body.held) return { ok: false, error: seatError(used + 1, allowed) };
  await mkdir(paidSeatDir(dir), { recursive: true });
  await writeFile(join(paidSeatDir(dir), mark), '', { mode: 0o600 });
  return { ok: true, free: false, needed: used };
}

// Every token asks the license service. The one it already stored as free may
// start. An extra bridge does not claim the free slot. A missing answer does
// not start.
export async function assertExtraSeat({
  token,
  seatDir,
  claim,
  fetchImpl = fetch,
  licenseUrl,
  env = process.env,
} = {}) {
  if (!token) return { ok: false, error: 'This bridge has no bot token, so it did not start.' };
  const dir = seatDirectory(seatDir);
  const local = await readFreeMark(dir);
  const mark = tokenMark(token);
  const mayClaim = claim !== false && (!local || local === mark);
  const registered = await registerFree({ token, seatDir: dir, claim: mayClaim, fetchImpl, licenseUrl, env });
  if (!registered.ok) return { ok: false, error: `${registered.error} It did not start.` };
  if (registered.free) {
    await rememberFreeMark(dir, token);
    return { ok: true, free: true, maxBridges: registered.maxBridges };
  }
  const paid = await holdPaidSeat({ token, seatDir: dir, fetchImpl, licenseUrl, env });
  if (!paid.ok) return { ok: false, error: `${paid.error} It did not start.` };
  return paid;
}

async function readJson(response) {
  try {
    const text = typeof response.text === 'function' ? await response.text() : '';
    return text ? JSON.parse(text) : {};
  } catch {
    return {};
  }
}
