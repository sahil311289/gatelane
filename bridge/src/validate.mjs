// Small validators kept together so the wizard, doctor and bridge agree on what
// a usable value looks like.

export const CHAT_ID_RE = /^-?\d+$/;
export const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
export const OWNER_REPO_RE = /^[\w.-]+\/[\w.-]+$/;

export function isChatId(value) {
  return CHAT_ID_RE.test(String(value ?? '').trim());
}

export function isOwnerRepo(value) {
  return OWNER_REPO_RE.test(String(value ?? '').trim());
}

// A branch slug that is safe in git and readable in chat.
export function slugify(text, max = 40) {
  return String(text ?? '')
    .replace(/\*\*/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, max)
    .replace(/-+$/, '');
}
