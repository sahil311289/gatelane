// Ordering the backlog is a judgement call. `sort now` asks the sorting model,
// writes the new order into the queue, and stamps the day it ran.

import { renderStoredEntry, tidyTask } from './queue.mjs';

const SORT_MARKER = /<!--\s*gatelane:sorted\s+([0-9T:.Z-]+)\s*-->/;

export function parseSortTime(value, fallback = '06:00') {
  const raw = String(value ?? '').trim() || fallback;
  const match = /^(\d{1,2}):(\d{2})$/.exec(raw);
  if (!match) return { ok: false, error: `"${raw}" is not HH:MM` };
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return { ok: false, error: `"${raw}" is not a real time` };
  return { ok: true, hour, minute, text: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}` };
}

export function lastSortedAt(queueText) {
  const match = SORT_MARKER.exec(String(queueText ?? ''));
  return match ? match[1] : '';
}

// True when the local date has moved past the last sort and the day's sort time
// has arrived. Two runs on the same day return false for the second one.
export function dueForSort({ lastSortStamp = '', now = new Date(), sortTime = '06:00' } = {}) {
  const parsed = parseSortTime(sortTime);
  if (!parsed.ok) return { due: false, reason: parsed.error };
  const at = now instanceof Date ? now : new Date(now);
  const today = stampOf(at);
  if (lastSortStamp && lastSortStamp.slice(0, 10) >= today) {
    return { due: false, reason: 'already sorted today' };
  }
  const minutesNow = at.getHours() * 60 + at.getMinutes();
  const minutesAt = parsed.hour * 60 + parsed.minute;
  if (minutesNow < minutesAt) return { due: false, reason: `waits until ${parsed.text}` };
  return { due: true, at: `${today}T${parsed.text}`, sortTime: parsed.text };
}

export function stampOf(date) {
  const at = date instanceof Date ? date : new Date(date);
  const pad = (n) => String(n).padStart(2, '0');
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
}

// The approved block, one entry per numbered line. Multi-line entries keep their
// text; only the order and the numbers change.
export function readApproved(queueText) {
  const lines = String(queueText ?? '').split('\n');
  const start = lines.findIndex((l) => /^###\s+Approved for Execution\s*$/i.test(l));
  if (start === -1) return { ok: false, error: 'no "### Approved for Execution" section', entries: [] };
  const entries = [];
  let current = null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^###\s+/.test(line)) {
      end = i;
      break;
    }
    const numbered = /^\d+\.\s+(.*)$/.exec(line);
    if (numbered) {
      if (current) entries.push(finishApproved(current));
      current = { text: numbered[1], start: i, end: i + 1 };
      continue;
    }
    if (!current || /^<!--\s*gatelane:sorted\b/.test(line.trim())) continue;
    current.text += `\n${line.startsWith('   ') ? line.slice(3) : line}`;
    current.end = i + 1;
  }
  if (current) entries.push(finishApproved(current));
  return { ok: true, entries, sectionStart: start, sectionEnd: end };
}

function finishApproved(entry) {
  return { ...entry, text: entry.text.replace(/\s+$/u, '') };
}

// Rewrite the approved block in the given order. `order` is a permutation of the
// current entries (by their original index); anything missing keeps its place at
// the end, so a bad model answer can never lose a task.
export function reorderApproved(queueText, order, { stamp = new Date() } = {}) {
  const text = String(queueText ?? '');
  const parsed = readApproved(text);
  if (!parsed.ok) return { ok: false, error: parsed.error, text };
  const count = parsed.entries.length;
  if (count < 2) return { ok: true, text, changed: false };

  const seen = new Set();
  const ordered = [];
  for (const index of order ?? []) {
    if (Number.isInteger(index) && index >= 0 && index < count && !seen.has(index)) {
      seen.add(index);
      ordered.push(parsed.entries[index]);
    }
  }
  for (let i = 0; i < count; i += 1) {
    if (!seen.has(i)) ordered.push(parsed.entries[i]);
  }

  const after = ordered.map((entry) => tidyTask(entry.text));
  const before = parsed.entries.map((entry) => entry.text);
  const changed = before.length !== after.length || before.some((item, i) => item !== after[i]);
  const block = after.map((item, i) => renderStoredEntry(`${i + 1}. `, item)).join('\n\n');
  const lines = text.split('\n');
  const head = lines.slice(0, parsed.sectionStart + 1);
  const tail = lines.slice(parsed.sectionEnd);
  const stampLine = `<!-- gatelane:sorted ${stampIso(stamp)} -->`;
  const rebuilt = [...head, '', stampLine, '', block, ...(tail.length ? ['', ...tail] : [])].join('\n');
  return { ok: true, text: rebuilt, changed };
}

export function stampIso(date = new Date()) {
  const at = date instanceof Date ? date : new Date(date);
  const pad = (n) => String(n).padStart(2, '0');
  return `${stampOf(at)}T${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())}`;
}

// Turns a model answer ("1,4,2,3" or a JSON array of indexes) into an order.
export function parseOrderAnswer(answer, count) {
  const text = String(answer ?? '').trim();
  if (!text) return [];
  const numbers = (text.match(/\d+/g) ?? []).map(Number).filter((n) => n >= 1 && n <= count);
  return [...new Set(numbers)].map((n) => n - 1);
}
