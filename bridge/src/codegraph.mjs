// Local CodeGraph support: a repo indexed under `.codegraph/` is detected so the
// task prompt can point the agent at the `codegraph_explore` MCP tool, and the
// wizard can index repos and wire the MCP server into the Cline CLI. Nothing
// here needs a Google Cloud account or a network call at task time.

import { spawnSync } from 'node:child_process';
import { existsSync as existsSyncImpl } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const CODEGRAPH_PACKAGE = '@colbymchenry/codegraph';

// The MCP server entry the headless Cline CLI reads. `codegraph_explore` is in
// autoApprove so a headless run never stalls on tool approval.
export const CODEGRAPH_MCP_SERVER = {
  command: 'codegraph',
  args: ['serve', '--mcp', '--no-telemetry'],
  autoApprove: ['codegraph_explore'],
  disabled: false,
  timeout: 60,
};

export function hasCodeGraphIndex(repo, { exists = existsSyncImpl } = {}) {
  if (!repo) return false;
  return Boolean(exists(join(repo, '.codegraph', 'codegraph.db')));
}

// Prompt text for the repos that actually have an index. Empty when none do, so
// repos without one pay nothing for the feature.
export function codeGraphNote(repos = [], { exists = existsSyncImpl } = {}) {
  const list = (Array.isArray(repos) ? repos : [repos]).filter(Boolean);
  const indexed = list.filter((repo) => hasCodeGraphIndex(repo, { exists }));
  if (!indexed.length) return '';
  // A workspace with several repos gets the exact paths that have an index; a
  // single-repo run says "this repository".
  const lead =
    list.length > 1
      ? `Repositories with a CodeGraph index: ${indexed.map((repo) => `\`${repo}\``).join(', ')}.`
      : 'This repository has a CodeGraph index.';
  return `${lead} For architecture, where-is, who-calls and impact questions — and before exploring with grep — call the \`codegraph_explore\` MCP tool; it returns the relevant source, call paths and blast radius in one call. Exclude \`.codegraph\` from any text search.`;
}

// The Cline CLI settings file that holds MCP servers, shared by every bridge and
// interactive session on this machine.
export function codeGraphMcpSettingsPath({ home = homedir(), env = process.env } = {}) {
  const override = String(env?.CLINE_MCP_SETTINGS_PATH ?? '').trim();
  return override || join(home, '.cline', 'data', 'settings', 'cline_mcp_settings.json');
}

// Merge the codegraph server into an existing mcpServers file without touching
// other servers. A file that exists but is not valid JSON is left alone.
export async function ensureCodeGraphMcp(
  path,
  { read = readFile, write = writeFile, mkdirImpl = mkdir } = {},
) {
  if (!path) return { ok: false, path: '', error: 'no MCP settings path' };
  let settings = { mcpServers: {} };
  try {
    const parsed = JSON.parse(await read(path, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, path, error: `${path} is not a JSON object` };
    }
    settings = parsed;
  } catch (error) {
    if (error?.code !== 'ENOENT') return { ok: false, path, error: error?.message ?? String(error) };
  }
  const servers =
    settings.mcpServers && typeof settings.mcpServers === 'object' && !Array.isArray(settings.mcpServers)
      ? settings.mcpServers
      : {};
  const next = {
    ...settings,
    mcpServers: { ...servers, codegraph: { ...CODEGRAPH_MCP_SERVER } },
  };
  try {
    await mkdirImpl(dirname(path), { recursive: true });
    await write(path, `${JSON.stringify(next, null, 2)}\n`);
    return { ok: true, path, server: 'codegraph' };
  } catch (error) {
    return { ok: false, path, error: error?.message ?? String(error) };
  }
}

// Wire the same MCP server into Hermes. `hermes mcp add` probes the server and
// asks to enable all its tools; the newline answers yes so setup stays
// non-interactive. Re-running it overwrites the entry with the same values.
export function ensureCodeGraphHermesMcp({
  runCommand = spawnSync,
  command = 'hermes',
  env = process.env,
} = {}) {
  const args = [
    'mcp',
    'add',
    'codegraph',
    '--command',
    CODEGRAPH_MCP_SERVER.command,
    '--args',
    ...CODEGRAPH_MCP_SERVER.args,
  ];
  let result;
  try {
    result = runCommand(command, args, { encoding: 'utf8', input: 'y\n', env, timeout: 60_000 });
  } catch (error) {
    return { ok: false, error: error?.message ?? String(error) };
  }
  if (result?.status === 0) return { ok: true, server: 'codegraph' };
  const detail = String(result?.stderr || result?.stdout || '').trim().split('\n')[0];
  return { ok: false, error: detail || `${command} mcp add failed` };
}

function codegraphEnv(env = process.env) {
  return { ...env, CODEGRAPH_TELEMETRY: '0' };
}

export function installCodeGraph({ runCommand = spawnSync, env = process.env } = {}) {
  return runCommand('npm', ['i', '-g', CODEGRAPH_PACKAGE], { encoding: 'utf8', env: codegraphEnv(env) });
}

export function indexCodeGraphRepo(repo, { runCommand = spawnSync, env = process.env } = {}) {
  return runCommand('codegraph', ['init', '-y', '--local-only'], {
    cwd: repo,
    encoding: 'utf8',
    env: codegraphEnv(env),
  });
}

export function syncCodeGraphRepo(repo, { runCommand = spawnSync, env = process.env } = {}) {
  return runCommand('codegraph', ['sync'], {
    cwd: repo,
    encoding: 'utf8',
    env: codegraphEnv(env),
  });
}
