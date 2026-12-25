// "Ask OTT Radar": the model picks movies from your catalog and replies in JSON that must
// follow RECS_SCHEMA. Every reply is validated (JSON → schema → catalog). If validation fails,
// we retry once and tell the model exactly what was wrong.

import { LANGUAGE_LABEL } from '../config.js';
import { verdict } from '../view.js';
import { RECS_SCHEMA, validateSchema } from './schema.js';
import { extractJson } from './json.js';
import { streamCompletion, LlmError } from './providers.js';
import { costUsd } from './models.js';

const norm = (s) => String(s ?? '').toLowerCase().normalize('NFKC').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

export function indexCatalog(items) {
  return new Map(items.map((it) => [Number(it.id), it]));
}

function isoDay(d) {
  const z = new Date(d);
  return `${z.getFullYear()}-${String(z.getMonth() + 1).padStart(2, '0')}-${String(z.getDate()).padStart(2, '0')}`;
}

/** One compact line per movie, so a 120-movie catalog stays around 5,000 tokens. */
export function catalogLines(items) {
  const head = 'id | title | original title | language | released | runtime | genres | streaming on | Radar label (score) | IMDb | RT critics';
  const rows = items.map((it) => {
    const v = verdict(it);
    const a = it.ratings?.audience || {};
    const c = it.ratings?.critics || {};
    return [
      it.id,
      it.title,
      it.originalTitle && it.originalTitle !== it.title ? it.originalTitle : '',
      LANGUAGE_LABEL[it.lang] || it.lang,
      it.releaseDate || '',
      it.runtime ? `${it.runtime} min` : '',
      (it.genres || []).join(', '),
      (it.providers || []).map((p) => p.name).join(', '),
      v.score === null ? v.label : `${v.label} (${Math.round(v.score)})`,
      a.imdb ? `${a.imdb.value.toFixed(1)} (${a.imdb.votes ?? 0} votes)` : '',
      c.rt ? `${c.rt.value}%` : '',
    ].join(' | ');
  });
  return [head, ...rows].join('\n');
}

export function systemPrompt(items, { today, native }) {
  return [
    "You are OTT Radar's movie picker for viewers in India.",
    'Recommend movies ONLY from the catalog below. It lists the newest Telugu, Hindi and English movies streaming in India.',
    '',
    'Rules:',
    '- Use only ids and titles that appear in the catalog. Never invent a movie, and copy the title exactly.',
    '- Respect every constraint in the request: language, OTT platform, runtime, genre, Radar label, ratings, dates and how many movies.',
    '- If nothing in the catalog fits, return an empty "picks" array and say why in "summary".',
    '- Best match first. At most 5 picks; fewer if the user asks for fewer.',
    '- "reason" is one short sentence (under 160 characters) using facts from the catalog.',
    '- "fit" is "strong" if the movie meets every part of the request, otherwise "partial".',
    native
      ? '- Reply with the JSON object only.'
      : '- Reply with ONE JSON object and nothing else: no markdown, no code fences, no text before or after it.',
    '',
    native ? '' : `The JSON must follow this JSON Schema:\n${JSON.stringify(RECS_SCHEMA)}\n`,
    `Today is ${today}. Runtime is in minutes. "Radar label" is OTT Radar's verdict from the ratings (Must watch ≥ 78, Worth a try 68-77, Timepass 58-67, Skip < 58).`,
    '',
    'CATALOG',
    catalogLines(items),
  ]
    .filter((l) => l !== null)
    .join('\n');
}

/**
 * Validate a finished reply in three steps. Returns
 * { ok, jsonOk, schemaOk, catalogOk, value, errors, fenced }.
 */
export function validateReply(text, catalogIndex) {
  const parsed = extractJson(text);
  if (!parsed.ok) return { ok: false, jsonOk: false, schemaOk: false, catalogOk: false, value: null, errors: [parsed.error] };
  const value = parsed.value;
  const schemaErrors = validateSchema(value, RECS_SCHEMA);
  if (schemaErrors.length) {
    return { ok: false, jsonOk: true, schemaOk: false, catalogOk: false, value, errors: schemaErrors, fenced: parsed.fenced };
  }
  const errors = [];
  const seen = new Set();
  value.picks.forEach((p, i) => {
    const it = catalogIndex.get(p.id);
    if (!it) {
      errors.push(`picks[${i}].id: ${p.id} is not in the catalog. Use only ids from the catalog.`);
      return;
    }
    if (seen.has(p.id)) errors.push(`picks[${i}].id: ${p.id} is listed twice.`);
    seen.add(p.id);
    const ok = [it.title, it.originalTitle].some((t) => t && norm(t) === norm(p.title));
    if (!ok) errors.push(`picks[${i}].title: "${p.title}" does not match the catalog title for id ${p.id}, which is "${it.title}".`);
  });
  return { ok: errors.length === 0, jsonOk: true, schemaOk: true, catalogOk: errors.length === 0, value, errors, fenced: parsed.fenced };
}

/**
 * Keep the prompt inside a free tier's tokens-per-minute limit (Groq: 8,000) by sending only the
 * newest movies if the list is long. Estimates ~3.5 characters per token to be safe with Indian scripts.
 */
export function fitCatalog(items, budgetTokens, opts) {
  if (!budgetTokens) return items;
  let list = [...items].sort((a, b) => (b.releaseDate || '').localeCompare(a.releaseDate || ''));
  while (list.length > 20 && systemPrompt(list, opts).length / 3.5 > budgetTokens) list = list.slice(0, Math.floor(list.length * 0.85));
  return list;
}

export function retryMessage(errors) {
  return [
    'Your previous reply failed validation:',
    ...errors.slice(0, 8).map((e) => `- ${e}`),
    '',
    'Reply again with only the corrected JSON object, following the schema and using only movies from the catalog.',
  ].join('\n');
}

/**
 * Demo only: spoil a valid reply so it fails validation and the retry path can be shown live.
 * Changes the first pick's id to one that is not in the catalog, or (with no picks) adds a field
 * the schema does not allow. Returns null if the text is not JSON (it will fail validation anyway).
 */
export function breakReply(text) {
  const parsed = extractJson(text);
  if (!parsed.ok || typeof parsed.value !== 'object' || parsed.value === null) return null;
  const value = structuredClone(parsed.value);
  if (Array.isArray(value.picks) && value.picks.length && value.picks[0] && typeof value.picks[0] === 'object') {
    value.picks[0].id = 999999;
    return { text: JSON.stringify(value), what: 'changed the first pick\'s id to 999999, which is not in your list' };
  }
  value.rating = 5;
  return { text: JSON.stringify(value), what: 'added a "rating" field, which the schema does not allow' };
}

/**
 * Ask the model. Streams attempt 1; if the reply fails validation, retries once with the errors.
 * onUpdate receives { type: 'attempt', attempt } | { type: 'text', attempt, text } | { type: 'checked', attempt, check }.
 * Returns { ok, value, attempts: [...], usage, costUsd, totalMs, ttftMs, firstTryValidJson, finalValidJson }.
 */
export async function askRadar({
  query,
  items,
  model,
  apiKey,
  native = false,
  thinkingLevel = 'low',
  today = isoDay(new Date()),
  onUpdate = () => {},
  signal,
  fetchImpl = fetch,
  priceDate = new Date(),
  breakFirstReply = false, // demo switch: force attempt 1 to fail validation so the retry can be shown
}) {
  const index = indexCatalog(items);
  let demo = null;
  // Leave room for the reply and a retry inside a tokens-per-minute free tier.
  const promptItems = fitCatalog(items, model.freeTier?.tpm ? Math.floor(model.freeTier.tpm * 0.6) : 0, { today, native });
  const system = systemPrompt(promptItems, { today, native });
  let messages = [{ role: 'user', text: query }];
  const attempts = [];

  for (let attempt = 1; attempt <= 2; attempt++) {
    onUpdate({ type: 'attempt', attempt });
    let res;
    try {
      res = await streamCompletion({
        model,
        apiKey,
        system,
        messages,
        schema: RECS_SCHEMA,
        native,
        thinkingLevel,
        signal,
        fetchImpl,
        onText: (text) => onUpdate({ type: 'text', attempt, text }),
      });
    } catch (err) {
      // Groq's JSON-schema mode rejects a non-matching reply with HTTP 400. Treat it like a reply that
      // failed our validation, so it gets the same single retry.
      if (!(err instanceof LlmError) || err.code !== 'SCHEMA_REJECTED') throw err;
      const text = err.failedGeneration || '';
      res = { text, usage: { inputTokens: 0, outputTokens: 0, thinkingTokens: 0 }, ttftMs: err.elapsedMs ?? 0, totalMs: err.elapsedMs ?? 0, stopReason: 'schema_rejected', transportRetries: 0 };
      if (text) onUpdate({ type: 'text', attempt, text });
    }
    if (breakFirstReply && attempt === 1) {
      const broken = breakReply(res.text);
      if (broken) {
        demo = { what: broken.what, originalText: res.text };
        res = { ...res, text: broken.text };
        onUpdate({ type: 'text', attempt, text: res.text });
        onUpdate({ type: 'demo', attempt, what: broken.what });
      }
    }
    const check = validateReply(res.text, index);
    if (res.stopReason === 'schema_rejected') {
      Object.assign(check, { ok: false, schemaOk: false, catalogOk: false });
      check.errors.unshift('The provider rejected the reply because it did not match the JSON schema.');
    }
    if (!check.ok && ['max_tokens', 'MAX_TOKENS', 'length'].includes(res.stopReason)) {
      check.errors.unshift('The reply was cut off (it hit the token limit). Keep reasons short.');
    }
    attempts.push({ attempt, ...res, check, requestMessages: messages.length });
    onUpdate({ type: 'checked', attempt, check });
    if (check.ok) break;
    if (attempt === 1) {
      messages = [
        ...messages,
        { role: 'assistant', text: res.text.trim() || '(empty reply)' },
        { role: 'user', text: retryMessage(check.errors) },
      ];
    }
  }

  const usage = attempts.reduce(
    (u, a) => ({
      inputTokens: u.inputTokens + a.usage.inputTokens,
      outputTokens: u.outputTokens + a.usage.outputTokens,
      thinkingTokens: u.thinkingTokens + (a.usage.thinkingTokens || 0),
    }),
    { inputTokens: 0, outputTokens: 0, thinkingTokens: 0 },
  );
  const last = attempts[attempts.length - 1];
  const cost = attempts.map((a) => costUsd(model, a.usage, priceDate));
  return {
    ok: last.check.ok,
    value: last.check.ok ? last.check.value : null,
    errors: last.check.errors,
    attempts,
    retried: attempts.length > 1,
    firstTryValidJson: attempts[0].check.jsonOk && attempts[0].check.schemaOk,
    finalValidJson: last.check.jsonOk && last.check.schemaOk,
    usage,
    costUsd: cost.some((c) => c === null) ? null : cost.reduce((s, c) => s + c, 0),
    totalMs: attempts.reduce((s, a) => s + a.totalMs, 0),
    ttftMs: attempts[0].ttftMs,
    demo,
  };
}
