// One chat call, used when you sort the queue and for short summaries. OpenRouter and
// any OpenAI-compatible local server speak the same shape.
//
// These calls ask for a line or two of JSON. DeepSeek V4.1 Flash 1214 reasons at
// `high` by default, and reasoning tokens count against max_tokens: with a small
// budget the model can spend the whole reply thinking and return empty content.
// So these calls explicitly turn reasoning off and keep a small budget.

import { errorText, requestJson } from './http.mjs';
import { normalizeBaseUrl } from './probe.mjs';
import { coolingDown } from './router.mjs';

// Reasoning effort for these small calls: off. Overridable for a provider that
// rejects `none` by setting OPENROUTER_SORT_REASONING, or accept a value below.
const DEFAULT_SMALL_EFFORT = 'none';

function partsText(content) {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => (typeof part === 'string' ? part : String(part?.text ?? '')))
    .join('')
    .trim();
}

// Reasoning models sometimes spend the whole reply on a side field and leave
// `content` empty. The JSON decision is still in that field when they did answer.
export function completionText(message) {
  const content = partsText(message?.content);
  if (content) return content;
  const reasoning = partsText(message?.reasoning ?? message?.reasoning_content ?? message?.reasoning_details);
  return reasoning.includes('{') && reasoning.includes('}') ? reasoning : '';
}

export function createLlm({
  mode = 'openrouter',
  apiKey = '',
  codingModel = '',
  sortModel = '',
  localBaseUrl = '',
  localModel = '',
  smallReasoning = DEFAULT_SMALL_EFFORT,
  fetchImpl = fetch,
  health = null,
  router = null,
  now = () => new Date(),
} = {}) {
  const order = String(mode || 'openrouter')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const smallEffort = ['none', 'low', 'medium', 'high'].includes(String(smallReasoning ?? '').toLowerCase())
    ? String(smallReasoning).toLowerCase()
    : DEFAULT_SMALL_EFFORT;

  async function callOpenRouter({ model, messages, maxTokens, temperature, timeoutMs, reasoning }) {
    const result = await requestJson('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}`, 'http-referer': 'https://github.com/sahil311289/gatelane' },
      body: {
        model,
        messages,
        max_tokens: maxTokens,
        temperature,
        service_tier: 'default',
        provider: { sort: 'price' },
        ...(reasoning ? { reasoning } : {}),
      },
      fetchImpl,
      timeoutMs,
    });
    if (!result.ok) return { ok: false, error: errorText(result, 'OpenRouter call failed') };
    return { ok: true, text: completionText(result.body?.choices?.[0]?.message), model };
  }

  async function callLocal({ messages, maxTokens, temperature, timeoutMs }) {
    const base = normalizeBaseUrl(localBaseUrl);
    const model = localModel || 'qwen2.5-coder:7b';
    const result = await requestJson(`${base}/chat/completions`, {
      method: 'POST',
      body: { model, messages, max_tokens: maxTokens, temperature },
      fetchImpl,
      timeoutMs,
    });
    if (!result.ok) return { ok: false, error: errorText(result, 'local model call failed') };
    return { ok: true, text: completionText(result.body?.choices?.[0]?.message), model };
  }

  // The daily model sync can switch the model while the bridge is running, so
  // the names are mutable and read on every call instead of frozen at start.
  let activeCodingModel = codingModel;
  let activeSortModel = sortModel;

  return {
    get codingModel() {
      return activeCodingModel;
    },
    get sortModel() {
      return activeSortModel;
    },
    setModels({ codingModel: coding = null, sortModel: sort = null } = {}) {
      if (coding != null) activeCodingModel = String(coding);
      if (sort != null) activeSortModel = String(sort);
      return { codingModel: activeCodingModel, sortModel: activeSortModel };
    },

    // Tries each provider in MODEL_ORDER and reports every failure it saw, so a
    // wrong key does not look like a wrong prompt. A provider that just failed is
    // skipped while it cools down, instead of being retried on every call.
    async chat({ messages, forSort = false, maxTokens = 900, temperature = 0, timeoutMs = 90_000 }) {
      const failures = [];
      const at = now();
      for (const provider of order) {
        const cooling = coolingDown(health, provider, { now: at });
        if (cooling) {
          failures.push(`${provider}: skipped, ${cooling.why} (${cooling.seconds}s left)`);
          continue;
        }
        if (provider === 'openrouter' && apiKey) {
          const result = await callOpenRouter({
            model: forSort ? activeSortModel || activeCodingModel : activeCodingModel,
            messages,
            maxTokens,
            temperature,
            timeoutMs,
            reasoning: { effort: smallEffort },
          });
          if (result.ok) {
            await router?.noteSuccess?.('openrouter', at);
            return result;
          }
          const noted = await router?.noteFailure?.('openrouter', result.error, at);
          failures.push(`openrouter: ${result.error}${noted ? ` (skipped for ${Math.round(noted.waitMs / 1000)}s)` : ''}`);
          continue;
        }
        if (provider === 'local' && localBaseUrl) {
          const result = await callLocal({ messages, maxTokens, temperature, timeoutMs });
          if (result.ok) {
            await router?.noteSuccess?.('local', at);
            return result;
          }
          const noted = await router?.noteFailure?.('local', result.error, at);
          failures.push(`local: ${result.error}${noted ? ` (skipped for ${Math.round(noted.waitMs / 1000)}s)` : ''}`);
        }
      }
      if (!failures.length) failures.push('no model is configured; run make wizard');
      return { ok: false, error: failures.join(' | ') };
    },
  };
}
