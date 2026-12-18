// Programmatic tool calling, after MiniMax Code's `run_code`: instead of one tool
// call per turn, one small script batches many reads, greps and listings outside
// the model's context window, keeps what it needs in a session-local store, and
// returns only a short result. Uses node:vm, so there is nothing to install.

import { readFileSync, readdirSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const SKIP = new Set(['.git', 'node_modules', '.dart_tool', 'build', 'dist', 'coverage', '.gatelane']);
const MAX_READ = 60_000;

export function toolStorePath(cwd) {
  return join(resolve(cwd), '.gatelane', 'toolstore.json');
}

function walk(root, dir, out, limit = 400) {
  let entries = [];
  try {
    entries = readdirSync(join(root, dir), { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (out.length >= limit) return;
    if (SKIP.has(entry.name)) continue;
    const rel = dir ? `${dir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) walk(root, rel, out, limit);
    else if (entry.isFile()) out.push(rel);
  }
}

function compile(pattern) {
  const body = String(pattern)
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '\u0000')
    .replace(/\*/g, '[^/]*')
    .replace(/\u0000/g, '.*');
  return new RegExp(`^${body}$`);
}

export function toolBindings({ cwd = process.cwd(), storeFile = toolStorePath(cwd), maxBytes = 4000 } = {}) {
  const root = resolve(cwd);
  const inside = (path) => {
    const full = resolve(root, String(path));
    if (full !== root && !full.startsWith(`${root}/`)) throw new Error(`outside the repository: ${path}`);
    return full;
  };
  const store = () => {
    try {
      return JSON.parse(readFileSync(storeFile, 'utf8'));
    } catch {
      return {};
    }
  };
  const tools = {
    read(path) {
      const text = readFileSync(inside(path), 'utf8');
      return text.length > MAX_READ ? `${text.slice(0, MAX_READ)}\n… (cut at ${MAX_READ} bytes)` : text;
    },
    list(dir = '.') {
      try {
        return readdirSync(inside(dir)).filter((name) => !SKIP.has(name)).slice(0, 100);
      } catch {
        return [];
      }
    },
    glob(pattern = '**/*') {
      const files = [];
      walk(root, '', files);
      const rx = compile(pattern);
      return files.filter((file) => rx.test(file)).slice(0, 100);
    },
    grep(pattern, glob = '**') {
      const rx = new RegExp(String(pattern));
      const files = [];
      walk(root, '', files);
      const rxGlob = compile(glob.includes('*') ? glob : `**/*${glob}*`);
      const hits = [];
      for (const file of files) {
        if (!rxGlob.test(file)) continue;
        let text = '';
        try {
          text = readFileSync(join(root, file), 'utf8');
        } catch {
          continue;
        }
        text.split('\n').forEach((line, index) => {
          if (hits.length < 40 && rx.test(line)) hits.push(`${file}:${index + 1}: ${line.trim().slice(0, 160)}`);
        });
      }
      return hits;
    },
    store(key, value) {
      const next = store();
      next[String(key)] = value;
      mkdirSync(dirname(storeFile), { recursive: true });
      writeFileSync(storeFile, JSON.stringify(next, null, 2));
      return true;
    },
    load(key, fallback = null) {
      const all = store();
      return key in all ? all[key] : fallback;
    },
  };
  void maxBytes;
  return tools;
}

// Runs one script in an empty context: no require, no process, no imports. Only
// the return value comes back, and only up to maxBytes of it.
export function runToolScript(script, { cwd = process.cwd(), storeFile, maxBytes = 4000, timeoutMs = 2000 } = {}) {
  const tools = toolBindings({ cwd, storeFile, maxBytes });
  const sandbox = vm.createContext({ ...tools, JSON, Math, Array, Object, String, Number, Boolean });
  let value;
  try {
    const code = String(script ?? '');
    value = vm.runInContext(code.includes('return') ? `(function(){\n${code}\n})()` : code, sandbox, { timeout: timeoutMs });
  } catch (error) {
    return { ok: false, error: error?.message ?? String(error), output: '' };
  }
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? null);
  const clipped = text.length > maxBytes ? `${text.slice(0, maxBytes)}\n… (cut at ${maxBytes} bytes)` : text;
  return { ok: true, output: clipped, bytes: clipped.length, truncated: text.length > maxBytes };
}

function cliArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (!key.startsWith('--')) continue;
    args[key.slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : 'true';
  }
  return args;
}

export function main(argv = process.argv.slice(2)) {
  const args = cliArgs(argv);
  const cwd = args.cwd || process.cwd();
  let script = args.code ?? '';
  if (!script && args.script) script = readFileSync(resolve(args.script), 'utf8');
  if (!script) {
    process.stdout.write('usage: toolrun.mjs --script <file> [--cwd <repo>] [--max-bytes 4000]\n');
    return 2;
  }
  const result = runToolScript(script, { cwd, maxBytes: Number(args['max-bytes']) || 4000 });
  process.stdout.write(`${result.ok ? result.output : `error: ${result.error}`}\n`);
  return result.ok ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
