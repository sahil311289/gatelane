// One log file per run, so the chat can stay short and the detail still exists.
// They live under the queue repo's .gatelane folder: not in your work repo, not in
// the queue file, and easy to delete.

import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { slugify } from './validate.mjs';

export function runLogDir(values = {}) {
  const root = String(values.QUEUE_REPO || '').trim() || String(values.RUN_LOG_DIR || '').trim();
  const base = root || values.AGENT_REPO || '';
  if (!base) return '';
  return join(base, '.gatelane', 'logs');
}

export function runLogName({ at = new Date(), task = '' } = {}) {
  const stamp = new Date(at).toISOString().replace(/[:.]/g, '-').replace('T', '_').slice(0, 19);
  return `${stamp}-${slugify(task, 40) || 'task'}.log`;
}

export async function writeRunLog(values, { task, agent = '', gate = '', git = '', reply = '', at = new Date() } = {}, { write = writeFile, mkdirImpl = mkdir } = {}) {
  const dir = runLogDir(values);
  if (!dir) return { ok: false, error: 'no queue repo to keep logs in' };
  await mkdirImpl(dir, { recursive: true });
  const path = join(dir, runLogName({ at, task }));
  const body = [
    `task: ${String(task ?? '').trim()}`,
    `at: ${new Date(at).toISOString()}`,
    '',
    '## agent output',
    String(agent ?? '').trim() || '(none)',
    '',
    '## gate',
    String(gate ?? '').trim() || '(none)',
    '',
    '## git',
    String(git ?? '').trim() || '(none)',
    '',
    '## reply',
    String(reply ?? '').trim() || '(none)',
    '',
  ].join('\n');
  await write(path, body);
  return { ok: true, path };
}

export async function listRunLogs(values, { readdirImpl = readdir, statImpl = stat } = {}) {
  const dir = runLogDir(values);
  if (!dir) return [];
  let names;
  try {
    names = await readdirImpl(dir);
  } catch {
    return [];
  }
  const logs = [];
  for (const name of names) {
    if (!name.endsWith('.log')) continue;
    const path = join(dir, name);
    try {
      const info = await statImpl(path);
      logs.push({ name, path, mtimeMs: info.mtimeMs, bytes: info.size });
    } catch {
      // vanished between readdir and stat
    }
  }
  return logs.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

export async function readRunLog(path, { read = readFile, maxBytes = 64 * 1024 } = {}) {
  try {
    const text = await read(path, 'utf8');
    if (text.length <= maxBytes) return { ok: true, text };
    return { ok: true, text: `… truncated to the last ${maxBytes} bytes …\n${text.slice(-maxBytes)}` };
  } catch (error) {
    return { ok: false, error: `cannot read ${path}: ${error?.message ?? error}` };
  }
}

export function tailLines(text, lines = 60) {
  const all = String(text ?? '').trimEnd().split('\n');
  return all.length <= lines ? all.join('\n') : [`… ${all.length - lines} earlier lines …`, ...all.slice(-lines)].join('\n');
}
