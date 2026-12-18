// Free-tier models this extension can talk to.
// "Cost" in the app is what the same tokens would cost on the paid tier (list price, USD per 1M tokens).
// On the free tiers you pay nothing; you are limited by requests per minute/day instead.
//
// Checked 18 Dec 2026:
//   Gemini prices  https://ai.google.dev/gemini-api/docs/pricing
//   Gemini limits  shown per project in AI Studio: https://aistudio.google.com/rate-limit (free tier for
//                  3.8 Flash is widely reported as about 5 requests/min and 20/day; Flash-Lite about 500/day)
//   Groq prices    https://console.groq.com/docs/models
//   Groq limits    https://console.groq.com/docs/rate-limits

export const MODELS = {
  'gemini-3.8-flash': {
    id: 'gemini-3.8-flash',
    provider: 'gemini',
    label: 'Gemini 3.8 Flash',
    freeTier: { rpm: 5, rpd: 20, note: 'about 5 requests/min and 20/day' },
    pricing: [
      { until: '2026-12-31', inPerM: 0.75, outPerM: 3.75 }, // introductory price
      { inPerM: 1.5, outPerM: 7.5 },
    ],
  },
  'gemini-3.5-flash-lite': {
    id: 'gemini-3.5-flash-lite',
    provider: 'gemini',
    label: 'Gemini 3.5 Flash-Lite',
    freeTier: { rpm: 15, rpd: 500, note: 'about 500 requests/day' },
    pricing: [{ inPerM: 0.3, outPerM: 2.5 }],
  },
  'openai/gpt-oss-120b': {
    id: 'openai/gpt-oss-120b',
    provider: 'groq',
    label: 'GPT-OSS 120B (Groq)',
    freeTier: { rpm: 10, rpd: 100, tpm: 8000, note: '10 requests/min, 100/day, 8,000 tokens/min' },
    pricing: [{ inPerM: 0.33, outPerM: 0.71 }],
  },
};

export const DEFAULT_MODEL = 'gemini-3.8-flash';

export const PROVIDERS = {
  gemini: { label: 'Google Gemini', keyName: 'geminiKey', keyHelp: 'https://aistudio.google.com/apikey' },
  groq: { label: 'Groq', keyName: 'groqKey', keyHelp: 'https://console.groq.com/keys' },
};

/** A model from the registry, or a custom ID (cost then unknown). */
export function resolveModel(id, providerHint) {
  if (MODELS[id]) return MODELS[id];
  const provider = providerHint || (String(id).startsWith('gemini') ? 'gemini' : 'groq');
  return { id, provider, label: id, pricing: null, freeTier: null };
}

/**
 * How long to wait between requests to stay inside a model's free-tier limits,
 * given roughly how many tokens each request uses.
 */
export function freeTierIntervalMs(model, tokensPerRequest = 3000) {
  const f = model?.freeTier;
  if (!f) return 0;
  const byRpm = f.rpm ? 60000 / f.rpm : 0;
  const byTpm = f.tpm ? (tokensPerRequest / f.tpm) * 60000 : 0;
  return Math.ceil(Math.max(byRpm, byTpm) * 1.1); // 10% margin
}

function localDate(d) {
  const z = new Date(d);
  return `${z.getFullYear()}-${String(z.getMonth() + 1).padStart(2, '0')}-${String(z.getDate()).padStart(2, '0')}`;
}

/**
 * Cost in USD at list price for one request. usage = { inputTokens, outputTokens } where
 * outputTokens already includes any thinking/reasoning tokens. Returns null when the price is unknown.
 */
export function costUsd(model, usage, when = new Date()) {
  if (!model?.pricing || !usage) return null;
  const day = localDate(when);
  const tier = model.pricing.find((p) => !p.until || day <= p.until) || model.pricing[model.pricing.length - 1];
  const long = tier.longPromptOver && usage.inputTokens > tier.longPromptOver;
  const inPerM = long ? tier.longInPerM : tier.inPerM;
  const outPerM = long ? tier.longOutPerM : tier.outPerM;
  return (usage.inputTokens * inPerM + usage.outputTokens * outPerM) / 1e6;
}

export function formatUsd(x) {
  if (x === null || x === undefined) return '—';
  if (x === 0) return '$0';
  if (x < 0.01) return `$${x.toFixed(5)}`;
  return `$${x.toFixed(4)}`;
}
