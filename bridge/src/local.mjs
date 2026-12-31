// The local engines Gatelane can point at. Every one of them speaks the OpenAI
// chat API, so the only per-engine facts worth keeping are where its base URL
// lives and how to start it.

import { normalizeBaseUrl } from './probe.mjs';

export const LOCAL_ENGINES = [
  {
    value: 'ollama',
    label: 'Ollama',
    base: 'http://localhost:11434',
    start: 'make local  (docker compose, pulls qwen2.5-coder:7b)',
    note: 'works everywhere; sizes are limited by the memory you give it',
    warm: (model) => `ollama pull ${model}`,
    // Installed natively (brew install ollama): the wizard can keep `ollama serve`
    // up as a login service, with no sudo.
    service: { command: 'ollama', args: ['serve'] },
  },
  {
    value: 'magnitude',
    label: 'Magnitude',
    base: 'http://127.0.0.1:10100/inference',
    start: 'install it from magnitude.dev, then run: magnitude serve',
    note: 'runs models bigger than your VRAM by streaming them from RAM and SSD; the first request loads the model',
    docs: 'https://docs.magnitude.dev/api/overview',
    warm: (model) => `magnitude models load ${model}`,
    // The wizard can start this for the user as a login service (no sudo). The
    // binary is looked up on PATH; the shim survives Magnitude's self-updates.
    service: { command: 'magnitude', args: ['serve'] },
  },
];

const plain = (url) => String(url ?? '').trim().toLowerCase().replace(/\/+$/, '');
const withV1 = (url) => normalizeBaseUrl(url).toLowerCase();

// The engine a chosen value names, for the wizard's answer.
export function engineFor(value) {
  const wanted = String(value ?? '').trim().toLowerCase();
  return LOCAL_ENGINES.find((engine) => engine.value === wanted) || null;
}

// The engine a saved URL belongs to, so the wizard and the summary can name it.
// Magnitude's base is /inference because that is where its OpenAI API lives.
export function engineForUrl(url) {
  const target = withV1(url);
  if (!target) return null;
  return LOCAL_ENGINES.find((engine) => withV1(engine.base) === target) || null;
}

export function engineLabel(url) {
  return engineForUrl(url)?.label || '';
}

// The mistake everyone makes with Magnitude: its API is under /inference, and
// {host}/v1 is a 404. When the host is a known engine but the path is not its
// base, say which base to use.
export function suggestBaseFor(url) {
  const text = plain(url);
  if (!text) return '';
  let host = '';
  try {
    host = new URL(/^https?:\/\//.test(text) ? text : `http://${text}`).host;
  } catch {
    return '';
  }
  if (!host) return '';
  for (const engine of LOCAL_ENGINES) {
    if (new URL(engine.base).host !== host) continue;
    return withV1(engine.base) === withV1(text) ? '' : engine.base;
  }
  return '';
}
