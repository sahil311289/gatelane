// Screenshots the agent left behind, posted back to the chat. The agent writes
// them wherever EVIDENCE_DIR says; the bridge only looks at images newer than the
// run that just finished.

import { readFile, readdir, stat } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';

import { workspaceCwd } from './repo.mjs';

export const IMAGE_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.webp', '.gif'];

export function evidenceDirFor(values) {
  const raw = String(values?.EVIDENCE_DIR ?? '').trim();
  if (!raw) return '';
  return resolve(workspaceCwd(values) || process.cwd(), raw);
}

export async function collectEvidence(dir, { sinceMs = 0, limit = 6 } = {}) {
  if (!dir) return [];
  let names;
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const found = [];
  for (const name of names) {
    if (!IMAGE_EXTENSIONS.includes(extname(name).toLowerCase())) continue;
    const path = join(dir, name);
    try {
      const info = await stat(path);
      if (!info.isFile()) continue;
      if (sinceMs && info.mtimeMs < sinceMs) continue;
      found.push({ path, name, bytes: info.size, mtimeMs: info.mtimeMs });
    } catch {
      // a file that vanished between readdir and stat is not worth a failure
    }
  }
  found.sort((a, b) => a.mtimeMs - b.mtimeMs);
  return found.slice(-limit);
}

// Posts each image with a caption naming the file. Returns how many landed.
export async function postEvidence({ dir, sinceMs = 0, limit = 6, telegram, caption = '' } = {}) {
  if (!telegram?.sendPhoto) return 0;
  const images = await collectEvidence(dir, { sinceMs, limit });
  let posted = 0;
  for (const image of images) {
    const result = await telegram.sendPhoto({
      filename: image.name,
      content: await readFile(image.path),
      caption: caption ? `${caption} · ${image.name}` : image.name,
    });
    if (result?.ok) posted += 1;
  }
  return posted;
}
