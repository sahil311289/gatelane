// Screenshots and other media the agent produced, posted back to the chat.
//
// The folder always lives inside the queue repo, with one subfolder per git
// branch, and it is gitignored there. The agent writes the files; the bridge only
// looks at images newer than the run that just finished, then posts every one of
// them to the chat so nobody has to open a temp folder on the laptop.

import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';

import { workRepos, workspaceCwd } from './repo.mjs';

export const IMAGE_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.webp', '.gif'];
export const VIDEO_EXTENSIONS = ['.mp4', '.mov', '.webm', '.m4v'];
export const MEDIA_EXTENSIONS = [...IMAGE_EXTENSIONS, ...VIDEO_EXTENSIONS];

// The queue repo owns the evidence: the queue file and its screenshots travel
// together, so the media never lands in a code repo.
export function queueRepoFor(values) {
  const queue = String(values?.QUEUE_REPO ?? '').trim();
  if (queue && queue !== 'undefined') return resolve(queue);
  const repos = workRepos(values);
  if (repos.length) return resolve(repos[0]);
  return resolve(workspaceCwd(values) || process.cwd());
}

// Always a folder inside the queue repo. An absolute EVIDENCE_DIR pointing
// somewhere else is not honoured, because the folder has to sit beside the queue
// to be gitignored and to travel with it.
export function evidenceDirFor(values) {
  const root = queueRepoFor(values);
  const raw = String(values?.EVIDENCE_DIR ?? '').trim() || '.evidence';
  const wanted = resolve(root, raw);
  if (wanted === root) return root;
  if (!wanted.startsWith(`${root}${sep}`)) return join(root, '.evidence');
  return wanted;
}

// A branch name is a path already (`agent/add-login`), so each segment becomes a
// folder name with anything a filesystem would object to replaced.
export function branchDirName(branch) {
  return String(branch ?? '')
    .trim()
    .split('/')
    .map((segment) => segment.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[.-]+/, ''))
    .filter((segment) => segment && segment !== '.' && segment !== '..')
    .join('/');
}

// Media for one branch lives in its own folder, named after the branch.
export function evidenceDirForBranch(values, branch) {
  const root = evidenceDirFor(values);
  const name = branchDirName(branch);
  return name ? join(root, name) : root;
}

// Creates the folder and adds it to the queue repo's .gitignore. Idempotent, so
// setup and every run can call it.
export async function ensureEvidenceDir(
  values,
  { mkdirImpl = mkdir, readFileImpl = readFile, writeFileImpl = writeFile } = {},
) {
  const root = queueRepoFor(values);
  const dir = evidenceDirFor(values);
  await mkdirImpl(dir, { recursive: true });
  if (dir === root) return { ok: true, dir, gitignore: '', added: false };
  const entry = `${relative(root, dir).split(sep).join('/')}/`;
  const bare = entry.slice(0, -1);
  const gitignore = join(root, '.gitignore');
  const existing = await readFileImpl(gitignore, 'utf8').catch(() => '');
  const covered = existing
    .split('\n')
    .map((line) => line.trim())
    .some((line) => line === entry || line === `/${entry}` || line === bare || line === `/${bare}`);
  if (covered) return { ok: true, dir, gitignore, added: false };
  const joined = !existing ? '' : existing.endsWith('\n') ? existing : `${existing}\n`;
  await writeFileImpl(gitignore, `${joined}${entry}\n`);
  return { ok: true, dir, gitignore, added: true };
}

// The folder for one run: the queue repo's evidence folder for the branch the
// task is running on, created and gitignored.
export async function prepareEvidenceForBranch(values, branch = '', deps = {}) {
  const ensured = await ensureEvidenceDir(values, deps);
  const name = branchDirName(branch);
  const dir = name ? join(ensured.dir, name) : ensured.dir;
  if (dir !== ensured.dir) await (deps.mkdirImpl ?? mkdir)(dir, { recursive: true });
  return { ...ensured, dir, branchDir: name };
}

async function walkImages(dir, rootDir, level, depth, sinceMs, found) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (level < depth) await walkImages(path, rootDir, level + 1, depth, sinceMs, found);
      continue;
    }
    if (!entry.isFile()) continue;
    const ext = extname(entry.name).toLowerCase();
    if (!MEDIA_EXTENSIONS.includes(ext)) continue;
    try {
      const info = await stat(path);
      if (sinceMs && info.mtimeMs < sinceMs) continue;
      const rel = relative(rootDir, path).split(sep).join('/');
      const cut = rel.lastIndexOf('/');
      found.push({
        path,
        name: entry.name,
        rel,
        branch: cut > 0 ? rel.slice(0, cut) : '',
        bytes: info.size,
        mtimeMs: info.mtimeMs,
        kind: VIDEO_EXTENSIONS.includes(ext) ? 'video' : 'photo',
      });
    } catch {
      // a file that vanished between readdir and stat is not worth a failure
    }
  }
}


// What has already been posted, so a turn that dies before it posts does not lose
// its media: the next turn posts everything newer than the last post, not just
// what arrived since it started.
export function watermarkPath(values = {}) {
  const root = queueRepoFor(values);
  return join(root, '.gatelane', 'evidence-posted.json');
}

export async function readWatermark(values = {}, { readFileImpl = readFile } = {}) {
  try {
    const parsed = JSON.parse(await readFileImpl(watermarkPath(values), 'utf8'));
    const raw = parsed?.at;
    const at = typeof raw === 'number' ? raw : Date.parse(String(raw ?? ''));
    return Number.isFinite(at) && at > 0 ? at : 0;
  } catch {
    return 0;
  }
}

export async function writeWatermark(values = {}, at = Date.now(), { writeFileImpl = writeFile, mkdirImpl = mkdir } = {}) {
  const path = watermarkPath(values);
  await mkdirImpl(dirname(path), { recursive: true });
  await writeFileImpl(path, `${JSON.stringify({ at: new Date(at).toISOString() })}
`);
  return path;
}

// Every image under the folder, including the per-branch subfolders, newest last.
export async function collectEvidence(dir, { sinceMs = 0, limit = 10, depth = 3 } = {}) {
  if (!dir) return [];
  const found = [];
  await walkImages(dir, dir, 0, depth, sinceMs, found);
  found.sort((a, b) => a.mtimeMs - b.mtimeMs);
  return found.slice(-limit);
}

// Posts each photo/video with a caption naming the branch folder and the file.
// Photos are grouped into albums when the chat supports it; videos go with
// sendVideo. Returns how many landed.
export async function postEvidence({ dir, sinceMs = 0, limit = 10, telegram, caption = '' } = {}) {
  if (!telegram?.sendPhoto && !telegram?.sendVideo) return 0;
  const media = await collectEvidence(dir, { sinceMs, limit });
  const photos = media.filter((item) => item.kind !== 'video');
  const videos = media.filter((item) => item.kind === 'video');
  let posted = 0;
  const captionFor = (item) => (caption ? `${caption} · ${item.rel}` : item.rel);

  if (photos.length >= 2 && telegram.sendAlbum) {
    for (let index = 0; index < photos.length; index += 10) {
      const batch = photos.slice(index, index + 10);
      const items = [];
      for (const photo of batch) {
        items.push({ filename: photo.name, content: await readFile(photo.path), caption: captionFor(photo) });
      }
      const result = await telegram.sendAlbum({ photos: items });
      if (result?.ok) posted += items.length;
      else {
        for (const item of items) {
          if (!telegram.sendPhoto) break;
          const one = await telegram.sendPhoto({ filename: item.filename, content: item.content, caption: item.caption });
          if (one?.ok) posted += 1;
        }
      }
    }
  } else if (telegram.sendPhoto) {
    for (const photo of photos) {
      const result = await telegram.sendPhoto({
        filename: photo.name,
        content: await readFile(photo.path),
        caption: captionFor(photo),
      });
      if (result?.ok) posted += 1;
    }
  }

  if (telegram.sendVideo) {
    for (const video of videos) {
      const result = await telegram.sendVideo({
        filename: video.name,
        content: await readFile(video.path),
        caption: captionFor(video),
      });
      if (result?.ok) posted += 1;
    }
  }
  return posted;
}
