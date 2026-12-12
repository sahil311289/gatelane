// A last line of defence before a commit: the agent can read anything you can
// read, so a stray .env or a pasted key should stop the commit, not ride along.

import { readFile, stat } from 'node:fs/promises';

const SECRET_PATHS = [
  /(^|\/)\.env($|\.)/i,
  /(^|\/)\.env\./i,
  /\.pem$/i,
  /\.p12$/i,
  /\.pfx$/i,
  /(^|\/)id_(rsa|dsa|ecdsa|ed25519)$/i,
  /(^|\/)\.ssh\//i,
  /(^|\/)\.npmrc$/i,
  /(^|\/)\.netrc$/i,
  /(^|\/)credentials(\.json)?$/i,
  /(^|\/)service[-_]?account.*\.json$/i,
  /(^|\/)\.aws\//i,
  /(^|\/)\.clinerules\.local$/i,
  /(^|\/)telegram_bot_token$/i,
];

const SECRET_MARKERS = [
  /-----BEGIN (RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/,
  /\bsk-or-[A-Za-z0-9_-]{16,}/, // OpenRouter
  /\bsk-[A-Za-z0-9]{32,}/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/, // GitHub tokens
  /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  /\bAKIA[0-9A-Z]{16}\b/, // AWS
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/, // Slack
  /\b[0-9]{8,10}:AA[A-Za-z0-9_-]{30,}\b/, // Telegram bot token
];

// Show enough of a key to recognise it, never enough to use it: the first and
// last four characters, everything between them hidden. A value too short to
// hide anything is not shown at all.
export function maskSecret(value, { keep = 4 } = {}) {
  const text = String(value ?? '').trim();
  if (!text) return '';
  const edge = Math.max(1, Number(keep) || 4);
  if (text.length <= edge * 2) return '•'.repeat(Math.min(8, text.length));
  return `${text.slice(0, edge)}…${text.slice(-edge)}`;
}

// Path-only check: cheap, no file read, catches the files that always matter.
export function looksLikeSecretPath(path) {
  const value = String(path ?? '').trim();
  if (!value) return false;
  return SECRET_PATHS.some((re) => re.test(value));
}

// Content check for the things that hide inside ordinary files.
export function looksLikeSecretContent(text) {
  const value = String(text ?? '');
  if (!value) return false;
  return SECRET_MARKERS.some((re) => re.test(value));
}

// Scans the files a commit would include. Returns the first problem found, with
// the file name, so the chat can say exactly what to remove.
export async function scanForSecrets(files, { read = readFile, statImpl = stat, maxBytes = 512 * 1024 } = {}) {
  for (const file of files ?? []) {
    const path = String(file?.path ?? file ?? '').trim();
    if (!path) continue;
    if (looksLikeSecretPath(path)) {
      return { ok: false, path, reason: 'looks like a secret file' };
    }
    let info;
    try {
      info = await statImpl(path);
    } catch {
      continue; // deleted file in the status list
    }
    if (!info.isFile() || info.size > maxBytes) continue;
    let text;
    try {
      text = await read(path, 'utf8');
    } catch {
      continue; // binary or unreadable: the path check already ran
    }
    if (looksLikeSecretContent(text)) {
      return { ok: false, path, reason: 'contains what looks like a key or token' };
    }
  }
  return { ok: true };
}
