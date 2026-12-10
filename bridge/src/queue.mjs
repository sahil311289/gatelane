// Queue edits. Every function takes the file text and returns new text, so the
// queue can be tested without touching a disk and a failed write cannot leave it
// half edited.

const HEADINGS = {
  approved: /^###\s+Approved for Execution\s*$/i,
  inProgress: /^###\s+In Progress\s*$/i,
  done: /^###\s+Done\s*$/i,
  backlog: /^###\s+Backlog\s*$/i,
};

// Splits the file into the four blocks, keeping each block's line range so an
// edit can put everything else back exactly as it was.
export function readQueue(text) {
  const lines = String(text ?? '').split('\n');
  const blocks = {};
  for (const [key, pattern] of Object.entries(HEADINGS)) {
    const start = lines.findIndex((l) => pattern.test(l));
    if (start === -1) continue;
    let end = lines.length;
    for (let i = start + 1; i < lines.length; i += 1) {
      if (/^###\s+/.test(lines[i])) {
        end = i;
        break;
      }
    }
    blocks[key] = { start, end, entries: entriesIn(lines.slice(start + 1, end)) };
  }
  return {
    ok: Object.keys(HEADINGS).every((k) => blocks[k]),
    lines,
    blocks,
    missing: Object.keys(HEADINGS).filter((k) => !blocks[k]),
  };
}

function entriesIn(blockLines) {
  const entries = [];
  let current = null;
  for (const line of blockLines) {
    // Approved, In Progress and Backlog are numbered; Done is a bullet list.
    // A blank line stays inside the task. Telegram briefs are paragraphs, and
    // closing the entry there drops the rest the next time the file is written.
    const marked = /^(\d+\.|[-*])\s+(.*)$/.exec(line);
    if (/^<!--\s*gatelane:sorted\b/.test(line.trim())) continue;
    if (marked) {
      if (current) entries.push(finishEntry(current));
      current = { text: marked[2], marker: marked[1] };
      continue;
    }
    if (!current) continue;
    current.text += `\n${unindent(line)}`;
  }
  if (current) entries.push(finishEntry(current));
  return entries;
}

// Continuation lines are indented so the file stays a list. The indent is not
// part of the task.
function unindent(line) {
  return line.startsWith('   ') ? line.slice(3) : line;
}

function finishEntry(entry) {
  return { ...entry, text: entry.text.replace(/\s+$/u, '') };
}

function renderEntry(head, text) {
  const [first, ...rest] = String(text ?? '').split('\n');
  const lines = [`${head}${first ?? ''}`];
  for (const line of rest) lines.push(line ? `   ${line}` : '');
  return lines.join('\n');
}

function blockBody(entries, { empty = '', numbered = true } = {}) {
  if (!entries.length) return empty ? ['', empty, ''] : [''];
  return [
    '',
    ...entries.flatMap((entry, i) => {
      const head = numbered ? `${i + 1}. ` : `${entry.marker && entry.marker !== '-' ? entry.marker : '-'} `;
      return [renderStoredEntry(head, entry.text), ''];
    }),
  ];
}

function sortedStamps(lines) {
  return lines.filter((line) => /^<!--\s*gatelane:sorted\b/.test(line.trim()));
}

function replaceBlock(text, key, entries, options) {
  const parsed = readQueue(text);
  if (!parsed.ok) return { ok: false, error: `queue is missing: ${parsed.missing.join(', ')}`, text };
  const block = parsed.blocks[key];
  const before = parsed.lines.slice(0, block.start + 1);
  const after = parsed.lines.slice(block.end);
  const stamps = sortedStamps(parsed.lines.slice(block.start + 1, block.end));
  const body = blockBody(entries, {
    numbered: key !== 'done',
    empty: key === 'inProgress' ? 'Nothing in progress.' : '',
    ...(options ?? {}),
  });
  const content = stamps.length ? ['', ...stamps, '', ...body.slice(1)] : body;
  return { ok: true, text: [...before, ...content, ...after].join('\n') };
}

export function nextApproved(text) {
  const parsed = readQueue(text);
  if (!parsed.ok) return { ok: false, error: `queue is missing: ${parsed.missing.join(', ')}` };
  const [first] = parsed.blocks.approved.entries;
  if (!first) return { ok: false, error: 'nothing approved yet; reply "approve N" first' };
  return { ok: true, number: 1, entry: first };
}

export function approvedAt(text, number) {
  const parsed = readQueue(text);
  if (!parsed.ok) return { ok: false, error: `queue is missing: ${parsed.missing.join(', ')}` };
  const entry = parsed.blocks.approved.entries[number - 1];
  if (!entry) return { ok: false, error: `there is no approved task ${number}` };
  return { ok: true, number, entry };
}

export function beginTask(text, entry, note) {
  const parsed = readQueue(text);
  if (!parsed.ok) return { ok: false, error: `queue is missing: ${parsed.missing.join(', ')}`, text };
  const approved = parsed.blocks.approved.entries.filter((e) => e.text !== entry.text);
  const running = runningEntries(parsed.blocks.inProgress.entries);
  const started = replaceBlock(text, 'approved', approved);
  if (!started.ok) return started;
  return replaceBlock(started.text, 'inProgress', [...running, { text: withNote(entry.text, note) }]);
}

export function finishTask(text, entry, record) {
  const parsed = readQueue(text);
  if (!parsed.ok) return { ok: false, error: `queue is missing: ${parsed.missing.join(', ')}`, text };
  const head = String(entry.text ?? '').split('\n')[0].slice(0, 80);
  const running = runningEntries(parsed.blocks.inProgress.entries);
  const match = running.find((e) => e.text.startsWith(head));
  const kept = running.filter((e) => !e.text.startsWith(head));
  const cleared = replaceBlock(text, 'inProgress', kept);
  if (!cleared.ok) return cleared;
  // Done is a log, so a finished task is written under the ones already there.
  const done = [...parsed.blocks.done.entries, { text: withNote(match?.text || entry.text, record), marker: '-' }];
  return replaceBlock(cleared.text, 'done', done, { empty: '' });
}

// Closes one in-progress task without merging. The number is its place in that
// section, the same place the chat snapshot shows.
export function completeRunning(text, number, note) {
  const parsed = readQueue(text);
  if (!parsed.ok) return { ok: false, error: `queue is missing: ${parsed.missing.join(', ')}`, text };
  const running = runningEntries(parsed.blocks.inProgress.entries);
  const entry = running[Number(number) - 1];
  if (!entry) return { ok: false, error: `there is no in-progress task ${number}`, text };
  return finishTask(text, entry, note);
}

// `done 1` closes an approved task without running it. The task keeps its brief
// and gets the same Done record a shipped task gets.
export function completeApproved(text, number, note) {
  const parsed = readQueue(text);
  if (!parsed.ok) return { ok: false, error: `queue is missing: ${parsed.missing.join(', ')}`, text };
  const entries = parsed.blocks.approved.entries;
  const index = Number(number) - 1;
  const entry = entries[index];
  if (!entry) return { ok: false, error: `there is no approved task ${number}`, text };
  const approved = entries.filter((_, i) => i !== index);
  const cleared = replaceBlock(text, 'approved', approved);
  if (!cleared.ok) return cleared;
  const done = [...parsed.blocks.done.entries, { text: withNote(entry.text, note), marker: '-' }];
  return replaceBlock(cleared.text, 'done', done, { empty: '' });
}

export function addBacklog(text, task) {
  return addToSection(text, 'backlog', [task]);
}

// Puts tasks in one section. A new task always goes to the bottom of that
// section, in the order given, so an older task keeps its place and is not
// jumped by something added later.
export function addToSection(text, section, tasks, at = 0) {
  const key = SECTION_KEYS.has(section) ? section : 'backlog';
  const parsed = readQueue(text);
  if (!parsed.ok) return { ok: false, error: `queue is missing: ${parsed.missing.join(', ')}`, text };
  const incoming = (Array.isArray(tasks) ? tasks : [tasks])
    .map((task) => String(task ?? '').trim())
    .filter(Boolean)
    .map((task) => ({ text: task, ...(key === 'done' ? { marker: '-' } : {}) }));
  if (!incoming.length) return { ok: false, error: 'nothing to add', text };
  const existing = sectionEntries(parsed, key);
  const index = at > 0 ? Math.min(existing.length, at - 1) : existing.length;
  const entries = [...existing.slice(0, index), ...incoming, ...existing.slice(index)];
  return replaceBlock(text, key, entries);
}

const SECTION_KEYS = new Set(['approved', 'inProgress', 'done', 'backlog']);

// Drops items from a section. No numbers means the whole section.
export function removeFromSection(text, section, numbers) {
  if (!SECTION_KEYS.has(section)) return { ok: false, error: 'no such section', text };
  const parsed = readQueue(text);
  if (!parsed.ok) return { ok: false, error: `queue is missing: ${parsed.missing.join(', ')}`, text };
  const entries = section === 'inProgress'
    ? runningEntries(parsed.blocks.inProgress.entries)
    : parsed.blocks[section].entries;
  if (!entries.length) return { ok: false, error: `nothing in ${section === 'inProgress' ? 'in progress' : section}`, text };
  const drop = new Set((numbers ?? []).map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 0));
  const kept = drop.size ? entries.filter((_, i) => !drop.has(i + 1)) : [];
  if (drop.size && kept.length === entries.length) return { ok: false, error: 'none of those numbers exist', text };
  const replaced = replaceBlock(text, section, kept);
  if (!replaced.ok) return replaced;
  return { ...replaced, removed: entries.length - kept.length };
}

function sectionEntries(parsed, section) {
  const entries = parsed.blocks[section].entries;
  return section === 'inProgress' ? runningEntries(entries) : entries;
}

// Moves items from any section to any section, in the order given. `at` is a
// 1-based spot in the destination; omit it and they go to the bottom. The same
// section with no spot reorders: listed numbers come first, then the rest.
export function moveTasks(text, from, to, numbers, { note = '', at = 0 } = {}) {
  if (!SECTION_KEYS.has(from) || !SECTION_KEYS.has(to)) return { ok: false, error: 'no such section', text };
  if (from === to && !(at > 0)) return reorderSection(text, from, numbers);
  const parsed = readQueue(text);
  if (!parsed.ok) return { ok: false, error: `queue is missing: ${parsed.missing.join(', ')}`, text };
  const source = sectionEntries(parsed, from);
  const seen = new Set();
  const picked = [];
  for (const number of numbers ?? []) {
    const n = Number(number);
    if (!Number.isInteger(n) || n < 1 || seen.has(n)) continue;
    const entry = source[n - 1];
    if (!entry) continue;
    seen.add(n);
    picked.push(entry);
  }
  if (!picked.length) return { ok: false, error: 'none of those numbers exist', text };
  const remaining = source.filter((_, i) => !seen.has(i + 1));
  let current = text;
  let destEntries = remaining;
  if (from !== to) {
    const cleared = replaceBlock(text, from, remaining);
    if (!cleared.ok) return cleared;
    current = cleared.text;
    const again = readQueue(current);
    if (!again.ok) return { ok: false, error: `queue is missing: ${again.missing.join(', ')}`, text };
    destEntries = sectionEntries(again, to);
  }
  const carried = picked.map((entry) => {
    const body = note ? withNote(entry.text, note) : entry.text;
    return { text: body, ...(to === 'done' ? { marker: '-' } : {}) };
  });
  const index = at > 0 ? Math.min(destEntries.length, at - 1) : destEntries.length;
  const next = [...destEntries.slice(0, index), ...carried, ...destEntries.slice(index)];
  const replaced = replaceBlock(current, to, next);
  return replaced.ok ? { ...replaced, moved: picked.length } : replaced;
}

export function reorderSection(text, section, numbers) {
  if (!SECTION_KEYS.has(section)) return { ok: false, error: 'no such section', text };
  const parsed = readQueue(text);
  if (!parsed.ok) return { ok: false, error: `queue is missing: ${parsed.missing.join(', ')}`, text };
  const entries = sectionEntries(parsed, section);
  const seen = new Set();
  const picked = [];
  for (const number of numbers ?? []) {
    const n = Number(number);
    if (!Number.isInteger(n) || n < 1 || seen.has(n)) continue;
    const entry = entries[n - 1];
    if (!entry) continue;
    seen.add(n);
    picked.push(entry);
  }
  if (!picked.length) return { ok: false, error: 'none of those numbers exist', text };
  const rest = entries.filter((_, i) => !seen.has(i + 1));
  const replaced = replaceBlock(text, section, [...picked, ...rest]);
  return replaced.ok ? { ...replaced, moved: picked.length } : replaced;
}

export function replaceTask(text, section, number, task) {
  if (!SECTION_KEYS.has(section)) return { ok: false, error: 'no such section', text };
  const body = String(task ?? '').trim();
  if (!body) return { ok: false, error: 'nothing to write', text };
  const parsed = readQueue(text);
  if (!parsed.ok) return { ok: false, error: `queue is missing: ${parsed.missing.join(', ')}`, text };
  const entries = sectionEntries(parsed, section);
  const index = Number(number) - 1;
  if (!entries[index]) {
    const label = section === 'inProgress' ? 'in-progress' : section;
    return { ok: false, error: `there is no ${label} task ${number}`, text };
  }
  const next = entries.map((entry, i) => (
    i === index ? { text: body, ...(section === 'done' ? { marker: '-' } : {}) } : entry
  ));
  return replaceBlock(text, section, next);
}

// Moves the chosen backlog numbers to the bottom of the approved list, in the
// order they were asked for, so nothing already approved is jumped.
export function approveBacklog(text, numbers) {
  const parsed = readQueue(text);
  if (!parsed.ok) return { ok: false, error: `queue is missing: ${parsed.missing.join(', ')}`, text };
  const backlog = parsed.blocks.backlog.entries;
  const picked = [];
  for (const number of numbers ?? []) {
    const entry = backlog[number - 1];
    if (entry && !picked.some((p) => p.text === entry.text)) picked.push(entry);
  }
  if (!picked.length) return { ok: false, error: 'none of those backlog numbers exist', text };
  const remaining = backlog.filter((entry) => !picked.some((p) => p.text === entry.text));
  const moved = replaceBlock(text, 'backlog', remaining, { empty: '' });
  if (!moved.ok) return moved;
  return replaceBlock(moved.text, 'approved', [...parsed.blocks.approved.entries, ...picked]);
}

// What a conversation needs in front of it: names, not only counts, and a note
// when more is approved than can run or a task is still split into chunks.
export function queueSnapshot(text, { cap = 1 } = {}) {
  const parsed = readQueue(text);
  if (!parsed.ok) return `queue is missing: ${parsed.missing.join(', ')}`;
  const running = runningEntries(parsed.blocks.inProgress.entries);
  const approved = parsed.blocks.approved.entries;
  const done = [...parsed.blocks.done.entries].reverse();
  const backlog = parsed.blocks.backlog.entries;
  const title = (entry) => taskParts(entry.text).short || String(entry.text).split('\n')[0];
  const list = (entries, limit) => entries.slice(0, limit).map((entry, i) => `${i + 1}. ${title(entry)}`).join('\n');
  const lines = [
    `approved ${approved.length} · in progress ${running.length} · done ${done.length} · backlog ${backlog.length}`,
  ];
  if (running.length) lines.push(`In progress:\n${list(running, 4)}`);
  if (approved.length) {
    lines.push(`Waiting:\n${list(approved, 8)}`);
    if (approved.length > 8) lines.push(`and ${approved.length - 8} more approved`);
  }
  const open = Math.max(1, Number(cap) || 1);
  if (approved.length > open) {
    lines.push(`${approved.length} tasks are approved and ${open} can run at a time, so the rest are waiting.`);
  }
  const chunked = [...running, ...approved].filter((entry) => /^[A-C]\.\s+\S/m.test(taskParts(entry.text).full));
  if (chunked.length) lines.push(`Still split into chunks:\n${list(chunked, 6)}`);
  if (done.length) lines.push(`Done recently:\n${list(done, 4)}`);
  if (backlog.length) {
    lines.push(`Backlog:\n${list(backlog, 4)}`);
    if (backlog.length > 4) lines.push(`and ${backlog.length - 4} more in the backlog`);
  }
  return lines.join('\n\n');
}

// Every item, in file order. Action numbers use this list, not the phone
// snapshot, because Done on the phone is newest-first.
export function queueListing(text) {
  const parsed = readQueue(text);
  if (!parsed.ok) return `queue is missing: ${parsed.missing.join(', ')}`;
  const title = (entry) => taskParts(entry.text).short || String(entry.text).split('\n')[0];
  const block = (label, entries) => (
    entries.length
      ? `${label}:\n${entries.map((entry, i) => `${i + 1}. ${title(entry)}`).join('\n')}`
      : `${label}: (empty)`
  );
  return [
    block('Approved', parsed.blocks.approved.entries),
    block('In progress', runningEntries(parsed.blocks.inProgress.entries)),
    block('Done', parsed.blocks.done.entries),
    block('Backlog', parsed.blocks.backlog.entries),
  ].join('\n\n');
}

export function queueCounts(text) {
  const parsed = readQueue(text);
  if (!parsed.ok) return { ok: false, error: `queue is missing: ${parsed.missing.join(', ')}` };
  return {
    ok: true,
    approved: parsed.blocks.approved.entries.length,
    inProgress: runningEntries(parsed.blocks.inProgress.entries).length,
    done: parsed.blocks.done.entries.length,
    backlog: parsed.blocks.backlog.entries.length,
  };
}

export function inProgressEntries(text) {
  const parsed = readQueue(text);
  if (!parsed.ok) return { ok: false, error: `queue is missing: ${parsed.missing.join(', ')}`, entries: [] };
  return { ok: true, entries: runningEntries(parsed.blocks.inProgress.entries) };
}

function runningEntries(entries) {
  return entries.filter((e) => e.text.trim() && e.text.trim() !== 'Nothing in progress.');
}

// A task can carry a one-line title and, under this marker, the full description.
// The short list reads the title. The long list and the agent read the rest.
export const FULL_MARK = '<!-- gatelane:full -->';

export function cleanShort(value) {
  const line = String(value ?? '')
    .split('\n')
    .map((part) => part.trim())
    .find((part) => part && part !== FULL_MARK) ?? '';
  return line
    .replace(/^[-*]\s+/, '')
    .replace(/^\d+[.)]\s+/, '')
    .replace(/^["'`]+|["'`]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120)
    .replace(/["'`]+$/g, '')
    .trim();
}

export function taskParts(text) {
  const raw = String(text ?? '').replace(/\r\n/g, '\n').trim();
  const lines = raw.split('\n');
  const mark = lines.findIndex((line) => line.trim() === FULL_MARK);
  if (mark === -1) {
    return { short: cleanShort(lines[0] ?? ''), full: raw, summarized: false };
  }
  const short = cleanShort(lines.slice(0, mark).join(' '));
  const full = lines.slice(mark + 1).join('\n').trim();
  return { short: short || cleanShort(full), full: full || short, summarized: true };
}

// What gets written into the queue. A paste becomes one title line plus the
// brief, with ordinary spaces and straight quotes, so the file stays a list.
export function formatTask(raw) {
  let text = String(raw ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/[\u00a0\u2000-\u200b\u202f\u205f\u3000\ufeff]/g, ' ')
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'");
  text = text
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  text = stripRouteLine(text);
  text = unwrapQuotes(text);
  return text;
}

const ROUTE_FILLERS = new Set(['a', 'an', 'the', 'this', 'these', 'those', 'my', 'new']);
const ROUTE_NOUNS = new Set(['task', 'tasks', 'item', 'items', 'idea', 'ideas']);
const ROUTE_PREPS = new Set(['to', 'into', 'in', 'onto', 'for']);
const ROUTE_TAILS = new Set(['section', 'sections', 'list', 'lists', 'queue', 'queues', 'column', 'columns', 'task', 'tasks', 'item', 'items']);

// The words at the start of an add message that name a section. The rest is the
// task. A sentence that merely mentions a section is left alone: formatTask only
// drops a line that is nothing but this phrase.
export function parseAddRoute(text) {
  const value = String(text ?? '').replace(/\r\n/g, '\n').trim();
  const found = readAddRoute(value);
  if (!found) return { section: null, rest: value, leftover: [] };
  return found;
}

export function stripRouteLine(text) {
  const value = String(text ?? '').replace(/\r\n/g, '\n').trim();
  const found = parseAddRoute(value);
  if (!found.section || found.leftover.length) return value;
  return found.rest;
}

function readAddRoute(value) {
  const scanned = scanRouteWords(value);
  const lower = scanned.words.map((word) => word.toLowerCase());
  let w = 0;
  if (lower[w] === 'please') w += 1;
  if ((lower[w] === 'can' || lower[w] === 'could') && lower[w + 1] === 'you') w += 2;
  if (lower[w] === 'add') w += 1;
  while (ROUTE_FILLERS.has(lower[w])) w += 1;
  if (ROUTE_NOUNS.has(lower[w])) w += 1;

  let hadPrep = false;
  let section = null;
  if (ROUTE_PREPS.has(lower[w])) {
    let at = w + 1;
    if (lower[at] === 'the') at += 1;
    const found = takeSection(lower, at);
    if (found) {
      hadPrep = true;
      section = found;
    } else if (lower[w] === 'in') {
      const asSection = takeSection(lower, w);
      if (asSection) section = asSection;
    }
  }
  if (!section) {
    let at = w;
    if (lower[at] === 'the') at += 1;
    section = takeSection(lower, at);
  }
  if (!section) return null;
  w = section.next;
  if (ROUTE_TAILS.has(lower[w])) w += 1;
  if (!hadPrep && !scanned.colon) return null;

  const leftover = scanned.words.slice(w);
  return {
    section: section.name,
    rest: joinRouteRest(leftover, scanned.rest),
    leftover,
  };
}

function takeSection(lower, w) {
  const two = `${lower[w] ?? ''} ${lower[w + 1] ?? ''}`;
  const three = `${two} ${lower[w + 2] ?? ''}`;
  if (three === 'approved for execution') return { name: 'approved', next: w + 3 };
  if (two === 'in progress') return { name: 'inProgress', next: w + 2 };
  if (lower[w] === 'in-progress') return { name: 'inProgress', next: w + 1 };
  if (lower[w] === 'approved') return { name: 'approved', next: w + 1 };
  if (lower[w] === 'backlog') return { name: 'backlog', next: w + 1 };
  if (lower[w] === 'done') return { name: 'done', next: w + 1 };
  return null;
}

function scanRouteWords(value) {
  const words = [];
  let i = 0;
  const n = value.length;
  while (i < n) {
    while (i < n && (value[i] === ' ' || value[i] === '\t')) i += 1;
    if (i >= n || value[i] === '\n') break;
    if (value[i] === ':') return { words, colon: true, rest: value.slice(i + 1) };
    if (!/[A-Za-z-]/.test(value[i])) return { words, colon: false, rest: value.slice(i) };
    const start = i;
    while (i < n && /[A-Za-z-]/.test(value[i])) i += 1;
    words.push(value.slice(start, i));
  }
  return { words, colon: false, rest: value.slice(i) };
}

function joinRouteRest(leftover, restAfter) {
  const head = leftover.join(' ').trim();
  const tail = String(restAfter ?? '').replace(/^[ \t]+/, '');
  if (!head) return tail.trim();
  if (!tail) return head;
  if (tail.startsWith('\n')) return `${head}${tail}`.trim();
  return `${head} ${tail.trim()}`.trim();
}

function unwrapQuotes(text) {
  const pairs = [
    ['"', '"'],
    ["'", "'"],
  ];
  for (const [open, close] of pairs) {
    if (text.startsWith(open) && text.endsWith(close) && text.length > open.length + close.length) {
      return text.slice(open.length, -close.length).trim();
    }
  }
  return text;
}

function titleFrom(body) {
  const first = body.split('\n').find((line) => line.trim()) ?? '';
  const words = first.trim().split(/\s+/).slice(0, 12).join(' ');
  return cleanShort(words).replace(/[,:;]+$/g, '').trim();
}

function titleLine(value) {
  return String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[-*]\s+/, '')
    .replace(/^\d+[.)]\s+/, '')
    .replace(/^["'`]+|["'`]+$/g, '')
    .replace(/["'`]+$/g, '')
    .trim();
}

export function storeTask(short, full) {
  const body = formatTask(full);
  if (!body) return '';
  const flat = body.replace(/\s+/g, ' ').trim();
  const explicit = titleLine(short);
  // A single list line stays one line. A paragraph gets a title, then the brief.
  if (!explicit && !body.includes('\n')) return body;
  const one = explicit || titleFrom(body);
  if (!one || flat === one) return one || flat;
  return `${one}\n${FULL_MARK}\n${body}`;
}

// The form written under every section. A task that is already stored comes back
// the same, including a note that was added to its title line.
export function tidyTask(text) {
  const raw = String(text ?? '').replace(/\r\n/g, '\n').trim();
  if (!raw) return '';
  const lines = raw.split('\n');
  const mark = lines.findIndex((line) => line.trim() === FULL_MARK);
  if (mark === -1) return storeTask('', raw);
  const title = lines.slice(0, mark).join(' ').replace(/\s+/g, ' ').trim();
  const body = lines.slice(mark + 1).join('\n').trim();
  if (!body) return title;
  return storeTask(title, body);
}

// Status notes sit on the title line. The brief stays the brief.
function withNote(text, note) {
  const extra = String(note ?? '').replace(/\s+/g, ' ').trim();
  const stored = tidyTask(text);
  if (!extra) return stored;
  const lines = stored.split('\n');
  lines[0] = `${lines[0]} ${extra}`.trim();
  return lines.join('\n');
}

export function renderStoredEntry(head, text) {
  return renderEntry(head, tidyTask(text));
}

// One line that is already a title does not need a model. A paragraph does.
export function needsSummary(text) {
  const parts = taskParts(text);
  if (parts.summarized) return false;
  const words = parts.full.split(/\s+/).filter(Boolean);
  return words.length > 12 || parts.full.includes('\n');
}

export function writeApproved(text, entries) {
  return replaceBlock(text, 'approved', entries);
}
