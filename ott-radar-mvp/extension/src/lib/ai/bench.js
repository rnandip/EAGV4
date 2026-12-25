// Baseline benchmark: run the fixed task set on several models and score each reply.
//   success            = final reply passes validation (JSON + schema + catalog) AND every task check
//   valid JSON (1st)   = first reply parses and matches the schema
//   valid JSON (final) = after at most one retry
//   latency            = time from sending to the last token, both attempts added together
//   cost               = what the tokens would cost at paid-tier list price (thinking tokens count as output);
//                        on the free tiers the run itself costs $0
// Requests are spaced out to fit each model's free-tier limits (pacing: 'free'); waiting is not counted as latency.

import { verdict } from '../view.js';
import { askRadar, indexCatalog, systemPrompt } from './recommend.js';
import { resolveModel, formatUsd, freeTierIntervalMs } from './models.js';

/** Check a validated reply against a task's expectations. Returns a list of failures (empty = pass). */
export function checkTask(task, value, index) {
  const c = task.checks || {};
  const picks = value?.picks || [];
  const items = picks.map((p) => index.get(p.id)).filter(Boolean);
  const f = [];
  const names = (list) => list.map((it) => `"${it.title}"`).join(', ');

  if (c.expectEmpty && picks.length) f.push(`expected no picks, got ${picks.length}`);
  if (c.exactPicks !== undefined && picks.length !== c.exactPicks) f.push(`expected exactly ${c.exactPicks} picks, got ${picks.length}`);
  if (c.minPicks !== undefined && picks.length < c.minPicks) f.push(`expected at least ${c.minPicks} picks, got ${picks.length}`);
  const bad = (pred, what) => {
    const off = items.filter((it) => !pred(it));
    if (off.length) f.push(`${what}: ${names(off)}`);
  };
  if (c.lang) bad((it) => it.lang === c.lang, `not ${c.lang}`);
  if (c.providers) bad((it) => it.providers.some((p) => c.providers.includes(p.id)), 'not on the requested OTT');
  if (c.genre) bad((it) => (it.genres || []).includes(c.genre), `not ${c.genre}`);
  if (c.labels) bad((it) => c.labels.includes(verdict(it).id), `label not ${c.labels.join('/')}`);
  if (c.notLabels) bad((it) => !c.notLabels.includes(verdict(it).id), `label is ${c.notLabels.join('/')}`);
  if (c.maxRuntime) bad((it) => it.runtime && it.runtime <= c.maxRuntime, `longer than ${c.maxRuntime} min`);
  if (c.minRuntime) bad((it) => it.runtime && it.runtime >= c.minRuntime, `shorter than ${c.minRuntime} min`);
  if (c.rtMin) bad((it) => (it.ratings?.critics?.rt?.value ?? -1) >= c.rtMin, `RT below ${c.rtMin}%`);
  if (c.releasedFrom) bad((it) => (it.releaseDate || '') >= c.releasedFrom, `released before ${c.releasedFrom}`);
  for (const id of c.mustInclude || []) if (!picks.some((p) => p.id === id)) f.push(`missing expected "${index.get(id)?.title ?? id}"`);
  for (const id of c.expectAll || []) if (!picks.some((p) => p.id === id)) f.push(`missing "${index.get(id)?.title ?? id}"`);
  return f;
}

const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const p95 = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil(0.95 * s.length) - 1)];
};

/**
 * Run every task on every model.
 * models: [{ id, apiKey, provider? }]
 * Returns { startedAt, finishedAt, native, rows: [...per task...], summary: [...per model...] }.
 */
export async function runBench({ tasks, items, today, models, native = false, runs = 1, thinkingLevel = 'low', pacing = 'free', pauseMs = 0, fetchImpl = fetch, onProgress = () => {}, signal }) {
  const index = indexCatalog(items);
  const rows = [];
  const total = models.length * tasks.length * runs;
  let done = 0;
  const startedAt = new Date();
  const tokensPerRequest = Math.ceil(systemPrompt(items, { today, native }).length / 4) + 800;
  const sleep = (ms) =>
    new Promise((resolve, reject) => {
      const t = setTimeout(resolve, ms);
      signal?.addEventListener('abort', () => {
        clearTimeout(t);
        reject(Object.assign(new Error('Stopped.'), { code: 'ABORTED' }));
      });
    });

  for (const m of models) {
    const model = resolveModel(m.id, m.provider);
    const gap = Math.max(pauseMs, pacing === 'free' ? freeTierIntervalMs(model, tokensPerRequest) : 0);
    let lastStart = 0;
    let quotaGone = null;
    for (let run = 1; run <= runs; run++) {
      for (const task of tasks) {
        if (signal?.aborted) throw Object.assign(new Error('Stopped.'), { code: 'ABORTED', partial: { rows, startedAt } });
        const row = { model: model.id, modelLabel: model.label, task: task.id, query: task.query, run };
        if (quotaGone) {
          // The daily free quota ran out earlier in this run: don't keep calling.
          Object.assign(row, { error: `QUOTA_DAY: skipped, ${quotaGone}`, validFirst: false, validFinal: false, groundedFinal: false, retried: false, success: false, failures: ['skipped: daily free quota used up'], ms: null, ttftMs: null, inputTokens: 0, outputTokens: 0, thinkingTokens: 0, costUsd: 0 });
          rows.push(row);
          done++;
          onProgress({ done, total, model: model.label, task: task.id, run, row });
          continue;
        }
        const wait = lastStart ? lastStart + gap - Date.now() : 0;
        if (wait > 0) {
          onProgress({ done, total, model: model.label, task: task.id, run, waitingMs: wait, text: `Waiting ${Math.ceil(wait / 1000)} s to stay inside the free-tier rate limit…` });
          try {
            await sleep(wait);
          } catch (e) {
            throw Object.assign(e, { partial: { rows, startedAt } });
          }
        }
        lastStart = Date.now();
        onProgress({ done, total, model: model.label, task: task.id, run, text: '' });
        try {
          const r = await askRadar({
            query: task.query,
            items,
            model,
            apiKey: m.apiKey,
            native,
            thinkingLevel,
            today,
            fetchImpl,
            signal,
            onUpdate: (u) => u.type === 'text' && onProgress({ done, total, model: model.label, task: task.id, run, attempt: u.attempt, text: u.text }),
          });
          const failures = r.ok ? checkTask(task, r.value, index) : [];
          Object.assign(row, {
            error: null,
            validFirst: r.firstTryValidJson,
            validFinal: r.finalValidJson,
            groundedFinal: r.ok,
            retried: r.retried,
            success: r.ok && failures.length === 0,
            failures: r.ok ? failures : r.errors,
            ms: r.totalMs,
            ttftMs: r.ttftMs,
            inputTokens: r.usage.inputTokens,
            outputTokens: r.usage.outputTokens,
            thinkingTokens: r.usage.thinkingTokens,
            costUsd: r.costUsd,
            transportRetries: r.attempts.reduce((s, a) => s + (a.transportRetries || 0), 0),
            firstReply: r.attempts[0]?.text,
            firstErrors: r.attempts[0]?.check.errors,
            finalReply: r.attempts[r.attempts.length - 1]?.text,
          });
        } catch (err) {
          // A request that never produced a reply (bad key, network, repeated rate limits).
          Object.assign(row, { error: `${err.code || 'ERROR'}: ${err.message}`, validFirst: false, validFinal: false, groundedFinal: false, retried: false, success: false, failures: [err.message], ms: null, ttftMs: null, inputTokens: 0, outputTokens: 0, thinkingTokens: 0, costUsd: 0 });
          if (err.code === 'BAD_KEY' || err.code === 'ABORTED') {
            rows.push(row);
            throw Object.assign(err, { partial: { rows, startedAt } });
          }
          if (err.code === 'QUOTA_DAY') quotaGone = `${model.label}'s free daily quota is used up`;
        }
        rows.push(row);
        done++;
        onProgress({ done, total, model: model.label, task: task.id, run, row });
      }
    }
  }
  return { startedAt, finishedAt: new Date(), native, runs, thinkingLevel, pacing, rows, summary: summarize(rows, models) };
}

export function summarize(rows, models) {
  return models.map((m) => {
    const model = resolveModel(m.id, m.provider);
    const r = rows.filter((x) => x.model === model.id);
    const answered = r.filter((x) => !x.error);
    const pct = (k) => (r.length ? r.filter((x) => x[k]).length / r.length : 0);
    const costs = r.map((x) => x.costUsd);
    const costKnown = costs.every((c) => c !== null && c !== undefined);
    const cost = costKnown ? costs.reduce((s, c) => s + c, 0) : null;
    return {
      model: model.id,
      label: model.label,
      tasks: r.length,
      errors: r.length - answered.length,
      success: pct('success'),
      successCount: r.filter((x) => x.success).length,
      validFirst: pct('validFirst'),
      validFinal: pct('validFinal'),
      retries: r.filter((x) => x.retried).length,
      medianMs: median(answered.map((x) => x.ms)),
      p95Ms: p95(answered.map((x) => x.ms)),
      medianTtftMs: median(answered.map((x) => x.ttftMs)),
      inputTokens: r.reduce((s, x) => s + x.inputTokens, 0),
      outputTokens: r.reduce((s, x) => s + x.outputTokens, 0),
      thinkingTokens: r.reduce((s, x) => s + (x.thinkingTokens || 0), 0),
      costUsd: cost,
      costPerTaskUsd: cost === null || !r.length ? null : cost / r.length,
    };
  });
}

const pctStr = (x) => `${Math.round(x * 100)}%`;
const secs = (ms) => (ms === null || ms === undefined ? '—' : `${(ms / 1000).toFixed(2)} s`);

export function summaryMarkdown(result) {
  const mode = result.native ? 'native schema mode' : 'prompt + validation mode';
  const head = [
    `Baseline task set: ${result.summary[0]?.tasks ?? 0} tasks${result.runs > 1 ? ` × ${result.runs} runs` : ''}, ${mode}, run ${result.startedAt.toISOString().slice(0, 16).replace('T', ' ')} UTC`,
    '',
    '| Model | Success | Valid JSON (1st try) | Valid JSON (after retry) | Retries | Median latency | p95 latency | Median first token | Tokens in / out | Cost at list price (run) | Cost per task |',
    '|---|---|---|---|---|---|---|---|---|---|---|',
  ];
  const lines = result.summary.map(
    (s) =>
      `| ${s.label} | ${s.successCount}/${s.tasks} (${pctStr(s.success)}) | ${pctStr(s.validFirst)} | ${pctStr(s.validFinal)} | ${s.retries} | ${secs(s.medianMs)} | ${secs(s.p95Ms)} | ${secs(s.medianTtftMs)} | ${s.inputTokens.toLocaleString('en-US')} / ${s.outputTokens.toLocaleString('en-US')}${s.thinkingTokens ? ` (incl. ${s.thinkingTokens.toLocaleString('en-US')} thinking)` : ''} | ${formatUsd(s.costUsd)} | ${formatUsd(s.costPerTaskUsd)} |`,
  );
  const errs = result.summary.filter((s) => s.errors).map((s) => `${s.label}: ${s.errors} task(s) got no reply (see details).`);
  const note = 'Free tiers: this run cost $0. "Cost at list price" is what the same tokens would cost on the paid tier.';
  return [...head, ...lines, '', note, ...(errs.length ? errs : [])].join('\n');
}

export function detailMarkdown(result) {
  const models = result.summary.map((s) => s.model);
  const labels = Object.fromEntries(result.summary.map((s) => [s.model, s.label]));
  const tasks = [...new Set(result.rows.map((r) => r.task))];
  const cell = (r) => {
    if (!r) return '';
    if (r.error) return `error: ${r.error.slice(0, 60)}`;
    const mark = r.success ? 'pass' : 'FAIL';
    const notes = [r.retried ? 'retried' : '', !r.success && r.failures?.length ? r.failures[0].slice(0, 70) : ''].filter(Boolean).join('; ');
    return `${mark}${notes ? ` (${notes})` : ''}`;
  };
  const head = [`| Task | ${models.map((m) => labels[m]).join(' | ')} |`, `|---|${models.map(() => '---').join('|')}|`];
  const lines = tasks.map((t) => `| ${t} | ${models.map((m) => cell(result.rows.find((r) => r.task === t && r.model === m && r.run === 1))).join(' | ')} |`);
  return [...head, ...lines].join('\n');
}

export function rowsCsv(result) {
  const cols = ['model', 'task', 'run', 'success', 'validFirst', 'validFinal', 'retried', 'ms', 'ttftMs', 'inputTokens', 'outputTokens', 'thinkingTokens', 'costUsd', 'error', 'failures', 'query'];
  const esc = (v) => {
    const s = Array.isArray(v) ? v.join(' | ') : v === null || v === undefined ? '' : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [cols.join(','), ...result.rows.map((r) => cols.map((c) => esc(r[c])).join(','))].join('\n');
}
