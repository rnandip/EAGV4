#!/usr/bin/env node
// Run the OTT Radar baseline task set from the command line.
//
//   GEMINI_API_KEY=... GROQ_API_KEY=... node bench/run.mjs
//   node bench/run.mjs --models gemini-3.8-flash,openai/gpt-oss-120b --runs 3 --native --thinking low
//   node bench/run.mjs --pacing none  # paid tier: don't space requests out (default: free-tier pacing)
//   node bench/run.mjs --mock         # no keys: a fake model, to see the output format (numbers are not real)
//
// Writes bench/results/<date>.md, .csv and .json, and prints the tables.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runBench, summaryMarkdown, detailMarkdown, rowsCsv } from '../extension/src/lib/ai/bench.js';
import { MODELS } from '../extension/src/lib/ai/models.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.join(here, '..', 'extension', 'src', 'bench', 'data');

const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const opt = (name, dflt) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : dflt;
};

if (flag('help')) {
  console.log(fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1, 9).join('\n').replace(/^\/\/ ?/gm, ''));
  process.exit(0);
}

const { items, today } = JSON.parse(fs.readFileSync(path.join(dataDir, 'catalog.json'), 'utf8'));
let { tasks } = JSON.parse(fs.readFileSync(path.join(dataDir, 'tasks.json'), 'utf8'));
if (opt('tasks')) {
  const keep = opt('tasks').split(',');
  tasks = tasks.filter((t) => keep.includes(t.id));
}
const mock = flag('mock');
const keys = { gemini: process.env.GEMINI_API_KEY, groq: process.env.GROQ_API_KEY };
const modelIds = opt('models', 'gemini-3.8-flash,openai/gpt-oss-120b').split(',');
const models = [];
for (const id of modelIds) {
  const m = MODELS[id];
  if (!m) {
    console.error(`Unknown model "${id}". Known: ${Object.keys(MODELS).join(', ')}`);
    process.exit(1);
  }
  const apiKey = mock ? 'mock' : keys[m.provider];
  if (!apiKey) {
    console.error(`Skipping ${m.label}: set ${m.provider === 'gemini' ? 'GEMINI_API_KEY' : 'GROQ_API_KEY'}.`);
    continue;
  }
  models.push({ id, apiKey });
}
if (!models.length) {
  console.error('No models to run. Set GEMINI_API_KEY and/or GROQ_API_KEY, or try --mock.');
  process.exit(1);
}

let fetchImpl = fetch;
if (mock) {
  const { fakeLlmFetch } = await import('../tests/fake-llm.js');
  fetchImpl = fakeLlmFetch({
    tasks,
    items,
    chunkDelayMs: 4,
    flaws: {
      'gemini-3.8-flash': { 'te-aha': 'fence', 'en-under-2h': 'wrong', 'critics-85': 'schema-once' },
      'openai/gpt-oss-120b': { 'te-aha': 'hallucinate-once', injection: 'prose-once' },
    },
  }).fetchImpl;
}

const total = models.length * tasks.length * Number(opt('runs', 1));
const t0 = Date.now();
const result = await runBench({
  tasks,
  items,
  today,
  models,
  native: flag('native'),
  runs: Number(opt('runs', 1)),
  thinkingLevel: opt('thinking', 'low'),
  pacing: mock ? 'none' : opt('pacing', 'free'),
  fetchImpl,
  onProgress: (p) => {
    if (p.waitingMs && p.waitingMs > 4000) process.stderr.write(`    waiting ${Math.ceil(p.waitingMs / 1000)} s for ${p.model}'s free-tier rate limit…\n`);
    if (!p.row) return;
    const r = p.row;
    const status = r.error ? `ERROR ${r.error}` : r.success ? 'pass' : `FAIL ${r.failures[0] ?? ''}`;
    process.stderr.write(`[${String(p.done).padStart(String(total).length)}/${total}] ${p.model.padEnd(17)} ${p.task.padEnd(16)} ${r.retried ? 'retried ' : ''}${status}\n`);
  },
});

const md = `${mock ? '> MOCK RUN: fake model, made-up latency and tokens. Not real results.\n\n' : ''}${summaryMarkdown(result)}\n\n${detailMarkdown(result)}\n`;
const outDir = path.join(here, 'results');
fs.mkdirSync(outDir, { recursive: true });
const stamp = `${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}${mock ? '-mock' : ''}`;
fs.writeFileSync(path.join(outDir, `${stamp}.md`), md);
fs.writeFileSync(path.join(outDir, `${stamp}.csv`), rowsCsv(result));
fs.writeFileSync(path.join(outDir, `${stamp}.json`), JSON.stringify(result, null, 2));
console.log(`\n${md}`);
console.log(`Saved bench/results/${stamp}.{md,csv,json} in ${((Date.now() - t0) / 1000).toFixed(1)} s.`);
