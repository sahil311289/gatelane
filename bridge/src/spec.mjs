// Spec-first workflow. A spec is a markdown file in the work repo under
// `.gatelane/specs/`, and it moves through four stages: draft (/specify),
// clarified (/clarify), planned (/plan), tasks (/tasks). /implement turns a
// ready spec into a queued task and starts it, and a task whose body names a
// spec file cannot start until that spec has requirements, no open questions,
// a plan and a task list. Code gated on the spec, not on a vague prompt.

import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const SPEC_DIR = '.gatelane/specs';
const CURRENT_SPEC = '.current';
const SPEC_REF = /\.gatelane\/specs\/([A-Za-z0-9._-]+)\.md/g;
const NONE_LINE = /^(?:[-*]|\d+[.)])?\s*none\.?$/i;

export function specName(slug) {
  return `${SPEC_DIR}/${slug}.md`;
}

export function specDir(values = {}) {
  const root = String(values?.AGENT_REPO || '').trim();
  if (!root) return '';
  return join(root, '.gatelane', 'specs');
}

export function specPath(values = {}, slug = '') {
  const dir = specDir(values);
  if (!dir || !slug) return '';
  return join(dir, `${slug}.md`);
}

// The filename from the title's first line. "Add export" and "add export!" are
// the same slug; "Add PDF export" is not.
export function specSlug(text) {
  const line =
    String(text ?? '')
      .split('\n')
      .map((part) => part.trim())
      .find(Boolean) ?? 'spec';
  const slug = line
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '');
  return slug || 'spec';
}

function bullets(lines) {
  const out = [];
  for (const raw of lines) {
    const line = String(raw ?? '').trim();
    if (!/^(?:[-*]|\d+[.)])\s+/.test(line)) continue;
    const item = line.replace(/^(?:[-*]|\d+[.)])\s+/, '').trim();
    if (!item || NONE_LINE.test(item)) continue;
    out.push(item);
  }
  return out;
}

function checklist(lines) {
  const out = [];
  for (const raw of lines) {
    const line = String(raw ?? '').trim();
    const boxed = /^[-*]\s+\[([ xX])\]\s+(.+)$/.exec(line);
    if (boxed) {
      const text = boxed[2].trim();
      if (text && !NONE_LINE.test(text)) out.push({ done: boxed[1].toLowerCase() === 'x', text });
      continue;
    }
    const plain = /^[-*]\s+(.+)$/.exec(line);
    if (plain) {
      const text = plain[1].trim();
      if (text && !NONE_LINE.test(text)) out.push({ done: false, text });
    }
  }
  return out;
}

export function specStage(doc = {}) {
  if ((doc.tasks ?? []).length) return 'tasks';
  if (String(doc.plan ?? '').trim()) return 'planned';
  if (!(doc.openQuestions ?? []).length && (doc.requirements ?? []).length) return 'clarified';
  return 'draft';
}

export function parseSpec(markdown) {
  const sections = { problem: [], requirements: [], 'open questions': [], plan: [], tasks: [] };
  let title = '';
  let current = null;
  for (const raw of String(markdown ?? '').split('\n')) {
    const line = raw.replace(/\r$/, '');
    const h1 = /^#\s+(.+)$/.exec(line);
    if (h1) {
      if (!title) title = h1[1].trim();
      current = null;
      continue;
    }
    const h2 = /^##\s+(.+)$/.exec(line);
    if (h2) {
      const key = h2[1].trim().toLowerCase();
      current = key in sections ? key : null;
      continue;
    }
    if (current) sections[current].push(line);
  }
  const doc = {
    title: title || 'Untitled spec',
    problem: sections.problem.join('\n').trim(),
    requirements: bullets(sections.requirements),
    openQuestions: bullets(sections['open questions']),
    plan: sections.plan.join('\n').trim(),
    tasks: checklist(sections.tasks),
  };
  return { ...doc, stage: specStage(doc) };
}

export function renderSpec(doc = {}) {
  const requirements = doc.requirements ?? [];
  const openQuestions = doc.openQuestions ?? [];
  const tasks = doc.tasks ?? [];
  const lines = [`# ${doc.title || 'Untitled spec'}`, ''];
  lines.push('## Problem', '', String(doc.problem ?? '').trim() || 'Not written yet.', '');
  lines.push('## Requirements', '');
  if (requirements.length) lines.push(...requirements.map((item) => `- ${item}`));
  else lines.push('- Not written yet.');
  lines.push('', '## Open questions', '');
  if (openQuestions.length) lines.push(...openQuestions.map((item) => `- ${item}`));
  else lines.push('- none');
  const plan = String(doc.plan ?? '').trim();
  if (plan) lines.push('', '## Plan', '', plan);
  if (tasks.length) {
    lines.push('', '## Tasks', '');
    lines.push(...tasks.map((task) => `- [${task.done ? 'x' : ' '}] ${task.text}`));
  }
  lines.push('');
  return lines.join('\n');
}

// A spec is ready for code when it says what is wanted, nothing is still being
// asked, and there is an approach plus an ordered list of work.
export function specReady(doc = {}) {
  if (!(doc.requirements ?? []).length) return { ok: false, reason: 'the spec has no requirements (/clarify)' };
  const questions = (doc.openQuestions ?? []).length;
  if (questions) {
    return { ok: false, reason: `${questions} open question${questions === 1 ? '' : 's'} must be answered (/clarify <answers>)` };
  }
  if (!String(doc.plan ?? '').trim()) return { ok: false, reason: 'the spec has no plan (/plan)' };
  if (!(doc.tasks ?? []).length) return { ok: false, reason: 'the spec has no task list (/tasks)' };
  return { ok: true };
}

// The words sent to the model, so the workflow's shape is in one file.
export const SPEC_PROMPTS = {
  specify:
    'You write a short software spec before any code is written. Reply with markdown only, using these headings in this order: "# <title>", "## Problem", "## Requirements", "## Open questions". Under Requirements and Open questions write "- " bullets. Under Open questions write "- none" when nothing is unclear. Concrete and brief, no text before or after.',
  clarify:
    'You tighten a software spec before it is planned. Fold every answer the user gave into Problem and Requirements, drop the questions they answered, and list anything still unclear. Reply with markdown only, using the same headings in the same order: "# <title>", "## Problem", "## Requirements", "## Open questions". Write "- none" under Open questions when nothing remains.',
  plan:
    'You write the technical plan for a software spec. Reply with the plan body only, no heading: numbered steps that name the files to change, the approach, and how it will be checked. Under 25 lines.',
  tasks:
    'You break a planned spec into an ordered work list. Reply with one checklist line per task, each starting with "- [ ] ", at most 10 lines, smallest sensible order. No heading, no other text.',
};

export async function draftSpec(llm, description) {
  const answer = await llm.chat({
    maxTokens: 1200,
    messages: [
      { role: 'system', content: SPEC_PROMPTS.specify },
      { role: 'user', content: String(description ?? '').trim() },
    ],
  });
  if (!answer.ok) return { ok: false, error: answer.error };
  const text = String(answer.text ?? '').trim();
  if (!/#\s+\S/.test(text) && !/##\s+\S/.test(text)) return { ok: false, error: 'the model did not return a spec' };
  const doc = parseSpec(text);
  if (!doc.title || doc.title === 'Untitled spec') {
    doc.title = String(description ?? '').split('\n')[0].trim().slice(0, 80) || 'Untitled spec';
  }
  return { ok: true, doc: { ...doc, stage: specStage(doc) }, model: answer.model };
}

export async function clarifySpec(llm, doc, answers = '') {
  const said = String(answers ?? '').trim();
  const core = renderSpec({ ...doc, plan: '', tasks: [] });
  const content = said ? `${core}\n\nThe user answered:\n${said}` : core;
  const answer = await llm.chat({
    maxTokens: 1200,
    messages: [
      { role: 'system', content: SPEC_PROMPTS.clarify },
      { role: 'user', content },
    ],
  });
  if (!answer.ok) return { ok: false, error: answer.error };
  const text = String(answer.text ?? '').trim();
  if (!/##\s+/.test(text)) return { ok: false, error: 'the model did not return a spec' };
  return { ok: true, doc: parseSpec(text), model: answer.model };
}

export async function planSpec(llm, doc, note = '') {
  const said = String(note ?? '').trim();
  const content = `${renderSpec({ ...doc, plan: '', tasks: [] })}${said ? `\n\nThe user added:\n${said}` : ''}`;
  const answer = await llm.chat({
    maxTokens: 1000,
    messages: [
      { role: 'system', content: SPEC_PROMPTS.plan },
      { role: 'user', content },
    ],
  });
  if (!answer.ok) return { ok: false, error: answer.error };
  const text = String(answer.text ?? '')
    .trim()
    .replace(/^##\s+Plan\s*/i, '');
  if (!text) return { ok: false, error: 'the model returned an empty plan' };
  return { ok: true, text, model: answer.model };
}

export async function tasksSpec(llm, doc, note = '') {
  const said = String(note ?? '').trim();
  const content = `${renderSpec({ ...doc, tasks: [] })}${said ? `\n\nThe user added:\n${said}` : ''}`;
  const answer = await llm.chat({
    maxTokens: 700,
    messages: [
      { role: 'system', content: SPEC_PROMPTS.tasks },
      { role: 'user', content },
    ],
  });
  if (!answer.ok) return { ok: false, error: answer.error };
  const tasks = checklist(String(answer.text ?? '').split('\n'));
  if (!tasks.length) return { ok: false, error: 'the model returned no task list' };
  return { ok: true, tasks, model: answer.model };
}

export async function readSpec(values, slug, { read = readFile } = {}) {
  const file = specPath(values, slug);
  if (!file) return { ok: false, error: 'no work repo is configured' };
  try {
    const text = await read(file, 'utf8');
    return { ok: true, slug, name: specName(slug), file, text, doc: parseSpec(text) };
  } catch (error) {
    return { ok: false, slug, name: specName(slug), file, error: `cannot read the spec ${specName(slug)}: ${error?.message ?? error}` };
  }
}

export async function writeSpec(
  values,
  slug,
  doc,
  { write = writeFile, mkdirImpl = mkdir, readdirImpl = readdir, statImpl = stat } = {},
) {
  const dir = specDir(values);
  const file = specPath(values, slug);
  if (!dir || !file) return { ok: false, error: 'no work repo is configured' };
  await mkdirImpl(dir, { recursive: true });
  const text = renderSpec(doc);
  await write(file, text);
  // Some filesystems (CI runners) stamp whole seconds, so two specs written in
  // the same second would tie on mtime. The pointer names the spec that was
  // written last, whatever the clock resolution.
  await write(join(dir, CURRENT_SPEC), `${slug}\n`).catch(() => {});
  return { ok: true, slug, name: specName(slug), file, text, doc: parseSpec(text) };
}

// The spec the next command works on: the one touched most recently.
export async function newestSpec(
  values,
  { read = readFile, readdirImpl = readdir, statImpl = stat } = {},
) {
  const dir = specDir(values);
  const missing = { ok: false, error: 'No spec yet. Start with /specify what you are building.' };
  if (!dir) return missing;
  const current = String(await read(join(dir, CURRENT_SPEC), 'utf8').catch(() => '')).trim();
  if (current) {
    const pointed = await readSpec(values, current, { read });
    if (pointed.ok) return pointed;
  }
  let names = [];
  try {
    names = (await readdirImpl(dir)).filter((name) => name.endsWith('.md'));
  } catch {
    return missing;
  }
  if (!names.length) return missing;
  const stamped = [];
  for (const name of names) {
    const info = await statImpl(join(dir, name)).catch(() => null);
    stamped.push({ name, at: Number(info?.mtimeMs ?? 0) });
  }
  stamped.sort((a, b) => b.at - a.at || a.name.localeCompare(b.name));
  return readSpec(values, stamped[0].name.replace(/\.md$/, ''), { read });
}

export function specSlugsIn(text) {
  const found = [];
  for (const match of String(text ?? '').matchAll(SPEC_REF)) {
    if (match[1] && !found.includes(match[1])) found.push(match[1]);
  }
  return found;
}

// The gate a task run checks: any spec a task names has to exist and be ready.
export async function specGate(values, taskText, { read = readFile } = {}) {
  const slugs = specSlugsIn(taskText);
  for (const slug of slugs) {
    const spec = await readSpec(values, slug, { read });
    if (!spec.ok) {
      return { ok: false, reason: `the spec ${specName(slug)} is missing; write it with /specify` };
    }
    const ready = specReady(spec.doc);
    if (!ready.ok) return { ok: false, reason: `the spec ${specName(slug)} is not ready: ${ready.reason}` };
  }
  return { ok: true };
}
