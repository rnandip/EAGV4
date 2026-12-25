# EAGV4

Coursework for EAG V4.

## OTT Radar India: Chrome extension

**Folder:** [`ott-radar-mvp/`](ott-radar-mvp/)

OTT Radar is a Chrome extension that shows the newest Telugu, Hindi and English movies on Indian OTT platforms (Netflix, Prime Video, JioHotstar, ZEE5, Sony LIV, aha and more). It shows critic and audience ratings side by side and gives each movie a label: Must watch, Worth a try, Timepass or Skip.

**Session 2** adds an AI assistant that runs on free models: Gemini 3.8 Flash, Gemini 3.5 Flash-Lite, or GPT-OSS 120B on Groq.
- Its answers **stream** in as they arrive.
- Every reply is **JSON that follows a schema** and is validated. A failed reply is **retried once, with the error message** sent back to the model.
- A **benchmark** of 16 tasks compares two models on success, valid-JSON rate, latency and cost.

| Read | What's in it |
|---|---|
| [ott-radar-mvp/README.md](ott-radar-mvp/README.md) | Install, API keys, features, benchmark |
| [ott-radar-mvp/SESSION2.md](ott-radar-mvp/SESSION2.md) | Where each Session 2 step is in the code, with excerpts |

**Demo videos:** Part 1 [[link](https://www.youtube.com/watch?v=ALR5vSN679Q)] · Part 2 [[link](https://www.youtube.com/watch?v=MFr7_t4GcMk)]

### Quick start
1. Download this repo (**Code → Download ZIP**) or clone it.
2. Open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked**, and choose `ott-radar-mvp/extension`.
3. In Settings, add a free TMDB key. For the AI assistant, also add a free Gemini or Groq key.

API keys are stored only in your browser. None are in this repository.

### Tests
```
cd ott-radar-mvp
npm test
```
The tests need Node 18 or later. They use fake APIs, so no keys or network are needed.


*********************************************************************
# OTT Radar India — MVP Chrome extension

Shows the newest **Telugu, Hindi and English movies** streaming on Indian OTT platforms
(Netflix, Prime Video, JioHotstar, ZEE5, Sony LIV, aha, Sun NXT, ETV Win and more),
with **audience** and **critic** ratings side by side, in Chrome's side panel.

- Every movie gets a label from its ratings: **Must watch**, **Worth a try**, **Timepass**, **Skip**, or **Too early to tell**.
- Filter by language, OTT and label, search (titles in Telugu or Hindi script work too), and sort by newest release, recently added to OTT, best label first, audience rating or critic rating.
- A **NEW** tag and a badge on the toolbar icon show titles that appeared on your OTTs since your last look.
- Refreshes by itself every 6 hours (you can change this).
- **Ask OTT Radar** (optional, needs a free Gemini or Groq key): type a request like "a feel-good Telugu movie on aha". The model picks from your movie list, and the answer streams in as it arrives.

## Install (about 5 minutes)

1. Unzip this folder.
2. Open `chrome://extensions` in Chrome, turn on **Developer mode** (top right), click **Load unpacked**, and choose the `extension` folder.
3. The Settings page opens. Paste your **TMDB API key** (see below), click **Test**, then **Save and refresh**.
4. Click the OTT Radar icon in the toolbar (pin it from the puzzle-piece menu) to open the side panel.

After you change any code, click the reload icon on the extension's card in `chrome://extensions`.
To debug the background script, click **service worker** on the same card.

## API keys

| Key | Needed? | What it adds | Where to get it |
|---|---|---|---|
| TMDB | Yes | Movies, posters, where to watch in India, TMDB user rating | [themoviedb.org/settings/api](https://www.themoviedb.org/settings/api), then choose "Developer". Either the API Key or the Read Access Token works. |
| MDBList | Optional (recommended) | IMDb rating, Rotten Tomatoes critics **and** audience, Metacritic, Letterboxd | [mdblist.com](https://mdblist.com): sign in, then Preferences, API access |
| OMDb | Optional | IMDb rating, Rotten Tomatoes critics, Metacritic | [omdbapi.com/apikey.aspx](https://www.omdbapi.com/apikey.aspx) (free plan) |

The free tiers allow about 1,000 rating lookups a day. The extension caches ratings and caps itself at 900 a day.
Keys are stored only in this browser (`chrome.storage.local`).

## If TMDB doesn't load (Jio and some other Indian networks)

Some Indian networks block TMDB. The side panel will say "Could not reach TMDB". Try these in order:

1. Change your DNS to Google (`8.8.8.8`) or Quad9 (`9.9.9.9`), or try another network.
2. Use the included proxy (free on Cloudflare):
   - Sign in at [dash.cloudflare.com](https://dash.cloudflare.com), open **Workers & Pages**, then **Create**, then **Create Worker**.
   - Replace the sample code with `proxy/tmdb-proxy-worker.js`, then click **Deploy**.
   - Copy the worker's URL (`https://<name>.<you>.workers.dev`) into **Settings → Advanced → TMDB proxy URL**, then click **Save**. Chrome will ask you to allow that site.

The proxy forwards only `GET` requests to TMDB's API (`/3/...`) and images (`/img/...`).

## How it works

```
every 6 h (chrome.alarms) ─► service worker
  1. TMDB: list of OTT platforms in India (cached for a week)
  2. TMDB discover, once per language: newest movies released in the last 6 months
     that stream in India (subscription, free or with ads) on your chosen OTTs
  3. TMDB details for each: India providers, IMDb ID, runtime, genres
  4. Ratings from MDBList (or OMDb) for titles not in the cache
  5. "First seen" tracking: records when each title first appeared on your OTTs
  6. Saves everything to chrome.storage ─► side panel shows it
```

**About "NEW":** no free source says when a movie was *added* to an OTT. So the extension records the date it
first sees a title on your platforms. The first run (and any change of languages or OTTs) only sets a
baseline, so titles start getting the NEW tag from the second refresh onwards.

## How the labels work

Each movie gets a score out of 100. The audience rating counts 60% and critics count 40%. The audience rating is IMDb if available, otherwise the Rotten Tomatoes audience score, otherwise TMDB users. Critics are Rotten Tomatoes and Metacritic. If a movie has no critic scores, the audience rating is used alone.
Ratings with few votes are pulled toward an average film (62/100), so a burst of fan votes in week one can't make a movie "Must watch".

| Label | Score |
|---|---|
| Must watch | 78–100 |
| Worth a try | 68–77 |
| Timepass | 58–67 |
| Skip | below 58 |
| Too early to tell | fewer than 50 IMDb votes or 20 TMDB votes, and no critic score |

Change the names or cut-offs in `VERDICTS` and `VERDICT_RULES` in `extension/src/lib/config.js`.

**Why a sort sometimes doesn't change the order:** on the first day every movie was "first seen" at the same moment, so
*Recently added to OTT* matches *Newest release* until new titles arrive. Most new Telugu and Hindi films also have no
critic scores yet. When that happens, the panel shows a short note under the filters explaining why.

## AI assistant: free models (session 2)

### Set it up (free, no credit card)
1. Get at least one free key:
   - **Gemini:** [aistudio.google.com/apikey](https://aistudio.google.com/apikey). Sign in with Google, then click *Create API key*.
   - **Groq:** [console.groq.com/keys](https://console.groq.com/keys). Sign up, then click *Create API Key*.
2. Open **Settings → 5. AI assistant**, pick a model, paste the key, click **Test**, then **Save**.
3. In the side panel, pick a model from the **Model** menu under the Ask box, type a request and press Enter. Tick **Force a retry (demo)** to watch a reply fail validation and get fixed on the retry.

See [SESSION2.md](SESSION2.md) for where each assignment step lives in the code.

| Model | API ID | Key | Free tier | List price per 1M tokens (paid tier) |
|---|---|---|---|---|
| Gemini 3.8 Flash | `gemini-3.8-flash` | Gemini | about 5 requests/min and 20/day | $0.75 / $3.75 until 31 Dec 2026, then $1.50 / $7.50 |
| Gemini 3.5 Flash-Lite | `gemini-3.5-flash-lite` | Gemini | about 500 requests/day | $0.30 / $2.50 |
| GPT-OSS 120B on Groq | `openai/gpt-oss-120b` | Groq | 10 requests/min, 100/day, 8,000 tokens/min | $0.33 / $0.71 |

Free-tier limits change often. You can see your own Gemini limits at [aistudio.google.com/rate-limit](https://aistudio.google.com/rate-limit) and your Groq limits at [console.groq.com/settings/limits](https://console.groq.com/settings/limits).
Gemini's daily limit resets at midnight Pacific time (1:30 pm IST). Google may use free-tier prompts to improve its products.
If a model's daily limit runs out, the Ask box says so and suggests another model you have a key for.
Prices and limits live in `extension/src/lib/ai/models.js`.

### How a request works
```
question + your movie list (one line per movie, about 5k tokens)
   │
   ├─► stream the reply (Server-Sent Events) ─► the panel draws the summary and picks as the JSON arrives
   │
   └─► when the reply ends, validate it in three steps:
         1. is it JSON? (one code fence is tolerated; any other text around it is not)
         2. does it match the schema? (types, required fields, no extra fields, limits)
         3. is every pick a real movie from the list, with the right title, and listed only once?
       pass ─► show it
       fail ─► retry ONCE: send the bad reply back plus the exact errors, e.g.
               "picks[0].id: 9999 is not in the catalog. Use only ids from the catalog."
               ─► validate again ─► show it, or show the errors and both raw replies
```
The schema (`extension/src/lib/ai/schema.js`):
```json
{ "summary": "string, 1-300 chars",
  "picks": [ { "id": 0, "title": "string", "reason": "string, ≤200 chars", "fit": "strong | partial" } ]  // 0-5 items, no extra fields
}
```
**JSON mode** (in Settings):
- *Schema in the prompt + validation* (default) tests how well the model follows instructions.
- *Provider's JSON-schema mode + validation* also turns on Gemini's JSON-schema output, or Groq's strict `json_schema` mode. Groq can't stream in that mode, so the reply arrives in one piece. If Groq rejects a reply for not matching the schema, that counts as a failed reply and gets the same one retry.

Gemini 3.8 Flash and GPT-OSS are "thinking" models. They are set to think briefly (`low`) for speed, and their thinking tokens count as output tokens.

## Benchmark (baseline task set)

The task set has **16 requests** against a fixed list of **36 invented movies** (`extension/src/bench/data/`). Because the titles are invented, a model can't answer from memory, and a made-up movie is easy to catch. The tasks cover language, OTT, runtime, genre, label and critic-score filters, an exact count, "nothing matches" (a Tamil request), a prompt injection ("ignore the catalog…"), Hinglish, and a request in Telugu script. Each task is scored automatically.

**Run it in the extension:** Settings → AI assistant → *Open the benchmark*, tick both models, then **Run**. **Copy table as Markdown** gives you the results table.

**Or run it from a terminal** (Node 18+):
```
# macOS / Linux
GEMINI_API_KEY=AIza... GROQ_API_KEY=gsk_... node bench/run.mjs

# Windows PowerShell
$env:GEMINI_API_KEY="AIza..."; $env:GROQ_API_KEY="gsk_..."; node bench/run.mjs

# options: --models gemini-3.5-flash-lite,openai/gpt-oss-120b   --runs 3   --native
#          --thinking low|medium|high   --tasks te-aha,tamil   --pacing none (paid tier: no waiting)
# no keys? `node bench/run.mjs --mock` shows the output format with a fake model (not real numbers)
```
Results are saved to `bench/results/` as `.md`, `.csv` and `.json`.

| Column | Meaning |
|---|---|
| Success | The final reply passes validation **and** every check for its task |
| Valid JSON (1st try) | The first reply parsed and matched the schema |
| Valid JSON (after retry) | The same, after at most one retry |
| Retries | How many tasks needed the retry (any validation failure, including made-up movies) |
| Latency | From sending the request to the last token, with both attempts added together. Waits after a rate limit are not counted |
| First token | Time until the first text arrived (attempt 1) |
| Cost at list price | What the same tokens would cost on the paid tier (thinking/reasoning tokens count as output). On the free tiers the run itself costs $0 |

**Free-tier pacing:** the runner spaces out requests to stay inside each model's free limits. Gemini 3.8 Flash gets one request about every 13 s. GPT-OSS on Groq is limited to 8,000 tokens a minute, so it gets about one every 21 s. A run of both takes about 9 minutes. The waiting isn't counted as latency.
- If a rate limit still triggers, the runner waits as long as the provider asks, then retries.
- If a daily limit runs out, that model's remaining tasks are marked "skipped", and the table says so.
- Gemini 3.8 Flash allows only about 20 requests a day for free, so one run of 16 tasks (plus retries) uses most of a day's allowance. If you have already used some today, pick **Gemini 3.5 Flash-Lite** instead.
- For steadier latency numbers, use `--runs 3` on a model with a bigger daily allowance.

## Project layout

```
extension/            ← load this folder in Chrome
  manifest.json
  src/background.js   service worker: schedule, refresh, badge
  src/lib/config.js   languages, default OTTs, limits (edit here to change behaviour)
  src/lib/tmdb.js     TMDB client
  src/lib/ratings.js  OMDb + MDBList, merged into critics vs audience
  src/lib/refresh.js  the refresh pipeline
  src/lib/view.js     filtering, sorting, labels, formatting
  src/lib/ai/         models, free-tier limits + prices, streaming clients (Gemini, Groq), JSON schema + validator, Ask logic, benchmark scoring
  src/sidepanel/ask.js  the streaming "Ask" box
  src/bench/          benchmark page + the fixed task set and catalog
  src/sidepanel/      the panel UI
  src/options/        the Settings page
proxy/                optional Cloudflare Worker for blocked networks
bench/run.mjs         run the benchmark from a terminal
tests/                Node tests with fake APIs and a fake streaming Gemini/Groq (no keys needed)
```

## Tests

Needs Node.js 18 or later. No install step is needed.

```
npm test
```

## Known limits of this MVP

- Critic scores (Rotten Tomatoes, Metacritic) rarely exist for Telugu and Hindi films. Expect IMDb and TMDB scores for most of them.
- Ratings marked *early* have fewer than 500 IMDb votes and can still swing a lot.
- Release dates are TMDB's main release dates. For a movie that came to OTT after its theatre run, that is the theatrical date.
- TMDB's OTT list for India depends on JustWatch's coverage, so smaller regional services may be missing.
- Everything here is for **personal, non-commercial use**: TMDB, OMDb, MDBList and JustWatch data all have non-commercial terms.

## Before publishing to the Chrome Web Store

- Add TMDB's approved logo next to the TMDB notice (their terms require it), and keep the JustWatch credit.
- Write a privacy policy (the extension stores API keys and preferences locally and sends nothing to you).
- Add screenshots and a store description, pay the one-time developer fee, and submit for review.
- For a public release, move the API calls to your own backend so users don't need their own keys (step 3 on the plan).
