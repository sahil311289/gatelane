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
  const done = [{ text: withNote(match?.text || entry.text, record), marker: '-' }, ...parsed.blocks.done.entries];
  return replaceBlock(cleared.text, 'done', done, { empty: '' });
}

export function addBacklog(text, task) {
  const parsed = readQueue(text);
  if (!parsed.ok) return { ok: false, error: `queue is missing: ${parsed.missing.join(', ')}`, text };
  const entries = [...parsed.blocks.backlog.entries, { text: String(task).trim() }];
  return replaceBlock(text, 'backlog', entries, { empty: '' });
}

// Moves the chosen backlog numbers to the front of the approved list, in the
// order they were asked for.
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
  return replaceBlock(moved.text, 'approved', [...picked, ...parsed.blocks.approved.entries]);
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
  text = unwrapQuotes(text);
  const lead = /^(?:this\s+)?to\s+(?:the\s+)?approved(?:\s+(?:task|list))?\s*:?\s*/i.exec(text);
  if (lead) text = unwrapQuotes(text.slice(lead[0].length).trim());
  return text;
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
