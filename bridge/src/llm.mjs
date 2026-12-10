// One chat call, used when you sort the queue and for short summaries. OpenRouter and
// any OpenAI-compatible local server speak the same shape.

import { errorText, requestJson } from './http.mjs';
import { normalizeBaseUrl } from './probe.mjs';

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
  fetchImpl = fetch,
} = {}) {
  const order = String(mode || 'openrouter')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  async function callOpenRouter({ model, messages, maxTokens, temperature, timeoutMs }) {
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

  return {
    codingModel,
    sortModel,

    // Tries each provider in MODEL_ORDER and reports every failure it saw, so a
    // wrong key does not look like a wrong prompt.
    async chat({ messages, forSort = false, maxTokens = 900, temperature = 0, timeoutMs = 90_000 }) {
      const failures = [];
      for (const provider of order) {
        if (provider === 'openrouter' && apiKey) {
          const result = await callOpenRouter({
            model: forSort ? sortModel || codingModel : codingModel,
            messages,
            maxTokens,
            temperature,
            timeoutMs,
          });
          if (result.ok) return result;
          failures.push(`openrouter: ${result.error}`);
        }
        if (provider === 'local' && localBaseUrl) {
          const result = await callLocal({ messages, maxTokens, temperature, timeoutMs });
          if (result.ok) return result;
          failures.push(`local: ${result.error}`);
        }
      }
      if (!failures.length) failures.push('no model is configured; run make wizard');
      return { ok: false, error: failures.join(' | ') };
    },
  };
}
