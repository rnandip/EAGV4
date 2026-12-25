import { MODELS, PROVIDERS, formatUsd, costUsd, freeTierIntervalMs } from '../lib/ai/models.js';
import { systemPrompt } from '../lib/ai/recommend.js';
import { runBench, summaryMarkdown, detailMarkdown, rowsCsv } from '../lib/ai/bench.js';

const $ = (id) => document.getElementById(id);
const el = (tag, attrs = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') e.className = v;
    else if (v !== undefined && v !== null && v !== false) e.setAttribute(k, v === true ? '' : String(v));
  }
  for (const k of kids.flat()) if (k !== null && k !== undefined) e.append(k instanceof Node ? k : String(k));
  return e;
};

let data = null;
let settings = {};
let result = null;
let ctl = null;

async function init() {
  const [catalog, taskSet, stored] = await Promise.all([
    fetch('data/catalog.json').then((r) => r.json()),
    fetch('data/tasks.json').then((r) => r.json()),
    chrome.storage.local.get('settings'),
  ]);
  data = { items: catalog.items, today: catalog.today, tasks: taskSet.tasks };
  settings = stored.settings || {};
  $('intro').textContent = `Runs ${data.tasks.length} tasks against a fixed catalog of ${data.items.length} invented movies (so models must use the catalog, not memory), and records success, valid-JSON rate, latency and cost.`;
  $('taskList').replaceChildren(...data.tasks.map((t) => el('li', {}, `${t.query} `, el('code', {}, t.id))));
  $('mode').value = settings.aiNative ? 'native' : 'prompt';
  $('thinking').value = settings.geminiThinking === 'medium' ? 'medium' : 'low';

  $('models').replaceChildren(
    ...Object.values(MODELS).map((m) => {
      const key = settings[PROVIDERS[m.provider].keyName];
      return el(
        'label',
        {},
        // Tick one Gemini model by default; Flash-Lite is there if 3.8 Flash's small daily quota runs out.
        el('input', { type: 'checkbox', value: m.id, checked: Boolean(key) && m.id !== 'gemini-3.5-flash-lite', disabled: !key }),
        el('span', {}, `${m.label} `, el('code', {}, m.id)),
        el('span', { class: `key ${key ? 'ok' : 'bad'}` }, key ? 'key added' : `no ${PROVIDERS[m.provider].label} key: add it in Settings`),
        el('span', { class: 'muted small' }, `free: ${m.freeTier.note}`),
      );
    }),
  );
  updateEstimate();
  $('models').addEventListener('change', updateEstimate);
  $('runs').addEventListener('change', updateEstimate);
  $('pacing').addEventListener('change', updateEstimate);
}

function chosen() {
  return [...document.querySelectorAll('#models input:checked')].map((i) => ({ id: i.value, apiKey: settings[PROVIDERS[MODELS[i.value].provider].keyName] }));
}

// Rough plan: the system prompt is ~4 characters per token; replies ~300 tokens plus ~600 thinking/reasoning tokens.
function updateEstimate() {
  const runs = Number($('runs').value);
  const models = chosen();
  const perModel = data.tasks.length * runs;
  const n = models.length * perModel;
  const inTok = Math.ceil(systemPrompt(data.items, { today: data.today, native: false }).length / 4);
  let seconds = 0;
  const warnings = [];
  const est = models.reduce((sum, m) => {
    const model = MODELS[m.id];
    const gap = $('pacing').value === 'free' ? freeTierIntervalMs(model, inTok + 800) : 0;
    seconds += perModel * Math.max(3000, gap) / 1000;
    if ($('pacing').value === 'free' && model.freeTier?.rpd && perModel > model.freeTier.rpd * 0.8) {
      warnings.push(`${model.label}'s free tier allows ${model.freeTier.note}; this run needs ${perModel}+ requests, so it may run out (it resets daily).`);
    }
    return sum + (costUsd(model, { inputTokens: inTok, outputTokens: 900 }) || 0) * perModel;
  }, 0);
  $('estimate').textContent = n
    ? `${n} requests, plus any retries. About ${Math.max(1, Math.round(seconds / 60))} min. Free on the free tiers (about ${formatUsd(est)} at paid list prices).${warnings.length ? ` ${warnings.join(' ')}` : ''}`
    : 'Pick at least one model with a key.';
  $('runBtn').disabled = !n && !ctl;
}

$('runBtn').addEventListener('click', async () => {
  if (ctl) {
    ctl.abort();
    return;
  }
  const models = chosen();
  if (!models.length) return;
  ctl = new AbortController();
  $('runBtn').textContent = 'Stop';
  $('liveCard').hidden = false;
  $('resultsCard').hidden = true;
  try {
    result = await runBench({
      tasks: data.tasks,
      items: data.items,
      today: data.today,
      models,
      native: $('mode').value === 'native',
      runs: Number($('runs').value),
      thinkingLevel: $('thinking').value,
      pacing: $('pacing').value,
      signal: ctl.signal,
      onProgress: (p) => {
        $('progress').max = p.total;
        $('progress').value = p.done;
        $('progressText').textContent = `${p.done}/${p.total} · ${p.model} · ${p.task}${p.run > 1 ? ` (run ${p.run})` : ''}${p.attempt === 2 ? ' · retrying once' : ''}`;
        if (p.text !== undefined) $('liveText').textContent = p.text || '…';
      },
    });
    show(result);
  } catch (err) {
    $('progressText').textContent = `Stopped: ${err.message}`;
    if (err.partial?.rows?.length) {
      const { summarize } = await import('../lib/ai/bench.js');
      result = { ...err.partial, finishedAt: new Date(), native: $('mode').value === 'native', runs: Number($('runs').value), summary: summarize(err.partial.rows, models) };
      show(result, true);
    }
  } finally {
    ctl = null;
    $('runBtn').textContent = 'Run benchmark';
    updateEstimate();
  }
});

function show(r, partial = false) {
  $('resultsCard').hidden = false;
  $('runInfo').textContent = `${partial ? 'Partial run (stopped early). ' : ''}${r.native ? "Provider's JSON-schema mode" : 'Schema in the prompt'} · ${r.runs} run(s) per task · ${new Date(r.startedAt).toLocaleString('en-IN')}`;
  const pct = (x) => `${Math.round(x * 100)}%`;
  const secs = (ms) => (ms === null ? '—' : `${(ms / 1000).toFixed(2)} s`);
  const head = ['Model', 'Success', 'Valid JSON (1st try)', 'Valid JSON (after retry)', 'Retries', 'Median latency', 'p95 latency', 'Median first token', 'Tokens in / out', 'Cost at list price (run)', 'Cost per task'];
  $('summary').replaceChildren(
    el('thead', {}, el('tr', {}, head.map((x, i) => el('th', { class: i ? 'num' : '' }, x)))),
    el(
      'tbody',
      {},
      r.summary.map((s) =>
        el(
          'tr',
          {},
          el('td', {}, s.label),
          el('td', { class: 'num' }, `${s.successCount}/${s.tasks} (${pct(s.success)})`),
          el('td', { class: 'num' }, pct(s.validFirst)),
          el('td', { class: 'num' }, pct(s.validFinal)),
          el('td', { class: 'num' }, String(s.retries)),
          el('td', { class: 'num' }, secs(s.medianMs)),
          el('td', { class: 'num' }, secs(s.p95Ms)),
          el('td', { class: 'num' }, secs(s.medianTtftMs)),
          el('td', { class: 'num' }, `${s.inputTokens.toLocaleString('en-IN')} / ${s.outputTokens.toLocaleString('en-IN')}`),
          el('td', { class: 'num' }, formatUsd(s.costUsd)),
          el('td', { class: 'num' }, formatUsd(s.costPerTaskUsd)),
        ),
      ),
    ),
  );

  const models = r.summary.map((s) => s.model);
  const tasks = [...new Set(r.rows.map((x) => x.task))];
  $('detail').replaceChildren(
    el('thead', {}, el('tr', {}, el('th', {}, 'Task'), r.summary.map((s) => el('th', {}, s.label)))),
    el(
      'tbody',
      {},
      tasks.map((t) =>
        el(
          'tr',
          {},
          el('td', {}, el('div', {}, t), el('div', { class: 'note' }, r.rows.find((x) => x.task === t)?.query)),
          models.map((m) => {
            const x = r.rows.find((y) => y.task === t && y.model === m && y.run === 1);
            if (!x) return el('td', {}, '');
            const bits = [x.retried ? 'retried' : null, x.ms !== null ? secs(x.ms) : null, formatUsd(x.costUsd)].filter(Boolean).join(' · ');
            return el(
              'td',
              {},
              el('span', { class: x.success ? 'pass' : 'fail' }, x.error ? 'Error' : x.success ? 'Pass' : 'Fail'),
              el('div', { class: 'note' }, bits),
              !x.success && x.failures?.length ? el('div', { class: 'note' }, x.failures.slice(0, 2).join('; ')) : null,
            );
          }),
        ),
      ),
    ),
  );
}

function download(name, text, type) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = el('a', { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
const stamp = () => new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');

$('copyMd').addEventListener('click', async () => {
  if (!result) return;
  await navigator.clipboard.writeText(`${summaryMarkdown(result)}\n\n${detailMarkdown(result)}\n`);
  $('copyNote').textContent = 'Copied.';
  setTimeout(() => ($('copyNote').textContent = ''), 2000);
});
$('dlCsv').addEventListener('click', () => result && download(`ott-radar-bench-${stamp()}.csv`, rowsCsv(result), 'text/csv'));
$('dlJson').addEventListener('click', () => result && download(`ott-radar-bench-${stamp()}.json`, JSON.stringify(result, null, 2), 'application/json'));

init();
