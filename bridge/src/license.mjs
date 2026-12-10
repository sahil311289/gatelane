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
// A running bridge asks again once a day. A cancelled seat stops it then. If the
// server cannot be reached, it keeps going for three days after the last answer.
export const LICENSE_CHECK_MS = 24 * 60 * 60 * 1000;
export const LICENSE_GRACE_MS = 3 * 24 * 60 * 60 * 1000;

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
  if (!token) return { ok: false, reason: 'refused', error: 'This bridge has no bot token.' };
  const dir = seatDirectory(seatDir);
  const base = String(licenseUrl ?? licenseBase(env)).replace(/\/$/, '');
  if (!base) return { ok: false, reason: 'refused', error: 'The license service URL is not set.' };
  const installId = await ensureInstallId(dir);
  let response;
  try {
    response = await (fetchImpl || fetch)(`${base}/v1/free`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ installId, tokenMark: tokenMark(token), claim: claim !== false }),
    });
  } catch (error) {
    return { ok: false, reason: 'unreachable', error: `Could not reach the license service (${error?.message || error}).` };
  }
  const body = await readJson(response);
  if (!response.ok) {
    return { ok: false, reason: httpReason(response.status), error: body.error || `license service returned ${response.status}` };
  }
  const allowedExtra = Number(body.allowedExtra) || 0;
  return {
    ok: true,
    free: Boolean(body.free),
    allowedExtra,
    maxBridges: Number(body.maxBridges) || 1 + allowedExtra,
    subscriptionStatus: String(body.subscriptionStatus || ''),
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
  if (!base) return { ok: false, reason: 'refused', error: 'This bridge needs a seat. The license service URL is not set.' };
  const installId = await ensureInstallId(dir);
  let response;
  try {
    response = await (fetchImpl || fetch)(`${base}/v1/seat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ installId, tokenMark: mark }),
    });
  } catch (error) {
    return { ok: false, reason: 'unreachable', error: `Could not reach the license service (${error?.message || error}).` };
  }
  const body = await readJson(response);
  if (!response.ok) {
    return { ok: false, reason: httpReason(response.status), error: body.error || `license service returned ${response.status}` };
  }
  const subscriptionStatus = String(body.subscriptionStatus || '');
  if (body.free) {
    return { ok: false, reason: 'refused', subscriptionStatus, error: 'That bot is already the free bridge on this machine.' };
  }
  const allowed = Number(body.allowedExtra) || 0;
  const used = Number(body.usedExtra) || 0;
  if (!body.held) {
    const cancelled = subscriptionStatus === 'canceled' || subscriptionStatus === 'cancelled';
    return {
      ok: false,
      reason: 'refused',
      subscriptionStatus,
      error: cancelled
        ? 'The subscription is cancelled, so this bridge has no seat.'
        : seatError(used + 1, allowed),
    };
  }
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
  if (!token) return { ok: false, reason: 'refused', error: 'This bridge has no bot token, so it did not start.' };
  const dir = seatDirectory(seatDir);
  const local = await readFreeMark(dir);
  const mark = tokenMark(token);
  const mayClaim = claim !== false && (!local || local === mark);
  const registered = await registerFree({ token, seatDir: dir, claim: mayClaim, fetchImpl, licenseUrl, env });
  if (!registered.ok) return { ...registered, error: `${registered.error} It did not start.` };
  if (registered.free) {
    await rememberFreeMark(dir, token);
    return { ok: true, free: true, maxBridges: registered.maxBridges, subscriptionStatus: registered.subscriptionStatus };
  }
  const paid = await holdPaidSeat({ token, seatDir: dir, fetchImpl, licenseUrl, env });
  if (!paid.ok) return { ...paid, error: `${paid.error} It did not start.` };
  return paid;
}

function licenseStampPath(dir) {
  return join(dir, 'license-ok');
}

export async function recordLicenseOk(dir, now = Date.now()) {
  const seatDir = seatDirectory(dir);
  await mkdir(seatDir, { recursive: true });
  await writeFile(licenseStampPath(seatDir), `${now}\n`, { mode: 0o600 });
}

export async function readLicenseOk(dir) {
  try {
    const value = Number(String(await readFile(licenseStampPath(seatDirectory(dir)), 'utf8')).trim());
    return Number.isFinite(value) ? value : 0;
  } catch {
    return 0;
  }
}

export function licenseStopMessage(result) {
  const status = String(result?.subscriptionStatus || '');
  if (status === 'canceled' || status === 'cancelled') return 'This bridge stopped. The subscription is cancelled.';
  if (result?.reason === 'unreachable') {
    return 'This bridge stopped. The license service has been unreachable for more than 3 days.';
  }
  return 'This bridge stopped. It no longer has a seat.';
}

// Ask again while the process is running. A refusal, including a cancelled
// subscription, stops it now. A silence keeps it going until the grace period
// after the last successful answer has passed.
export async function renewSeat({
  token,
  seatDir,
  claim,
  fetchImpl,
  licenseUrl,
  env,
  now = Date.now(),
  graceMs = LICENSE_GRACE_MS,
} = {}) {
  const checked = await assertExtraSeat({ token, seatDir, claim, fetchImpl, licenseUrl, env });
  if (checked.ok) {
    await recordLicenseOk(seatDir, now);
    return { ok: true, action: 'stay', free: Boolean(checked.free) };
  }
  if (checked.reason !== 'unreachable') {
    return {
      ok: false,
      action: 'stop',
      reason: checked.reason || 'refused',
      error: checked.error,
      subscriptionStatus: checked.subscriptionStatus || '',
    };
  }
  const seen = await readLicenseOk(seatDir);
  if (seen && now - seen <= graceMs) {
    return { ok: true, action: 'grace', reason: 'unreachable', error: checked.error };
  }
  return { ok: false, action: 'stop', reason: 'unreachable', error: checked.error };
}

export function scheduleLicenseCheck({ check, onStop, intervalMs = LICENSE_CHECK_MS } = {}) {
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    Promise.resolve()
      .then(() => check())
      .then((result) => {
        if (result?.action === 'stop') return onStop(result);
      })
      .catch(() => {})
      .finally(() => {
        running = false;
      });
  }, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

function httpReason(status) {
  if (status === 429 || status >= 500) return 'unreachable';
  return 'refused';
}

async function readJson(response) {
  try {
    const text = typeof response.text === 'function' ? await response.text() : '';
    return text ? JSON.parse(text) : {};
  } catch {
    return {};
  }
}
