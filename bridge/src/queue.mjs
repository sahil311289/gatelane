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
    const marked = /^(\d+\.|[-*])\s+(.*)$/.exec(line);
    if (marked) {
      if (current) entries.push(current);
      current = { text: marked[2], marker: marked[1] };
      continue;
    }
    if (current && line.trim()) current.text += `\n${line}`;
    else if (current) {
      entries.push(current);
      current = null;
    }
  }
  if (current) entries.push(current);
  return entries;
}

function blockBody(entries, { empty = '', numbered = true } = {}) {
  if (!entries.length) return empty ? ['', empty, ''] : [''];
  return [
    '',
    ...entries.flatMap((entry, i) => [
      numbered ? `${i + 1}. ${entry.text}` : `${entry.marker && entry.marker !== '-' ? entry.marker : '-'} ${entry.text}`,
      '',
    ]),
  ];
}

function replaceBlock(text, key, entries, options) {
  const parsed = readQueue(text);
  if (!parsed.ok) return { ok: false, error: `queue is missing: ${parsed.missing.join(', ')}`, text };
  const block = parsed.blocks[key];
  const before = parsed.lines.slice(0, block.start + 1);
  const after = parsed.lines.slice(block.end);
  const body = blockBody(entries, {
    numbered: key !== 'done',
    empty: key === 'inProgress' ? 'Nothing in progress.' : '',
    ...(options ?? {}),
  });
  return { ok: true, text: [...before, ...body, ...after].join('\n') };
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
  return replaceBlock(started.text, 'inProgress', [...running, { text: `${entry.text} ${note}`.trim() }]);
}

export function finishTask(text, entry, record) {
  const parsed = readQueue(text);
  if (!parsed.ok) return { ok: false, error: `queue is missing: ${parsed.missing.join(', ')}`, text };
  const head = entry.text.slice(0, 40);
  const running = runningEntries(parsed.blocks.inProgress.entries).filter((e) => !e.text.startsWith(head));
  const cleared = replaceBlock(text, 'inProgress', running);
  if (!cleared.ok) return cleared;
  const done = [{ text: `${entry.text} ${record}`.trim(), marker: '-' }, ...parsed.blocks.done.entries];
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
