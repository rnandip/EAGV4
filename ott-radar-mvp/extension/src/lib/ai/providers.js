// Streaming calls to two free-tier providers, with no SDKs:
//   Gemini  generateContent streaming (Server-Sent Events)
//   Groq    OpenAI-compatible chat completions (Server-Sent Events)
// Text is passed to onText as it arrives.

import { nativeSchema } from './schema.js';

export class LlmError extends Error {
  constructor(code, message, { status, retryAfterMs, failedGeneration } = {}) {
    super(message);
    // BAD_KEY | RATE_LIMIT | QUOTA_DAY | OVERLOADED | BAD_REQUEST | SCHEMA_REJECTED | NETWORK | HTTP | STREAM | ABORTED | TIMEOUT
    this.code = code;
    this.status = status;
    this.retryAfterMs = retryAfterMs;
    this.failedGeneration = failedGeneration;
  }
}

const LABEL = { gemini: 'Gemini', groq: 'Groq' };

/** Parse an SSE byte stream into { event, data } records. Handles events split across chunks and CRLF. */
export async function* readSse(body) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  const parse = (raw) => {
    let event = 'message';
    const data = [];
    for (const line of raw.split(/\r?\n/)) {
      if (!line || line.startsWith(':')) continue;
      const i = line.indexOf(':');
      const field = i < 0 ? line : line.slice(0, i);
      const value = i < 0 ? '' : line.slice(i + 1).replace(/^ /, '');
      if (field === 'event') event = value;
      else if (field === 'data') data.push(value);
    }
    return data.length ? { event, data: data.join('\n') } : null;
  };
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let m;
    while ((m = buf.match(/\r?\n\r?\n/))) {
      const rec = parse(buf.slice(0, m.index));
      buf = buf.slice(m.index + m[0].length);
      if (rec) yield rec;
    }
  }
  buf += decoder.decode();
  if (buf.trim()) {
    const rec = parse(buf);
    if (rec) yield rec;
  }
}

// "17s", "1.5s", "7m12.3s" → milliseconds
function durationMs(s) {
  if (!s) return undefined;
  const m = String(s).match(/(?:(\d+(?:\.\d+)?)m)?(\d+(?:\.\d+)?)s/);
  if (!m) return undefined;
  return Math.round((Number(m[1] || 0) * 60 + Number(m[2])) * 1000);
}

async function errorFromResponse(res, label) {
  let body = null;
  try {
    body = await res.json();
  } catch {
    /* not JSON */
  }
  const err = body?.error || {};
  const detail = err.message || body?.message || '';
  const s = res.status;
  const msg = (base) => `${label}: ${base}${detail ? ` (${detail})` : ''}`;

  // How long the provider asks us to wait: Retry-After header, Gemini RetryInfo, or "try again in 7.5s".
  const header = Number(res.headers?.get?.('retry-after'));
  const retryInfo = (err.details || []).find((d) => String(d['@type'] || '').endsWith('RetryInfo'))?.retryDelay;
  const inText = detail.match(/(?:try again|retry) in ((?:\d+m)?\d+(?:\.\d+)?s)/i)?.[1];
  const retryAfterMs = Number.isFinite(header) && header > 0 ? header * 1000 : durationMs(retryInfo) ?? durationMs(inText);

  if (s === 401 || s === 403 || (s === 400 && /api key not valid|API_KEY_INVALID|invalid api key/i.test(detail))) {
    return new LlmError('BAD_KEY', msg('the API key was rejected. Check it in Settings'), { status: s });
  }
  if (s === 429) {
    const quotaIds = JSON.stringify(err.details || []);
    if (/per ?day|PerDay|RPD|daily/i.test(detail) || /PerDay/i.test(quotaIds)) {
      const when = label === 'Gemini' ? ' It resets at midnight Pacific time (1:30 pm IST).' : '';
      return new LlmError('QUOTA_DAY', `${label}: today's free-tier requests for this model are used up.${when}${detail ? ` (${detail.slice(0, 200)})` : ''}`, { status: s, retryAfterMs });
    }
    return new LlmError('RATE_LIMIT', msg('rate limit reached'), { status: s, retryAfterMs });
  }
  if (s === 400 && (err.code === 'json_validate_failed' || /does not match the expected schema/i.test(detail))) {
    return new LlmError('SCHEMA_REJECTED', msg('the reply did not match the schema'), { status: s, failedGeneration: err.failed_generation });
  }
  if (s === 529 || s === 503 || s === 500) return new LlmError('OVERLOADED', msg('the service is busy'), { status: s, retryAfterMs });
  if (s === 400 || s === 404) return new LlmError('BAD_REQUEST', msg(`request rejected (HTTP ${s})`), { status: s });
  return new LlmError('HTTP', msg(`HTTP ${s}`), { status: s, retryAfterMs });
}

// ---------- Gemini ----------

// Which native-schema field this Gemini API accepts; learned on first use.
let geminiSchemaField = 'responseFormat';

// Thinking levels a Gemini model rejected ("Thinking level X is not supported for this model").
// We step down and remember the answer for this session.
const thinkingOverride = new Map(); // "model|LEVEL" -> level to use instead ('' = send no thinkingConfig)
const THINKING_FALLBACK = { MINIMAL: 'LOW', HIGH: 'MEDIUM', MEDIUM: 'LOW', LOW: '' };

function effectiveThinking(modelId, level) {
  const want = String(level || '').toUpperCase();
  if (!want) return '';
  return thinkingOverride.has(`${modelId}|${want}`) ? thinkingOverride.get(`${modelId}|${want}`) : want;
}

function geminiRequest({ model, apiKey, system, messages, schema, native, maxTokens, thinkingLevel }) {
  const generationConfig = { maxOutputTokens: maxTokens };
  const level = effectiveThinking(model.id, thinkingLevel);
  if (level) generationConfig.thinkingConfig = { thinkingLevel: level };
  if (native && schema) {
    const s = nativeSchema(schema, 'gemini');
    if (geminiSchemaField === 'responseFormat') generationConfig.responseFormat = { text: { mimeType: 'application/json', schema: s } };
    else Object.assign(generationConfig, { responseMimeType: 'application/json', responseJsonSchema: s });
  }
  const body = {
    systemInstruction: { parts: [{ text: system }] },
    contents: messages.map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.text }] })),
    generationConfig,
  };
  return {
    url: `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model.id)}:streamGenerateContent?alt=sse`,
    init: {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify(body),
    },
  };
}

async function readGemini(res, onDelta) {
  const usage = { inputTokens: 0, outputTokens: 0, thinkingTokens: 0 };
  let stopReason = null;
  for await (const { data } of readSse(res.body)) {
    let ev;
    try {
      ev = JSON.parse(data);
    } catch {
      continue;
    }
    if (ev.error) throw new LlmError('STREAM', `Gemini: ${ev.error.message || 'stream error'}`);
    const cand = ev.candidates?.[0];
    for (const part of cand?.content?.parts || []) {
      if (part.text && !part.thought) onDelta(part.text);
    }
    if (cand?.finishReason) stopReason = cand.finishReason;
    const u = ev.usageMetadata;
    if (u) {
      usage.inputTokens = u.promptTokenCount ?? usage.inputTokens;
      usage.thinkingTokens = u.thoughtsTokenCount ?? 0;
      usage.outputTokens = (u.candidatesTokenCount ?? 0) + usage.thinkingTokens; // thinking is billed as output
    }
  }
  if (['SAFETY', 'PROHIBITED_CONTENT', 'BLOCKLIST'].includes(stopReason)) {
    throw new LlmError('STREAM', `Gemini stopped the reply (${stopReason}).`);
  }
  return { usage, stopReason };
}

// ---------- Groq (OpenAI-compatible) ----------

function groqRequest({ model, apiKey, system, messages, schema, native, maxTokens }) {
  const body = {
    model: model.id,
    messages: [{ role: 'system', content: system }, ...messages.map((m) => ({ role: m.role, content: m.text }))],
    max_completion_tokens: maxTokens,
    // GPT-OSS is a reasoning model: keep reasoning short and out of the reply text.
    reasoning_effort: 'low',
    include_reasoning: false,
    // Groq can't stream when its JSON-schema mode is on, so that mode returns the reply in one piece.
    stream: !(native && schema),
  };
  if (native && schema) {
    body.response_format = { type: 'json_schema', json_schema: { name: 'ott_radar_picks', strict: true, schema: nativeSchema(schema, 'groq') } };
  }
  return {
    url: 'https://api.groq.com/openai/v1/chat/completions',
    init: {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      body: JSON.stringify(body),
    },
  };
}

function groqUsage(u, text) {
  if (!u) {
    // Not reported: estimate (about 4 characters per token) so cost isn't silently zero.
    return { inputTokens: 0, outputTokens: Math.ceil(text.length / 4), thinkingTokens: 0, estimated: true };
  }
  return {
    inputTokens: u.prompt_tokens ?? 0,
    outputTokens: u.completion_tokens ?? 0, // includes reasoning tokens
    thinkingTokens: u.completion_tokens_details?.reasoning_tokens ?? 0,
  };
}

async function readGroq(res, onDelta) {
  const isStream = /event-stream/.test(res.headers?.get?.('content-type') || '');
  if (!isStream) {
    const j = await res.json();
    const choice = j.choices?.[0];
    const text = choice?.message?.content || '';
    if (text) onDelta(text);
    return { usage: groqUsage(j.usage, text), stopReason: choice?.finish_reason ?? null };
  }
  let usage = null;
  let stopReason = null;
  let text = '';
  for await (const { data } of readSse(res.body)) {
    if (data.trim() === '[DONE]') break;
    let ev;
    try {
      ev = JSON.parse(data);
    } catch {
      continue;
    }
    if (ev.error) throw new LlmError('STREAM', `Groq: ${ev.error.message || 'stream error'}`);
    const choice = ev.choices?.[0];
    const piece = choice?.delta?.content; // reasoning, if any, arrives in delta.reasoning and is ignored
    if (piece) {
      text += piece;
      onDelta(piece);
    }
    if (choice?.finish_reason) stopReason = choice.finish_reason;
    const u = ev.usage || ev.x_groq?.usage;
    if (u) usage = u;
  }
  return { usage: groqUsage(usage, text), stopReason };
}

// ---------- public ----------

const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(t);
      reject(new LlmError('ABORTED', 'Stopped.'));
    });
  });

/**
 * Stream one completion.
 * messages: [{ role: 'user' | 'assistant', text }]
 * onText(fullTextSoFar) is called as text arrives.
 * Returns { text, usage: { inputTokens, outputTokens, thinkingTokens }, ttftMs, totalMs, stopReason, transportRetries }.
 * Per-minute rate limits and overloads are retried (up to 4 times, waiting as long as the provider asks,
 * at most 65 s); that waiting is not counted in latency. Used-up daily quotas are not retried.
 */
export async function streamCompletion({
  model,
  apiKey,
  system,
  messages,
  schema,
  native = false,
  maxTokens,
  thinkingLevel = 'low',
  onText = () => {},
  signal,
  fetchImpl = fetch,
  timeoutMs = 90000,
  maxRateRetries = 4,
  now = () => performance.now(),
}) {
  const label = LABEL[model.provider] || model.provider;
  if (!apiKey) throw new LlmError('BAD_KEY', `Add your ${label} API key in Settings.`);
  let transportRetries = 0;

  for (let attempt = 0; ; attempt++) {
    const req =
      model.provider === 'gemini'
        ? geminiRequest({ model, apiKey, system, messages, schema, native, maxTokens: maxTokens ?? 4096, thinkingLevel })
        : groqRequest({ model, apiKey, system, messages, schema, native, maxTokens: maxTokens ?? 2048 });

    const ctl = new AbortController();
    const onAbort = () => ctl.abort();
    signal?.addEventListener('abort', onAbort);
    const timer = setTimeout(() => ctl.abort('timeout'), timeoutMs);
    const t0 = now();
    let ttftMs = null;
    let text = '';
    try {
      let res;
      try {
        res = await fetchImpl(req.url, { ...req.init, signal: ctl.signal });
      } catch {
        if (signal?.aborted) throw new LlmError('ABORTED', 'Stopped.');
        if (ctl.signal.aborted) throw new LlmError('TIMEOUT', `${label} did not answer in time.`);
        throw new LlmError('NETWORK', `Could not reach ${label}. Check your connection.`);
      }
      if (!res.ok) {
        const err = await errorFromResponse(res, label);
        err.elapsedMs = now() - t0;
        // Gemini: if the newer schema field is not accepted, fall back to the older one once.
        if (model.provider === 'gemini' && native && err.code === 'BAD_REQUEST' && geminiSchemaField === 'responseFormat' && /responseFormat|response_format|Unknown name/i.test(err.message)) {
          geminiSchemaField = 'responseJsonSchema';
          continue;
        }
        // Gemini: this model doesn't support the requested thinking level. Step down and try again.
        const sent = effectiveThinking(model.id, thinkingLevel);
        if (model.provider === 'gemini' && err.code === 'BAD_REQUEST' && sent && /thinking/i.test(err.message) && /not supported|unsupported|invalid/i.test(err.message)) {
          thinkingOverride.set(`${model.id}|${String(thinkingLevel).toUpperCase()}`, THINKING_FALLBACK[sent] ?? '');
          continue;
        }
        throw err;
      }
      const reader = model.provider === 'gemini' ? readGemini : readGroq;
      const { usage, stopReason } = await reader(res, (delta) => {
        if (ttftMs === null) ttftMs = now() - t0;
        text += delta;
        onText(text);
      });
      return { text, usage, ttftMs: ttftMs ?? now() - t0, totalMs: now() - t0, stopReason, transportRetries };
    } catch (err) {
      const e =
        err instanceof LlmError
          ? err
          : signal?.aborted
            ? new LlmError('ABORTED', 'Stopped.')
            : ctl.signal.aborted
              ? new LlmError('TIMEOUT', `${label} did not answer in time.`)
              : new LlmError('STREAM', `${label}: the stream broke (${err.message || err}).`);
      const retryable = (e.code === 'RATE_LIMIT' || e.code === 'OVERLOADED') && attempt < maxRateRetries;
      if (!retryable) throw e;
      transportRetries++;
      await sleep(Math.min(65000, e.retryAfterMs ?? 5000 * 2 ** attempt), signal);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }
}

/** For tests: forget what we learned about the Gemini API. */
export function _resetGeminiSchemaField() {
  geminiSchemaField = 'responseFormat';
  thinkingOverride.clear();
}
