// A turn that ends is not a task that is finished. The agent marks the one case
// where it is right to stop - it needs an answer - and the bridge keeps driving
// anything else, on the same session, a bounded number of times.

export const WAITING = 'WAITING ON YOU';

export function asksForUser(text) {
  return String(text ?? '').toUpperCase().includes(WAITING);
}

// The marker is an instruction to the bridge, not something the user should read.
export function stripWaiting(text) {
  const lines = String(text ?? '').split('\n');
  const kept = lines.filter((line) => line.trim().toUpperCase() !== WAITING);
  return kept.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

export function keepGoingPrompt() {
  return (
    'Keep going: you are not waiting on me yet. Finish the work you started. ' +
    `If, and only if, you need an answer from me, end your message with the line ${WAITING}.`
  );
}

// True when nothing but a model on this machine can answer: no token bill means
// no reason to stop a turn that is still making progress.
export function localOnly(values = {}) {
  const order = String(values.MODEL_ORDER || 'openrouter')
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  return Boolean(String(values.LOCAL_LLM_BASE_URL ?? '').trim()) && order.includes('local');
}

// How many times the bridge may nudge one turn before it hands the chat back.
// A local model is free, so it is not capped at all; a cloud model costs money
// per nudge, so it stops after a few. KEEP_GOING_NUDGES overrides both.
export function keepGoingLimit(values = {}) {
  const raw = String(values.KEEP_GOING_NUDGES ?? '').trim();
  if (raw) {
    const n = Number(raw);
    if (Number.isInteger(n) && n >= 0) return n;
  }
  return localOnly(values) ? Infinity : 3;
}

export const handedBackNote = '(Stopped without asking. Say continue to keep it going.)';
