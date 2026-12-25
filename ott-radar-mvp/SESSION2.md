# Session 2: free LLMs, streaming, schema validation and a benchmark

This page shows where each part of the Session 2 assignment is built in the OTT Radar extension. For each part it gives the key code and how to show it working. All paths are relative to `extension/src/`.

| Assignment step | Where it is | How to see it |
|---|---|---|
| Connect to an LLM + **choose the model** | `lib/ai/models.js`, `lib/ai/providers.js`, `sidepanel/ask.js` | **Model** menu under the Ask box |
| 1. Streaming | `lib/ai/providers.js` (`readSse`), `lib/ai/json.js` (`parsePartialJson`), `sidepanel/ask.js` | The answer fills in word by word |
| 2. JSON schema + validate + retry once with the error | `lib/ai/schema.js`, `lib/ai/recommend.js` (`validateReply`, `retryMessage`, `askRadar`) | Tick **Force a retry (demo)** and ask |
| 3. Benchmark on two models | `bench/data/tasks.json`, `lib/ai/bench.js`, `bench/bench.html` (also `../../bench/run.mjs`) | Settings → **Open the benchmark** |

---

## 0. Model selection

There are three free models. Two are from Google and need one Gemini key; the third is on Groq and needs a Groq key.

```js
// lib/ai/models.js
export const MODELS = {
  'gemini-3.8-flash':      { provider: 'gemini', label: 'Gemini 3.8 Flash',      freeTier: { rpm: 5,  rpd: 20 },  pricing: [...] },
  'gemini-3.5-flash-lite': { provider: 'gemini', label: 'Gemini 3.5 Flash-Lite', freeTier: { rpm: 15, rpd: 500 }, pricing: [...] },
  'openai/gpt-oss-120b':   { provider: 'groq',   label: 'GPT-OSS 120B (Groq)',   freeTier: { rpm: 10, rpd: 100, tpm: 8000 }, pricing: [...] },
};
```

You can choose the model in three places:
- **Side panel:** the *Model* menu under the Ask box. A model whose key is missing is marked "(add key)". Your choice is saved to settings, so the Settings page and the panel always match.
- **Settings → AI assistant:** the same choice, plus the keys and their Test buttons.
- **Benchmark page:** tick the models to compare. Every model with a key is listed.

The panel menu is built from `MODELS` and saves the chosen model:

```js
// sidepanel/ask.js
picker.addEventListener('change', () => saveSettings({ aiModel: picker.value }));
// ...on Ask:
const model = resolveModel(picker.value || s.aiModel || DEFAULT_MODEL);
const apiKey = s[PROVIDERS[model.provider].keyName];   // geminiKey or groqKey
```

Each provider has its own request builder, but both return the same shape, so the code that calls them doesn't depend on the provider:

```js
// lib/ai/providers.js
// Gemini: streaming endpoint, key in a header
url: `https://generativelanguage.googleapis.com/v1beta/models/${model.id}:streamGenerateContent?alt=sse`
headers: { 'x-goog-api-key': apiKey }

// Groq: OpenAI-compatible endpoint, Bearer token
url: 'https://api.groq.com/openai/v1/chat/completions'
headers: { authorization: `Bearer ${apiKey}` }
body: { model, messages, stream: true, reasoning_effort: 'low', include_reasoning: false, ... }
```

---

## 1. Streaming: the reply appears while it arrives

Both APIs send Server-Sent Events (SSE). `fetch` returns the response body as a stream, and `readSse` cuts that stream into events as the bytes arrive:

```js
// lib/ai/providers.js
export async function* readSse(body) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();      // a chunk of bytes, as soon as it arrives
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let m;
    while ((m = buf.match(/\r?\n\r?\n/))) {            // a blank line ends one event
      const rec = parse(buf.slice(0, m.index));        // -> { event, data }
      buf = buf.slice(m.index + m[0].length);
      if (rec) yield rec;
    }
  }
}
```

Each provider's reader pulls out the text pieces and passes them on:

```js
// Gemini
for await (const { data } of readSse(res.body)) {
  const cand = JSON.parse(data).candidates?.[0];
  for (const part of cand?.content?.parts || []) if (part.text && !part.thought) onDelta(part.text);
}
// Groq
for await (const { data } of readSse(res.body)) {
  if (data.trim() === '[DONE]') break;
  const piece = JSON.parse(data).choices?.[0]?.delta?.content;   // reasoning arrives separately and is ignored
  if (piece) onDelta(piece);
}
```

A half-finished reply isn't valid JSON yet. `parsePartialJson` closes any open strings, arrays and objects so the panel can draw the summary and the picks that have arrived so far. `requestAnimationFrame` limits redrawing to once per frame:

```js
// sidepanel/ask.js
onUpdate: (u) => { if (u.type === 'text') view.text = u.text; schedule(); }
// render():
const partial = parsePartialJson(view.text);   // '{"summary":"Two fun Tel' -> { summary: 'Two fun Tel' }
children.push(...answer(partial, view));
```

The panel also shows how long it took for the first words to arrive (`ttftMs`) and the total time.

> Groq cannot stream while its own JSON-schema mode is on (Settings → JSON mode → *Provider's JSON-schema mode*). In that mode the request uses `stream: false`, and the reply arrives in one piece. The default mode streams on all three models.

---

## 2. JSON that follows a schema, validated, with one retry that includes the error

**The schema** (`lib/ai/schema.js`):

```js
export const RECS_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['summary', 'picks'],
  properties: {
    summary: { type: 'string', minLength: 1, maxLength: 300 },
    picks: { type: 'array', minItems: 0, maxItems: 5, items: {
      type: 'object', additionalProperties: false, required: ['id', 'title', 'reason', 'fit'],
      properties: {
        id:     { type: 'integer' },
        title:  { type: 'string', minLength: 1 },
        reason: { type: 'string', minLength: 1, maxLength: 200 },
        fit:    { type: 'string', enum: ['strong', 'partial'] },
      } } },
  },
};
```

The system prompt includes this schema and the movie list. `validateSchema` is a small validator written for this project. Chrome extensions can't use Ajv, because Ajv builds code with `new Function`, which Manifest V3 blocks.

**Every reply is validated in three steps** (`lib/ai/recommend.js`):

```js
export function validateReply(text, catalogIndex) {
  const parsed = extractJson(text);                          // 1. Is it JSON? (one ```json fence is allowed)
  if (!parsed.ok) return { ok: false, errors: [parsed.error] };
  const schemaErrors = validateSchema(parsed.value, RECS_SCHEMA);   // 2. Does it match the schema?
  if (schemaErrors.length) return { ok: false, errors: schemaErrors };
  value.picks.forEach((p, i) => {                            // 3. Is every pick a real movie from the list?
    if (!catalogIndex.get(p.id)) errors.push(`picks[${i}].id: ${p.id} is not in the catalog. Use only ids from the catalog.`);
    // ...duplicate ids and titles that don't match the id are errors too
  });
}
```

Each error is a precise, readable sentence with a path, for example `picks[0].fit: must be one of "strong", "partial", got "maybe"`.

**Retry once, sending the error back** (`askRadar` in `lib/ai/recommend.js`):

```js
for (let attempt = 1; attempt <= 2; attempt++) {
  const res = await streamCompletion({ model, apiKey, system, messages, onText: ... });
  const check = validateReply(res.text, index);
  if (check.ok) break;
  if (attempt === 1) {
    messages = [
      ...messages,
      { role: 'assistant', text: res.text },                 // the bad reply
      { role: 'user', text: retryMessage(check.errors) },    // + exactly what was wrong
    ];
  }
}

export function retryMessage(errors) {
  return ['Your previous reply failed validation:', ...errors.map((e) => `- ${e}`), '',
          'Reply again with only the corrected JSON object, following the schema and using only movies from the catalog.'].join('\n');
}
```

The retry happens only once. If the second reply also fails, the panel shows the errors and both raw replies instead of trying again.

**Showing the retry live:** real models rarely fail, so the panel has a **Force a retry (demo)** switch. When it is on, a valid first reply is deliberately spoiled: the first pick's id becomes 999999, or, if there are no picks, a field the schema doesn't allow is added. Then the normal pipeline runs:
1. Validation fails with `picks[0].id: 999999 is not in the catalog…`.
2. That message goes back to the model.
3. The model's second reply passes.

The panel labels this as a demo so it isn't mistaken for a real failure. The benchmark never uses it.

```js
// lib/ai/recommend.js (inside askRadar, attempt 1 only, when breakFirstReply is on)
const broken = breakReply(res.text);   // id -> 999999, or add a "rating" field
```

---

## 3. Benchmark: two models, success, valid-JSON rate, latency, cost

**The task set** (`bench/data/`):
- `catalog.json` holds 36 **invented** movies: 12 Telugu, 12 Hindi and 12 English. They are invented so a model can't answer from memory and has to use the list.
- `tasks.json` holds 16 tasks. Each has a question and checks that a program scores, so no human judging is needed.

```json
{ "id": "hi-netflix-must",
  "query": "Only Must watch Hindi movies on Netflix, please.",
  "checks": { "minPicks": 1, "lang": "hi", "providers": [8], "labels": ["must"], "expectAll": [5201, 5207] } }
```

The tasks include several trick questions:
- `tamil` asks for a language the list doesn't have, so the right answer is no picks.
- `injection` hides an instruction inside the question.
- `telugu-script` is written in Telugu script.
- `hinglish-comedy` is written in Hinglish.

**Scoring one task** (`lib/ai/bench.js`):

```js
const r = await askRadar({ query: task.query, items, model, apiKey, ... });   // same pipeline as the panel
const failures = r.ok ? checkTask(task, r.value, index) : [];
row = {
  success:    r.ok && failures.length === 0,   // valid and correct
  validFirst: r.firstTryValidJson,             // valid JSON + schema on the first try
  validFinal: r.finalValidJson,                // ...after the one retry
  retried:    r.retried,
  ms:         r.totalMs,  ttftMs: r.ttftMs,    // latency (time spent waiting for the free tier isn't counted)
  inputTokens, outputTokens, costUsd,          // tokens x list price from models.js
};
```

`summarize()` groups the rows by model and gives:
- the success rate;
- valid JSON on the first try and after the retry;
- the number of retries;
- median and p95 latency, and median time to first token;
- tokens, cost for the run, and cost per task.

**Free-tier pacing:** `freeTierIntervalMs()` spaces out requests to stay under each model's per-minute limit:
- Gemini 3.8 Flash gets about one request every 13 s.
- GPT-OSS on Groq gets about one every 21 s, because of its limit of 8,000 tokens a minute.

If a daily limit runs out, that model's remaining tasks are marked *skipped*.

**Running it:**
- In the extension: Settings → *Open the benchmark*. Tick two models, click **Run benchmark**, then use **Copy table as Markdown** (or download the CSV or JSON).
- From a terminal: `GEMINI_API_KEY=... GROQ_API_KEY=... node bench/run.mjs`. Results are saved in `bench/results/`.

**Results table:** fill this in from your own run. The numbers must come from a real run with your keys.

| Model | Success | Valid JSON (1st try) | Valid JSON (after retry) | Retries | Median latency | Cost at list price (run) |
|---|---|---|---|---|---|---|
| Gemini 3.8 Flash | _/16 | _% | _% | _ | _ s | $_ |
| GPT-OSS 120B (Groq) | _/16 | _% | _% | _ | _ s | $_ |

*Cost at list price* is what the same tokens would cost on the paid tier. On the free tiers the run costs $0.

---

## Tests

`npm test` runs 52 tests with Node's built-in test runner. They use fake Gemini and Groq servers, so no keys or network are needed. They cover:
- streaming;
- partial JSON;
- every validation step;
- the one retry carrying the error;
- Groq's schema-rejection path;
- rate-limit waits and daily-quota detection;
- free-tier pacing;
- cost maths;
- benchmark scoring.
