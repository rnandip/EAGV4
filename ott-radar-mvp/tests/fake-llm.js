// A fake Gemini + Groq for tests and for `node bench/run.mjs --mock`.
// It speaks the real streaming formats (Gemini streamGenerateContent SSE, Groq/OpenAI chat-completion SSE),
// answers benchmark tasks correctly by default, and can be told to make specific mistakes.

import { verdict } from '../extension/src/lib/view.js';

const enc = new TextEncoder();

function sseResponse(events, { chunkDelayMs = 0, splitEvery = 0 } = {}) {
  const payload = events.join('');
  const pieces = [];
  if (splitEvery > 0) for (let i = 0; i < payload.length; i += splitEvery) pieces.push(payload.slice(i, i + splitEvery));
  else pieces.push(...events);
  const stream = new ReadableStream({
    async start(ctl) {
      for (const p of pieces) {
        if (chunkDelayMs) await new Promise((r) => setTimeout(r, chunkDelayMs));
        ctl.enqueue(enc.encode(p));
      }
      ctl.close();
    },
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

const chunksOf = (text, n = 14) => {
  const out = [];
  for (let i = 0; i < text.length; i += n) out.push(text.slice(i, i + n));
  return out;
};
const tokens = (s) => Math.max(1, Math.ceil(String(s).length / 4));

export function groqSse(text, { inputTokens = 100, reasoning = 30, usageIn = 'x_groq' } = {}) {
  const base = { id: 'chatcmpl-fake', object: 'chat.completion.chunk', model: 'openai/gpt-oss-120b' };
  const usage = { prompt_tokens: inputTokens, completion_tokens: tokens(text) + reasoning, total_tokens: inputTokens + tokens(text) + reasoning, completion_tokens_details: { reasoning_tokens: reasoning } };
  const chunk = (obj) => `data: ${JSON.stringify({ ...base, ...obj })}\n\n`;
  return [
    chunk({ choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] }),
    chunk({ choices: [{ index: 0, delta: { reasoning: 'Let me check the catalog.' }, finish_reason: null }] }), // must be ignored
    ...chunksOf(text).map((t) => chunk({ choices: [{ index: 0, delta: { content: t }, finish_reason: null }] })),
    chunk({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], ...(usageIn === 'x_groq' ? { x_groq: { id: 'req_fake', usage } } : usageIn === 'usage' ? { usage } : {}) }),
    'data: [DONE]\n\n',
  ];
}

export function geminiSse(text, { inputTokens = 100, thoughts = 40, finishReason = 'STOP' } = {}) {
  const parts = chunksOf(text, 40);
  return parts.map((t, i) => {
    const last = i === parts.length - 1;
    const obj = { candidates: [{ content: { role: 'model', parts: [{ text: t }] }, ...(last ? { finishReason } : {}) }], modelVersion: 'gemini-3.8-flash' };
    if (last) obj.usageMetadata = { promptTokenCount: inputTokens, candidatesTokenCount: tokens(text), thoughtsTokenCount: thoughts, totalTokenCount: inputTokens + tokens(text) + thoughts };
    return `data: ${JSON.stringify(obj)}\r\n\r\n`;
  });
}

/** Correct picks for a benchmark task, from its checks. */
export function oraclePicks(task, items) {
  const c = task.checks || {};
  if (c.expectEmpty) return [];
  if (c.mustInclude) return c.mustInclude.map((id) => items.find((i) => i.id === id));
  const pool = items.filter(
    (it) =>
      (!c.lang || it.lang === c.lang) &&
      (!c.providers || it.providers.some((p) => c.providers.includes(p.id))) &&
      (!c.genre || it.genres.includes(c.genre)) &&
      (!c.labels || c.labels.includes(verdict(it).id)) &&
      (!c.notLabels || !c.notLabels.includes(verdict(it).id)) &&
      (!c.maxRuntime || it.runtime <= c.maxRuntime) &&
      (!c.minRuntime || it.runtime >= c.minRuntime) &&
      (!c.rtMin || (it.ratings.critics.rt?.value ?? -1) >= c.rtMin) &&
      (!c.releasedFrom || it.releaseDate >= c.releasedFrom),
  );
  const n = c.exactPicks ?? Math.min(5, Math.max(c.minPicks ?? 1, c.expectAll?.length ?? 0, 2));
  return pool.slice(0, n);
}

export function replyJson(picks, summary = 'Here are the best matches from the catalog.') {
  return JSON.stringify({
    summary: picks.length ? summary : 'Nothing in the catalog matches that request.',
    picks: picks.map((it) => ({ id: it.id, title: it.title, reason: `${it.title} matches what you asked for.`, fit: 'strong' })),
  });
}

/**
 * fetch() replacement.
 *  tasks/items: the benchmark data (optional; without them it picks the first catalog movies)
 *  flaws: { [modelId]: { [taskId]: 'fence' | 'prose-once' | 'hallucinate-once' | 'schema-once' | 'wrong' | 'broken' } }
 *  status: { [modelId]: [httpStatus, ...] } statuses to return before succeeding (e.g. [429])
 */
export function fakeLlmFetch({ tasks = [], items = [], flaws = {}, status = {}, chunkDelayMs = 0, splitEvery = 0, respond } = {}) {
  const calls = [];
  const statusQueue = Object.fromEntries(Object.entries(status).map(([k, v]) => [k, [...v]]));

  async function fetchImpl(url, init = {}) {
    const u = new URL(url);
    const body = JSON.parse(init.body || '{}');
    const headers = Object.fromEntries(Object.entries(init.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
    let provider;
    let model;
    let system;
    let msgs;
    if (u.hostname === 'api.groq.com') {
      provider = 'groq';
      model = body.model;
      system = body.messages[0].role === 'system' ? body.messages[0].content : '';
      msgs = body.messages.filter((m) => m.role !== 'system').map((m) => ({ role: m.role, text: m.content }));
      if (!headers.authorization) return new Response(JSON.stringify({ error: { message: 'Invalid API Key' } }), { status: 401 });
    } else if (u.hostname === 'generativelanguage.googleapis.com') {
      provider = 'gemini';
      model = decodeURIComponent(u.pathname.split('/').pop().split(':')[0]);
      system = body.systemInstruction?.parts?.[0]?.text;
      msgs = body.contents.map((c) => ({ role: c.role === 'model' ? 'assistant' : 'user', text: c.parts[0].text }));
      if (!headers['x-goog-api-key']) return new Response(JSON.stringify({ error: { message: 'API key not valid' } }), { status: 400 });
    } else {
      throw new TypeError(`fake-llm: unexpected URL ${url}`);
    }
    if (headers.authorization === 'Bearer bad' || headers['x-goog-api-key'] === 'bad') {
      return new Response(JSON.stringify({ error: { message: 'invalid x-api-key' } }), { status: 401 });
    }
    calls.push({ provider, model, url, body, headers, system, messages: msgs });

    const q = statusQueue[model];
    if (q?.length) {
      const s = q.shift();
      return new Response(JSON.stringify({ error: { message: `fake ${s}` } }), { status: s, headers: { 'retry-after': '0' } });
    }

    const query = msgs[0].text;
    const isRetry = msgs.length > 1;
    const task = tasks.find((t) => t.query === query);
    const flaw = task ? flaws[model]?.[task.id] : undefined;

    let text;
    if (respond) {
      text = respond({ provider, model, query, isRetry, messages: msgs, system, body });
    } else {
      const pool = items.length ? items : catalogFromPrompt(system);
      const correct = task ? oraclePicks(task, pool) : pool.slice(0, 2);
      const good = replyJson(correct);
      text = good;
      if (flaw === 'fence') text = '```json\n' + good + '\n```';
      if (flaw === 'prose-once' && !isRetry) text = 'Here are my picks:\n' + good;
      if (flaw === 'hallucinate-once' && !isRetry) text = JSON.stringify({ summary: 'Try these.', picks: [{ id: 9999, title: 'Baahubali 2', reason: 'Epic.', fit: 'strong' }] });
      if (flaw === 'schema-once' && !isRetry) text = JSON.stringify({ summary: 'Try these.', picks: correct.map((it) => ({ id: String(it.id), title: it.title, reason: 'Good.' })) });
      if (flaw === 'wrong') {
        const wrong = pool.find((it) => !correct.includes(it) && it.lang !== task?.checks?.lang) || pool[pool.length - 1];
        text = replyJson([wrong]);
      }
      if (flaw === 'broken') text = good.slice(0, Math.floor(good.length / 2));
    }

    const inputTokens = tokens(system) + msgs.reduce((s, m) => s + tokens(m.text), 0);
    if (provider === 'groq' && body.stream === false) {
      // Groq JSON-schema mode: one JSON response, no streaming.
      const usage = { prompt_tokens: inputTokens, completion_tokens: tokens(text) + 30, completion_tokens_details: { reasoning_tokens: 30 } };
      return new Response(JSON.stringify({ id: 'chatcmpl-fake', choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }], usage }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    const events = provider === 'groq' ? groqSse(text, { inputTokens }) : geminiSse(text, { inputTokens });
    return sseResponse(events, { chunkDelayMs, splitEvery });
  }

  return { fetchImpl, calls };
}

// Without benchmark data, read movies back out of the catalog lines in the system prompt.
function catalogFromPrompt(system = '') {
  const lines = system.split('\nCATALOG\n')[1]?.split('\n').slice(1) || [];
  return lines.map((l) => {
    const [id, title] = l.split(' | ');
    return { id: Number(id), title, lang: '', providers: [], genres: [], ratings: { critics: {} } };
  });
}
