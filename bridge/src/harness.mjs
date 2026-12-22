// A harness2-style harness directory kept beside the queue, rendered into the
// prompt. The component layout matches github.com/google-research/harness2:
// always-on files are inlined, skills, subagents and scripts are listed by
// path so the agent reads them on demand. `plugin/` is OpenCode-only and is
// not offered to Cline or Hermes, so it is ignored here.

import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';

export const HARNESS_DIR = '.gatelane/harness';

// Always-on components, in the order they are rendered.
export const ALWAYS_ON = [
  ['systemprompt.md', 'System prompt'],
  ['guardrails.md', 'Guardrails'],
  ['LongTermMEMORY.md', 'Long-term memory'],
  ['tool_descriptions/tool_guidance.md', 'Tool guidance'],
];

// Starter layout the wizard creates once. Every file is a comment-only
// placeholder, so an untouched harness adds no prompt text and costs no tokens;
// the comments say what belongs in each component. Skills, subagents and
// scripts keep their folders in git until real components are added.
export const HARNESS_STARTERS = {
  'systemprompt.md':
    '<!-- c1 system prompt. Added to every task prompt after the repo rules. Say what the agent should always know. -->\n',
  'guardrails.md':
    '<!-- c6 guardrails. Always-on rules and boundaries, such as what must never be touched. -->\n',
  'LongTermMEMORY.md':
    '<!-- c3 long-term memory. Durable, general facts learned across tasks; never task-specific answers. -->\n',
  'tool_descriptions/tool_guidance.md':
    '<!-- c4 tool guidance. How the agent should use its tools on this codebase. -->\n',
  'skills/README.md':
    '<!-- c6 skills, loaded on demand. Add skills/<name>/SKILL.md with frontmatter name: matching the folder and a description:. -->\n',
  'sub_agents/README.md':
    '<!-- c5 subagents, loaded on demand. Add sub_agents/<name>/AGENT.md with frontmatter mode: subagent and a description:. -->\n',
  'scripts/README.md':
    '<!-- c7 deterministic helpers. Add scripts/<name>.py and run it with python3. -->\n',
};

export function harnessDirFor(values = {}) {
  const root = String(values.QUEUE_REPO || '').trim() || String(values.AGENT_REPO || '').trim();
  return root ? resolve(root, HARNESS_DIR) : '';
}

// Create the starter harness under `dir` without touching anything already
// there, so re-running the wizard keeps a harness the user has edited.
export async function ensureHarness(dir, { write = writeFile, mkdirImpl = mkdir } = {}) {
  if (!dir) return { ok: false, dir: '', created: [], error: 'no queue repo' };
  const created = [];
  try {
    for (const [rel, body] of Object.entries(HARNESS_STARTERS)) {
      const path = join(dir, rel);
      await mkdirImpl(dirname(path), { recursive: true });
      try {
        await write(path, body, { flag: 'wx' });
        created.push(rel);
      } catch (error) {
        if (error?.code === 'EEXIST') continue;
        throw error;
      }
    }
    return { ok: true, dir, created };
  } catch (error) {
    return { ok: false, dir, created, error: error?.message ?? String(error) };
  }
}

// Frontmatter is the tiny YAML subset harness2 uses: `key: value` lines between
// `---` fences. Anything richer is left as text for the reader.
export function parseFrontmatter(text = '') {
  const raw = String(text ?? '');
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\s*(?:\r?\n|$)/);
  if (!match) return { attrs: {}, body: raw };
  const attrs = {};
  for (const line of match[1].split(/\r?\n/)) {
    const pair = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (!pair) continue;
    attrs[pair[1].toLowerCase()] = pair[2].trim().replace(/^(["'])(.*)\1$/, '$2');
  }
  return { attrs, body: raw.slice(match[0].length) };
}

// harness2 baseline harnesses ship HTML comment placeholders (<!-- c1 ... -->);
// a component with nothing but comments is an empty component, not prompt text.
function withoutComments(text) {
  return String(text ?? '').replace(/<!--[\s\S]*?-->/g, '').trim();
}

async function listEntries(dir, { readdirImpl = readdir } = {}) {
  try {
    return await readdirImpl(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

async function componentItems(dir, folder, file, { read, readdirImpl = readdir } = {}) {
  const base = join(dir, folder);
  const entries = (await listEntries(base, { readdirImpl }))
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  const items = [];
  for (const folderName of entries) {
    const path = join(base, folderName, file);
    let raw = '';
    try {
      raw = await read(path, 'utf8');
    } catch {
      continue;
    }
    if (!withoutComments(raw)) continue;
    const { attrs } = parseFrontmatter(raw);
    items.push({
      name: attrs.name || folderName,
      description: attrs.description || '',
      path,
    });
  }
  return items;
}

async function scriptItems(dir, { readdirImpl = readdir } = {}) {
  const base = join(dir, 'scripts');
  const entries = await listEntries(base, { readdirImpl });
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.py'))
    .map((entry) => join(base, entry.name))
    .sort();
}

export async function renderHarness(dir, { read = readFile, readdirImpl = readdir } = {}) {
  if (!dir) return '';
  const sections = [];
  for (const [rel, title] of ALWAYS_ON) {
    let raw = '';
    try {
      raw = await read(join(dir, rel), 'utf8');
    } catch {
      continue;
    }
    const text = withoutComments(raw);
    if (!text) continue;
    sections.push(`## ${title}\n${text}`);
  }
  const skills = await componentItems(dir, 'skills', 'SKILL.md', { read, readdirImpl });
  if (skills.length) {
    const lines = skills.map((item) =>
      `- **${item.name}:** Read \`${item.path}\` when the situation matches${item.description ? ` — ${item.description}` : ''}`,
    );
    sections.push(['## Skills', ...lines].join('\n'));
  }
  const subagents = await componentItems(dir, 'sub_agents', 'AGENT.md', { read, readdirImpl });
  if (subagents.length) {
    const lines = subagents.map((item) =>
      `- **${item.name}:** Read \`${item.path}\` to delegate that work${item.description ? ` — ${item.description}` : ''}`,
    );
    sections.push(['## Subagents', ...lines].join('\n'));
  }
  const scripts = await scriptItems(dir, { readdirImpl });
  if (scripts.length) {
    const lines = scripts.map(
      (path) =>
        `- **${basename(path)}:** Run \`python3 ${path}\` when a deterministic helper is faster than improvising.`,
    );
    sections.push(['## Scripts', ...lines].join('\n'));
  }
  if (!sections.length) return '';
  return [`# Harness (${HARNESS_DIR})`, '', sections.join('\n\n')].join('\n');
}
