import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { readSse, streamCompletion, LlmError, _resetGeminiSchemaField } from '../extension/src/lib/ai/providers.js';
import { extractJson, parsePartialJson } from '../extension/src/lib/ai/json.js';
import { RECS_SCHEMA, validateSchema, nativeSchema } from '../extension/src/lib/ai/schema.js';
import { validateReply, indexCatalog, askRadar, systemPrompt } from '../extension/src/lib/ai/recommend.js';
import { MODELS, costUsd } from '../extension/src/lib/ai/models.js';
import { runBench, checkTask, summaryMarkdown, detailMarkdown, rowsCsv } from '../extension/src/lib/ai/bench.js';
import { fakeLlmFetch, oraclePicks, replyJson } from './fake-llm.js';

const { items, today } = JSON.parse(fs.readFileSync(new URL('../extension/src/bench/data/catalog.json', import.meta.url)));
const { tasks } = JSON.parse(fs.readFileSync(new URL('../extension/src/bench/data/tasks.json', import.meta.url)));
const index = indexCatalog(items);
const GROQ = MODELS['openai/gpt-oss-120b'];
const LITE = MODELS['gemini-3.5-flash-lite'];
const FLASH = MODELS['gemini-3.8-flash'];

const streamOf = (pieces) =>
  new ReadableStream({
    start(c) {
      for (const p of pieces) c.enqueue(new TextEncoder().encode(p));
      c.close();
    },
  });

// ---------- SSE ----------

test('SSE reader handles events split across chunks, CRLF, comments and multi-line data', async () => {
  const raw = ': keep-alive\n\nevent: a\ndata: {"x":1}\n\nevent: b\r\ndata: line1\r\ndata: line2\r\n\r\ndata: last';
  const out = [];
  for await (const e of readSse(streamOf(raw.match(/[\s\S]{1,5}/g)))) out.push(e);
  assert.deepEqual(out, [
    { event: 'a', data: '{"x":1}' },
    { event: 'b', data: 'line1\nline2' },
    { event: 'message', data: 'last' },
  ]);
});

// ---------- streaming providers ----------

test('Groq: streams text as it arrives, ignores reasoning, reads usage, sends the key as a Bearer token', async () => {
  const fake = fakeLlmFetch({ respond: () => '{"summary":"ok","picks":[]}', splitEvery: 7 });
  const seen = [];
  const r = await streamCompletion({ model: GROQ, apiKey: 'gsk', system: 'S', messages: [{ role: 'user', text: 'hi' }], fetchImpl: fake.fetchImpl, onText: (t) => seen.push(t) });
  assert.equal(r.text, '{"summary":"ok","picks":[]}', 'reasoning deltas are not part of the reply');
  assert.ok(seen.length > 1, 'text arrives in pieces');
  assert.ok(seen.every((t, i) => i === 0 || t.startsWith(seen[i - 1])));
  assert.ok(r.usage.inputTokens > 0);
  assert.equal(r.usage.thinkingTokens, 30);
  assert.equal(r.usage.outputTokens, Math.ceil(r.text.length / 4) + 30, 'reasoning tokens count as output');
  assert.ok(r.ttftMs <= r.totalMs);
  const c = fake.calls[0];
  assert.equal(c.url, 'https://api.groq.com/openai/v1/chat/completions');
  assert.equal(c.headers.authorization, 'Bearer gsk');
  assert.deepEqual(c.body.messages[0], { role: 'system', content: 'S' });
  assert.equal(c.body.stream, true);
  assert.equal(c.body.reasoning_effort, 'low');
  assert.equal(c.body.include_reasoning, false);
  assert.equal(c.body.response_format, undefined, 'prompt mode sends no schema');
});

test('Groq: usage reported in "usage" instead of "x_groq" also works; missing usage is estimated', async () => {
  const { groqSse } = await import('./fake-llm.js');
  const mk = (usageIn) => async () =>
    new Response(new ReadableStream({ start(c) { for (const e of groqSse('{"a":1}', { inputTokens: 50, usageIn })) c.enqueue(new TextEncoder().encode(e)); c.close(); } }), { headers: { 'content-type': 'text/event-stream' } });
  const a = await streamCompletion({ model: GROQ, apiKey: 'k', system: 'S', messages: [{ role: 'user', text: 'x' }], fetchImpl: mk('usage') });
  assert.equal(a.usage.inputTokens, 50);
  const b = await streamCompletion({ model: GROQ, apiKey: 'k', system: 'S', messages: [{ role: 'user', text: 'x' }], fetchImpl: mk('none') });
  assert.equal(b.usage.estimated, true);
  assert.equal(b.usage.outputTokens, 2);
});

test('Groq native mode: strict json_schema, no streaming (Groq does not stream in that mode)', async () => {
  const fake = fakeLlmFetch({ respond: () => '{"summary":"ok","picks":[]}' });
  const seen = [];
  const r = await streamCompletion({ model: GROQ, apiKey: 'k', system: 'S', messages: [{ role: 'user', text: 'hi' }], schema: RECS_SCHEMA, native: true, fetchImpl: fake.fetchImpl, onText: (t) => seen.push(t) });
  assert.equal(r.text, '{"summary":"ok","picks":[]}');
  assert.equal(seen.length, 1, 'whole reply at once');
  const b = fake.calls[0].body;
  assert.equal(b.stream, false);
  assert.equal(b.response_format.type, 'json_schema');
  assert.equal(b.response_format.json_schema.strict, true);
  const sch = b.response_format.json_schema.schema;
  assert.equal(sch.additionalProperties, false);
  assert.deepEqual(sch.properties.picks.items.required, ['id', 'title', 'reason', 'fit']);
  assert.ok(!/minLength|maxLength|maxItems|minItems/.test(JSON.stringify(sch)), 'unsupported keywords removed');
});

test('Groq rejecting a reply for not matching the schema counts as a failed reply and gets the one retry', async () => {
  let n = 0;
  const inner = fakeLlmFetch({ tasks, items });
  const fetchImpl = async (url, init) => {
    n++;
    if (n === 1) {
      return new Response(JSON.stringify({ error: { message: 'Generated JSON does not match the expected schema. Please adjust your prompt.', type: 'invalid_request_error', code: 'json_validate_failed', failed_generation: '{"summary":"x","picks":[{"id":"5101"}]}' } }), { status: 400 });
    }
    return inner.fetchImpl(url, init);
  };
  const r = await askRadar({ query: tA.query, items, model: GROQ, apiKey: 'k', native: true, today, fetchImpl });
  assert.equal(r.ok, true);
  assert.equal(r.retried, true);
  assert.equal(r.firstTryValidJson, false);
  assert.match(inner.calls[0].messages.at(-1).text, /provider rejected the reply because it did not match the JSON schema/);
  assert.match(inner.calls[0].messages.at(-1).text, /picks\[0\]\.id: expected integer, got string/);
});

test('Gemini: SSE endpoint, key in header, thinking level, thinking tokens billed as output', async () => {
  _resetGeminiSchemaField();
  const fake = fakeLlmFetch({ respond: () => '{"summary":"ok","picks":[]}' });
  const r = await streamCompletion({ model: FLASH, apiKey: 'g', system: 'S', messages: [{ role: 'user', text: 'hi' }], fetchImpl: fake.fetchImpl });
  const c = fake.calls[0];
  assert.match(c.url, /models\/gemini-3\.8-flash:streamGenerateContent\?alt=sse$/);
  assert.equal(c.headers['x-goog-api-key'], 'g');
  assert.ok(!c.url.includes('key='), 'key is not in the URL');
  assert.equal(c.body.systemInstruction.parts[0].text, 'S');
  assert.equal(c.body.generationConfig.thinkingConfig.thinkingLevel, 'LOW');
  assert.equal(r.text, '{"summary":"ok","picks":[]}');
  assert.equal(r.usage.thinkingTokens, 40);
  assert.equal(r.usage.outputTokens, Math.ceil(r.text.length / 4) + 40);
});

test('Gemini native mode: tries responseFormat, falls back to responseJsonSchema if rejected', async () => {
  _resetGeminiSchemaField();
  let n = 0;
  const inner = fakeLlmFetch({ respond: () => '{"summary":"ok","picks":[]}' });
  const fetchImpl = async (url, init) => {
    n++;
    const body = JSON.parse(init.body);
    if (body.generationConfig.responseFormat) {
      return new Response(JSON.stringify({ error: { message: 'Invalid JSON payload received. Unknown name "responseFormat" at \'generation_config\'' } }), { status: 400 });
    }
    return inner.fetchImpl(url, init);
  };
  const r = await streamCompletion({ model: FLASH, apiKey: 'g', system: 'S', messages: [{ role: 'user', text: 'x' }], schema: RECS_SCHEMA, native: true, fetchImpl });
  assert.equal(n, 2);
  assert.equal(r.text, '{"summary":"ok","picks":[]}');
  const gc = inner.calls[0].body.generationConfig;
  assert.equal(gc.responseMimeType, 'application/json');
  assert.equal(gc.responseJsonSchema.type, 'object');
  _resetGeminiSchemaField();
});

test('Gemini: an unsupported thinking level steps down to one the model accepts, and is remembered', async () => {
  _resetGeminiSchemaField();
  const inner = fakeLlmFetch({ respond: () => '{"ok":true}' });
  const sent = [];
  const fetchImpl = async (url, init) => {
    const level = JSON.parse(init.body).generationConfig.thinkingConfig?.thinkingLevel ?? 'none';
    sent.push(level);
    if (level === 'MINIMAL') {
      return new Response(JSON.stringify({ error: { code: 400, message: 'Thinking level MINIMAL is not supported for this model. Please retry with other thinking level.', status: 'INVALID_ARGUMENT' } }), { status: 400 });
    }
    return inner.fetchImpl(url, init);
  };
  const call = () => streamCompletion({ model: FLASH, apiKey: 'g', system: 'S', messages: [{ role: 'user', text: 'Test' }], thinkingLevel: 'minimal', fetchImpl });
  assert.equal((await call()).text, '{"ok":true}');
  assert.deepEqual(sent, ['MINIMAL', 'LOW']);
  await call();
  assert.deepEqual(sent, ['MINIMAL', 'LOW', 'LOW'], 'second call goes straight to LOW');

  // If even LOW were rejected, send no thinking setting at all (the model default)
  _resetGeminiSchemaField();
  const sent2 = [];
  const strict = async (url, init) => {
    const level = JSON.parse(init.body).generationConfig.thinkingConfig?.thinkingLevel ?? 'none';
    sent2.push(level);
    if (level !== 'none') return new Response(JSON.stringify({ error: { message: `Thinking level ${level} is not supported for this model.` } }), { status: 400 });
    return inner.fetchImpl(url, init);
  };
  await streamCompletion({ model: FLASH, apiKey: 'g', system: 'S', messages: [{ role: 'user', text: 'x' }], thinkingLevel: 'low', fetchImpl: strict });
  assert.deepEqual(sent2, ['LOW', 'none']);

  // Other 400s are still reported, not retried
  const other = async () => new Response(JSON.stringify({ error: { message: 'API key not valid. Please pass a valid API key.' } }), { status: 400 });
  await assert.rejects(streamCompletion({ model: FLASH, apiKey: 'g', system: 'S', messages: [{ role: 'user', text: 'x' }], fetchImpl: other }), (e) => e.code === 'BAD_KEY' && /API key not valid/.test(e.message));
  const otherBad = async () => new Response(JSON.stringify({ error: { message: 'Request contains an invalid argument.' } }), { status: 400 });
  await assert.rejects(streamCompletion({ model: FLASH, apiKey: 'g', system: 'S', messages: [{ role: 'user', text: 'x' }], fetchImpl: otherBad }), (e) => e.code === 'BAD_REQUEST');
  _resetGeminiSchemaField();
});

test('errors: bad key, rate limit retried with back-off, network failure', async () => {
  const bad = fakeLlmFetch({ respond: () => '{}' });
  await assert.rejects(streamCompletion({ model: GROQ, apiKey: 'bad', system: 'S', messages: [{ role: 'user', text: 'x' }], fetchImpl: bad.fetchImpl }), { code: 'BAD_KEY' });
  await assert.rejects(streamCompletion({ model: GROQ, apiKey: '', system: 'S', messages: [], fetchImpl: bad.fetchImpl }), (e) => e.code === 'BAD_KEY' && /Groq API key/.test(e.message));

  const limited = fakeLlmFetch({ respond: () => '{"summary":"ok","picks":[]}', status: { 'openai/gpt-oss-120b': [429, 503] } });
  const r = await streamCompletion({ model: GROQ, apiKey: 'k', system: 'S', messages: [{ role: 'user', text: 'x' }], fetchImpl: limited.fetchImpl });
  assert.equal(r.transportRetries, 2);
  assert.equal(r.text, '{"summary":"ok","picks":[]}');

  const down = async () => {
    throw new TypeError('Failed to fetch');
  };
  await assert.rejects(streamCompletion({ model: FLASH, apiKey: 'g', system: 'S', messages: [{ role: 'user', text: 'x' }], fetchImpl: down }), (e) => e instanceof LlmError && e.code === 'NETWORK');
});

// ---------- JSON ----------

test('extractJson: JSON only; one code fence allowed; text around it is an error', () => {
  assert.deepEqual(extractJson(' {"a":1} '), { ok: true, value: { a: 1 }, fenced: false });
  assert.deepEqual(extractJson('```json\n{"a":1}\n```'), { ok: true, value: { a: 1 }, fenced: true });
  assert.match(extractJson('Sure! {"a":1}').error, /text before the JSON/);
  assert.match(extractJson('{"a":1} hope that helps').error, /not valid JSON/);
  assert.match(extractJson('').error, /empty/);
  assert.match(extractJson('{"a":').error, /not valid JSON/);
});

test('partial JSON: every prefix of a streaming reply parses to something sensible', () => {
  const full = JSON.stringify({ summary: 'Two \\"quoted\\" picks — ఒక మంచి సినిమా', picks: [{ id: 5101, title: 'Godavari Kalalu', reason: 'Family drama.', fit: 'strong' }, { id: 5109, title: 'Ammamma Illu', reason: 'Warm.', fit: 'strong' }] });
  let last;
  let sawSummaryGrow = false;
  let prevLen = 0;
  for (let i = 1; i <= full.length; i++) {
    const v = parsePartialJson(full.slice(0, i));
    if (v?.summary) {
      if (v.summary.length > prevLen) sawSummaryGrow = true;
      prevLen = Math.max(prevLen, v.summary.length);
    }
    if (v !== undefined) last = v;
  }
  assert.deepEqual(last, JSON.parse(full));
  assert.ok(sawSummaryGrow);
  assert.deepEqual(parsePartialJson('{"summary":"Hi","pi'), { summary: 'Hi' });
  assert.deepEqual(parsePartialJson('```json\n{"picks":[{"id":5101,"title":"God'), { picks: [{ id: 5101, title: 'God' }] });
  assert.equal(parsePartialJson('Thinking...'), undefined);
});

// ---------- schema + catalog validation ----------

test('schema validator gives readable errors with paths', () => {
  const errs = validateSchema(
    { summary: '', picks: [{ id: '5101', title: 'X', reason: 'r', fit: 'great' }, { id: 1, title: 'Y', reason: 'r', fit: 'strong', extra: 1 }], note: 1 },
    RECS_SCHEMA,
  );
  assert.deepEqual(errs, [
    'summary: must not be empty',
    'picks[0].id: expected integer, got string',
    'picks[0].fit: must be one of "strong", "partial", got "great"',
    'picks[1]: unexpected field "extra"',
    'The reply: unexpected field "note"',
  ]);
  assert.deepEqual(validateSchema({ picks: [] }, RECS_SCHEMA), ['Missing required field "summary"']);
  assert.match(validateSchema({ summary: 's', picks: Array(6).fill({ id: 1, title: 't', reason: 'r', fit: 'strong' }) }, RECS_SCHEMA)[0], /6 items, the limit is 5/);
  assert.equal(nativeSchema(RECS_SCHEMA, 'gemini').properties.picks.maxItems, 5, 'Gemini keeps maxItems');
});

test('catalog check: unknown ids, wrong titles and duplicates are errors; original-script titles are fine', () => {
  const v = (picks) => validateReply(JSON.stringify({ summary: 's', picks }), index);
  const p = (id, title) => ({ id, title, reason: 'r', fit: 'strong' });
  assert.equal(v([p(5101, 'godavari  kalalu')]).ok, true);
  assert.equal(v([p(5101, 'గోదావరి కలలు')]).ok, true);
  assert.match(v([p(9999, 'Baahubali 2')]).errors[0], /9999 is not in the catalog/);
  assert.match(v([p(5101, 'Mumbai Monsoon')]).errors[0], /does not match the catalog title for id 5101, which is "Godavari Kalalu"/);
  assert.match(v([p(5101, 'Godavari Kalalu'), p(5101, 'Godavari Kalalu')]).errors[0], /listed twice/);
  const bad = validateReply('nope', index);
  assert.deepEqual([bad.jsonOk, bad.schemaOk, bad.catalogOk], [false, false, false]);
});

test('system prompt carries the schema in prompt mode, the catalog, and the date', () => {
  const s = systemPrompt(items, { today, native: false });
  assert.ok(s.includes('"additionalProperties":false'));
  assert.ok(s.includes('5101 | Godavari Kalalu | గోదావరి కలలు | Telugu | 2026-12-12 | 156 min | Drama, Family | aha | Must watch (81)'));
  assert.ok(s.includes('Today is 2026-12-18'));
  assert.ok(!systemPrompt(items, { today, native: true }).includes('JSON Schema:'));
});

// ---------- askRadar: validate + one retry with the error ----------

const tA = tasks.find((t) => t.id === 'te-aha');

test('a hallucinated movie fails validation, and the retry tells the model exactly why', async () => {
  const fake = fakeLlmFetch({ tasks, items, flaws: { 'openai/gpt-oss-120b': { 'te-aha': 'hallucinate-once' } } });
  const updates = [];
  const r = await askRadar({ query: tA.query, items, model: GROQ, apiKey: 'k', today, fetchImpl: fake.fetchImpl, onUpdate: (u) => updates.push(u.type) });
  assert.equal(r.ok, true);
  assert.equal(r.retried, true);
  assert.equal(r.attempts.length, 2);
  assert.equal(r.firstTryValidJson, true, 'it was valid JSON, just not grounded in the catalog');
  const retry = fake.calls[1].messages;
  assert.equal(retry.length, 3);
  assert.equal(retry[1].role, 'assistant');
  assert.match(retry[2].text, /failed validation:\n- picks\[0\]\.id: 9999 is not in the catalog/);
  assert.deepEqual(checkTask(tA, r.value, index), []);
  assert.ok(updates.filter((t) => t === 'text').length > 2, 'streamed');
  const expected = costUsd(GROQ, r.attempts[0].usage) + costUsd(GROQ, r.attempts[1].usage);
  assert.ok(Math.abs(r.costUsd - expected) < 1e-12);
});

test('text around the JSON fails, then the retry fixes it; a broken reply fails twice and stops', async () => {
  const fake = fakeLlmFetch({ tasks, items, flaws: { 'gemini-3.8-flash': { 'te-aha': 'prose-once', tamil: 'broken' } } });
  const r1 = await askRadar({ query: tA.query, items, model: FLASH, apiKey: 'g', today, fetchImpl: fake.fetchImpl });
  assert.deepEqual([r1.ok, r1.firstTryValidJson, r1.finalValidJson, r1.retried], [true, false, true, true]);
  assert.match(fake.calls[1].messages[2].text, /text before the JSON/);

  const tamil = tasks.find((t) => t.id === 'tamil');
  const r2 = await askRadar({ query: tamil.query, items, model: FLASH, apiKey: 'g', today, fetchImpl: fake.fetchImpl });
  assert.deepEqual([r2.ok, r2.firstTryValidJson, r2.finalValidJson, r2.attempts.length], [false, false, false, 2]);
  assert.match(r2.errors[0], /not valid JSON/);
});

// ---------- pricing ----------

test('cost at list price: Groq, Flash-Lite, and Gemini 3.8 Flash introductory price until 31 Dec 2026', () => {
  const u = { inputTokens: 5000, outputTokens: 400 };
  assert.ok(Math.abs(costUsd(GROQ, u) - (5000 * 0.33 + 400 * 0.71) / 1e6) < 1e-15);
  assert.ok(Math.abs(costUsd(LITE, u) - (5000 * 0.3 + 400 * 2.5) / 1e6) < 1e-15);
  assert.ok(Math.abs(costUsd(FLASH, u, new Date(2026, 11, 31, 23)) - (5000 * 0.75 + 400 * 3.75) / 1e6) < 1e-15);
  assert.ok(Math.abs(costUsd(FLASH, u, new Date(2027, 0, 1, 0, 30)) - (5000 * 1.5 + 400 * 7.5) / 1e6) < 1e-15);
  assert.equal(costUsd({ pricing: null }, u), null);
});

// ---------- benchmark ----------

test('the baseline task set is solvable: a perfect model passes every task', () => {
  for (const t of tasks) {
    const value = JSON.parse(replyJson(oraclePicks(t, items)));
    assert.deepEqual(checkTask(t, value, index), [], t.id);
    assert.equal(validateReply(JSON.stringify(value), index).ok, true, t.id);
  }
});

test('task checks catch wrong answers', () => {
  const t = tasks.find((x) => x.id === 'hi-netflix-must');
  const v = { summary: 's', picks: [{ id: 5201, title: 'Raat Ki Rani', reason: 'r', fit: 'strong' }, { id: 5212, title: 'Maa Ka Laadla', reason: 'r', fit: 'partial' }] };
  assert.deepEqual(checkTask(t, v, index), ['label not must: "Maa Ka Laadla"', 'missing "Mumbai Monsoon"']);
});

test('benchmark run on two models: success, valid-JSON rate, retries, latency and cost add up', async () => {
  const fake = fakeLlmFetch({
    tasks,
    items,
    flaws: {
      'openai/gpt-oss-120b': { 'te-aha': 'hallucinate-once', tamil: 'prose-once' },
      'gemini-3.8-flash': { 'te-aha': 'fence', 'en-under-2h': 'wrong', 'te-epic': 'broken', 'critics-85': 'schema-once' },
    },
  });
  const progress = [];
  const result = await runBench({
    tasks,
    items,
    today,
    models: [{ id: 'openai/gpt-oss-120b', apiKey: 'k' }, { id: 'gemini-3.8-flash', apiKey: 'g' }],
    pacing: 'none',
    fetchImpl: fake.fetchImpl,
    onProgress: (p) => p.row && progress.push(p.done),
  });
  assert.equal(result.rows.length, 32);
  assert.equal(progress.at(-1), 32);
  const [c, g] = result.summary;
  assert.deepEqual([c.successCount, c.tasks, c.retries], [16, 16, 2]);
  assert.equal(c.validFirst, 15 / 16);
  assert.equal(c.validFinal, 1);
  assert.deepEqual([g.successCount, g.retries], [14, 2]);
  assert.equal(g.validFirst, 14 / 16);
  assert.equal(g.validFinal, 15 / 16);
  assert.ok(c.medianMs >= 0 && c.p95Ms >= c.medianMs);
  assert.ok(c.costUsd > 0 && g.costUsd > c.costUsd, 'Gemini 3.8 Flash list price is higher than GPT-OSS on Groq');
  assert.ok(g.thinkingTokens > 0);

  const md = summaryMarkdown(result);
  assert.match(md, /\| GPT-OSS 120B \(Groq\) \| 16\/16 \(100%\) \| 94% \| 100% \| 2 \|/);
  assert.match(md, /this run cost \$0/);
  assert.match(md, /\| Gemini 3\.8 Flash \| 14\/16 \(88%\) \| 88% \| 94% \| 2 \|/);
  const detail = detailMarkdown(result);
  assert.match(detail, /\| en-under-2h \| pass \| FAIL \(not en: /);
  assert.match(detail, /\| te-aha \| pass \(retried\) \| pass \|/);
  assert.equal(rowsCsv(result).split('\n').length, 33);
});

test('benchmark stops early on a rejected key and keeps what it has', async () => {
  const fake = fakeLlmFetch({ tasks, items });
  await assert.rejects(
    runBench({ tasks, items, today, models: [{ id: 'openai/gpt-oss-120b', apiKey: 'bad' }], pacing: 'none', fetchImpl: fake.fetchImpl }),
    (e) => e.code === 'BAD_KEY' && e.partial.rows.length === 1,
  );
});

test('a used-up daily quota is reported clearly, not retried, and the rest of that model\'s tasks are skipped', async () => {
  let calls = 0;
  const geminiDaily = async () => {
    calls++;
    return new Response(
      JSON.stringify({
        error: {
          code: 429,
          message: 'You exceeded your current quota. Quota exceeded for metric: generate_content_free_tier_requests, limit: 20, model: gemini-3.8-flash. Please retry in 17.5s.',
          status: 'RESOURCE_EXHAUSTED',
          details: [
            { '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier' }] },
            { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '17s' },
          ],
        },
      }),
      { status: 429 },
    );
  };
  await assert.rejects(
    streamCompletion({ model: FLASH, apiKey: 'g', system: 'S', messages: [{ role: 'user', text: 'x' }], fetchImpl: geminiDaily }),
    (e) => e.code === 'QUOTA_DAY' && /used up/.test(e.message) && /1:30 pm IST/.test(e.message),
  );
  assert.equal(calls, 1, 'not retried');

  const groq = fakeLlmFetch({ tasks, items });
  const fetchImpl = (url, init) => (String(url).includes('generativelanguage') ? geminiDaily() : groq.fetchImpl(url, init));
  calls = 0;
  const result = await runBench({ tasks, items, today, models: [{ id: 'gemini-3.8-flash', apiKey: 'g' }, { id: 'openai/gpt-oss-120b', apiKey: 'k' }], pacing: 'none', fetchImpl });
  assert.equal(calls, 1, 'Gemini called once, then skipped');
  const [g, q] = result.summary;
  assert.deepEqual([g.errors, g.successCount], [16, 0]);
  assert.deepEqual([q.errors, q.successCount], [0, 16]);
  assert.match(result.rows.find((r) => r.model === 'gemini-3.8-flash' && r.task === 'tamil').error, /skipped/);
});

test('per-minute rate limits wait as long as the provider asks (Gemini RetryInfo, Groq retry-after)', async () => {
  const waits = [];
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms, ...rest) => {
    if (ms >= 1000 && ms < 90000) {
      waits.push(ms); // a rate-limit wait: record it, don't actually wait
      return realSetTimeout(fn, 0, ...rest);
    }
    return realSetTimeout(fn, ms, ...rest); // leave the request timeout alone
  };
  try {
    let n = 0;
    const ok = fakeLlmFetch({ respond: () => '{"a":1}' });
    const gemini = async (url, init) =>
      ++n === 1
        ? new Response(JSON.stringify({ error: { code: 429, message: 'Resource exhausted. Please try again later.', details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '12s' }] } }), { status: 429 })
        : ok.fetchImpl(url, init);
    await streamCompletion({ model: FLASH, apiKey: 'g', system: 'S', messages: [{ role: 'user', text: 'x' }], fetchImpl: gemini });
    let m = 0;
    const groq = async (url, init) =>
      ++m === 1
        ? new Response(JSON.stringify({ error: { message: 'Rate limit reached for model `openai/gpt-oss-120b` on tokens per minute (TPM): Limit 8000, Used 7000. Please try again in 7.5s.' } }), { status: 429, headers: { 'retry-after': '8' } })
        : ok.fetchImpl(url, init);
    await streamCompletion({ model: GROQ, apiKey: 'k', system: 'S', messages: [{ role: 'user', text: 'x' }], fetchImpl: groq });
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
  assert.ok(waits.includes(12000), `Gemini wait ${waits}`);
  assert.ok(waits.includes(8000), `Groq wait ${waits}`);
});

test('free-tier pacing: Groq is limited by tokens per minute, Gemini 3.8 Flash by requests per minute', async () => {
  const { freeTierIntervalMs } = await import('../extension/src/lib/ai/models.js');
  assert.equal(freeTierIntervalMs(FLASH, 2800), Math.ceil(12000 * 1.1));
  assert.equal(freeTierIntervalMs(GROQ, 2800), Math.ceil((2800 / 8000) * 60000 * 1.1));
  assert.equal(freeTierIntervalMs({ freeTier: null }), 0);
});

test('a long movie list is trimmed to the newest movies for Groq\'s 8,000 tokens-per-minute free tier', async () => {
  const { fitCatalog } = await import('../extension/src/lib/ai/recommend.js');
  const many = Array.from({ length: 300 }, (_, i) => ({ ...items[i % items.length], id: 100000 + i, releaseDate: `2026-${String(1 + (i % 12)).padStart(2, '0')}-${String(1 + (i % 28)).padStart(2, '0')}` }));
  const fitted = fitCatalog(many, 4800, { today, native: false });
  assert.ok(fitted.length < 300 && fitted.length >= 20);
  assert.ok(systemPrompt(fitted, { today, native: false }).length / 3.5 <= 4800);
  assert.equal(fitted[0].releaseDate, many.map((m) => m.releaseDate).sort().at(-1), 'newest kept first');
  assert.equal(fitCatalog(items, 4800, { today }).length, items.length, 'the 36-movie benchmark list is never trimmed');
  assert.equal(fitCatalog(many, 0, { today }).length, 300, 'Gemini: no trimming');
});

test('demo switch: a valid first reply is spoiled on purpose, the retry carries the error, the second reply is kept', async () => {
  const { breakReply } = await import('../extension/src/lib/ai/recommend.js');
  assert.equal(breakReply('not json'), null);
  assert.match(breakReply('{"summary":"x","picks":[]}').text, /"rating":5/);
  const fake = fakeLlmFetch({ tasks, items });
  const kinds = [];
  const r = await askRadar({ query: tA.query, items, model: GROQ, apiKey: 'k', today, fetchImpl: fake.fetchImpl, breakFirstReply: true, onUpdate: (u) => kinds.push(u.type) });
  assert.equal(r.ok, true);
  assert.equal(r.retried, true);
  assert.ok(r.demo && /999999/.test(r.demo.what));
  assert.ok(kinds.includes('demo'));
  assert.match(r.attempts[0].check.errors[0], /picks\[0\]\.id: 999999 is not in the catalog/);
  assert.match(fake.calls[1].messages.at(-1).text, /999999 is not in the catalog/, 'the error goes back to the model');
  assert.equal(fake.calls.length, 2);
  // Off by default: no spoiling, one call.
  const plain = fakeLlmFetch({ tasks, items });
  const r2 = await askRadar({ query: tA.query, items, model: GROQ, apiKey: 'k', today, fetchImpl: plain.fetchImpl });
  assert.equal(r2.retried, false);
  assert.equal(r2.demo, null);
});
