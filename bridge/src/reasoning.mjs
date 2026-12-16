// How hard the model thinks, kept as a bridge value so a change to Cline's
// /model in a terminal cannot silently change every bot. DeepSeek V4.1 Flash
// 1214 supports none, low, high and max; Cline spells the top level xhigh.
// `high` is the default for code and chat. Tiny JSON calls (sorting, titles)
// turn reasoning off in llm.mjs instead of spending the token budget thinking.

export const REASONING_LEVELS = ['none', 'low', 'medium', 'high', 'xhigh'];

export const DEFAULT_REASONING_EFFORT = 'high';

export function normalizeReasoning(value, fallback = DEFAULT_REASONING_EFFORT) {
  const clean = String(value ?? '').trim().toLowerCase();
  if (clean === 'max') return 'xhigh';
  return REASONING_LEVELS.includes(clean) ? clean : fallback;
}

export function reasoningEffort(values = {}) {
  return normalizeReasoning(values.REASONING_EFFORT);
}

export function reasoningEnabled(values = {}) {
  return reasoningEffort(values) !== 'none';
}

export const REASONING_OPTIONS = [
  { value: 'none', label: 'none', hint: 'no reasoning; fastest and cheapest' },
  { value: 'low', label: 'low', hint: 'a little planning' },
  { value: 'medium', label: 'medium', hint: 'balanced' },
  { value: 'high', label: 'high', hint: 'the default for code and chat' },
  { value: 'xhigh', label: 'xhigh', hint: 'most reasoning tokens; slowest and priciest' },
];
