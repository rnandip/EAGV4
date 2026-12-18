// "Ask OTT Radar" box in the side panel: streams the model's JSON reply and renders it as it arrives,
// then shows whether it passed validation (and whether a retry was needed), latency, tokens and cost.

import { askRadar, indexCatalog } from '../lib/ai/recommend.js';
import { parsePartialJson } from '../lib/ai/json.js';
import { MODELS, resolveModel, PROVIDERS, DEFAULT_MODEL, formatUsd } from '../lib/ai/models.js';
import { verdict } from '../lib/view.js';

const $ = (id) => document.getElementById(id);

export function initAsk({ h, poster, logo, getCatalog, getSettings, saveSettings, openSettings }) {
  const form = $('askForm');
  const input = $('askInput');
  const btn = $('askBtn');
  const out = $('askOut');
  const picker = $('askModel');
  const demo = $('askDemo');
  let ctl = null;
  let frame = 0;
  let view = null;

  // Model picker: every model, grouped by provider. Models without a key say so but stay selectable,
  // so picking one shows how to add the key. The choice is saved to settings (same as Settings page).
  function syncPicker() {
    const s = getSettings() || {};
    const current = resolveModel(s.aiModel || DEFAULT_MODEL).id;
    const groups = Object.entries(PROVIDERS).map(([pid, p]) =>
      h(
        'optgroup',
        { label: p.label },
        Object.values(MODELS)
          .filter((m) => m.provider === pid)
          .map((m) => {
            const o = h('option', { value: m.id }, s[p.keyName] ? m.label : `${m.label} (add key)`);
            o.selected = m.id === current;
            return o;
          }),
      ),
    );
    picker.replaceChildren(...groups);
    picker.value = current;
    picker.title = `${MODELS[current].label}: free tier ${MODELS[current].freeTier?.note || 'n/a'}`;
  }
  picker.addEventListener('change', () => {
    saveSettings({ aiModel: picker.value });
    picker.title = `${MODELS[picker.value].label}: free tier ${MODELS[picker.value].freeTier?.note || 'n/a'}`;
  });
  syncPicker();

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (ctl) ctl.abort();
    else start(input.value.trim());
  });

  function setBusy(busy) {
    btn.textContent = busy ? 'Stop' : 'Ask';
    btn.classList.toggle('stop', busy);
    btn.setAttribute('aria-label', busy ? 'Stop the answer' : 'Ask');
  }

  function schedule() {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      render();
    });
  }

  async function start(query) {
    if (!query) {
      input.focus();
      return;
    }
    const catalog = getCatalog();
    const s = getSettings() || {};
    const model = resolveModel(picker.value || s.aiModel || DEFAULT_MODEL);
    const apiKey = s[PROVIDERS[model.provider].keyName];
    view = { phase: 'streaming', attempt: 1, text: '', notice: '', demo: '', result: null, error: null, model, query, native: Boolean(s.aiNative), index: indexCatalog(catalog?.items || []), imgBase: catalog?.imageBase };

    if (!catalog?.items?.length) {
      view.phase = 'error';
      view.error = { message: 'The movie list is still loading. Try again in a moment.' };
      return render();
    }
    if (!apiKey) {
      view.phase = 'needs-key';
      return render();
    }

    ctl = new AbortController();
    setBusy(true);
    render();
    try {
      const r = await askRadar({
        query,
        items: catalog.items,
        model,
        apiKey,
        native: Boolean(s.aiNative),
        thinkingLevel: !s.geminiThinking || s.geminiThinking === 'minimal' ? 'low' : s.geminiThinking,
        signal: ctl.signal,
        breakFirstReply: demo.checked,
        onUpdate: (u) => {
          if (u.type === 'attempt') Object.assign(view, { attempt: u.attempt, text: '', phase: 'streaming' });
          if (u.type === 'text') view.text = u.text;
          if (u.type === 'demo') view.demo = `Demo: the first reply was valid, so it was spoiled on purpose (${u.what}).`;
          if (u.type === 'checked') {
            if (!u.check.ok && u.attempt === 1) {
              view.phase = 'retrying';
              view.notice = `The first reply failed validation (${u.check.errors[0]}). Asking again and sending the error back…`;
            } else view.phase = 'checking';
          }
          schedule();
        },
      });
      view.result = r;
      view.phase = r.ok ? 'done' : 'failed';
    } catch (err) {
      view.error = err;
      view.phase = err.code === 'ABORTED' ? 'stopped' : 'error';
      if (err.code === 'QUOTA_DAY' && quotaHint(s)) view.error = { message: `${err.message} ${quotaHint(s)}` };
    } finally {
      ctl = null;
      setBusy(false);
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
      render();
    }
  }

  // When a model's free daily quota runs out, suggest another free model the user has a key for.
  function quotaHint(s) {
    if (s.aiModel !== 'gemini-3.5-flash-lite' && s.geminiKey) return 'Tip: switch to Gemini 3.5 Flash-Lite in Settings; its free tier allows far more requests a day.';
    if (s.groqKey && !String(s.aiModel).includes('gpt-oss')) return 'Tip: switch to GPT-OSS 120B (Groq) in Settings.';
    return '';
  }

  function close() {
    if (ctl) ctl.abort();
    view = null;
    out.hidden = true;
    out.replaceChildren();
  }

  const PHASE = {
    streaming: 'Answering…',
    retrying: 'Retrying once…',
    checking: 'Checking the reply…',
    done: 'Done',
    failed: 'No valid answer',
    error: 'Error',
    stopped: 'Stopped',
    'needs-key': 'Setup needed',
  };

  function render() {
    if (!view) return;
    out.hidden = false;
    const v = view;
    const live = v.phase === 'streaming' || v.phase === 'retrying' || v.phase === 'checking';
    const children = [
      h(
        'div',
        { class: 'ask-head' },
        h('span', { class: 'ask-model' }, v.model.label),
        h('span', { class: `ask-phase ${live ? 'live' : ''} ${v.phase}` }, v.attempt > 1 && live ? `${PHASE[v.phase]} (attempt 2)` : PHASE[v.phase]),
        h('button', { type: 'button', class: 'ask-close', 'aria-label': 'Close the answer', title: 'Close', onclick: close }, '×'),
      ),
    ];
    if (v.demo) children.push(h('p', { class: 'ask-notice demo' }, v.demo));
    if (v.notice && v.phase !== 'done') children.push(h('p', { class: 'ask-notice' }, v.notice));

    if (v.phase === 'needs-key') {
      children.push(
        h('p', { class: 'ask-msg' }, `Add your free ${PROVIDERS[v.model.provider]?.label || v.model.provider} API key in Settings → AI assistant to ask questions.`),
        h('button', { type: 'button', class: 'btn', onclick: openSettings }, 'Open settings'),
      );
    } else if (v.phase === 'error' || v.phase === 'stopped') {
      if (v.phase === 'error') children.push(h('p', { class: 'ask-msg error' }, v.error?.message || String(v.error)));
      if (v.text) children.push(...answer(parsePartialJson(v.text), v));
    } else if (v.phase === 'failed') {
      const r = v.result;
      children.push(
        h('p', { class: 'ask-msg error' }, 'The model did not return a valid answer, even after one retry with the error message.'),
        h('ul', { class: 'ask-errors' }, r.errors.slice(0, 5).map((e) => h('li', {}, e))),
        h('details', { class: 'ask-raw' }, h('summary', {}, 'Show the raw replies'), ...r.attempts.map((a) => h('pre', {}, `Attempt ${a.attempt}:\n${a.text || '(empty)'}`))),
        meta(r),
      );
    } else if (v.phase === 'done') {
      children.push(...answer(v.result.value, v), meta(v.result));
    } else {
      const partial = parsePartialJson(v.text);
      if (partial && typeof partial === 'object') children.push(...answer(partial, v));
      else if (v.text.trim()) children.push(h('pre', { class: 'ask-rawlive' }, v.text.slice(-600)));
      else children.push(h('p', { class: 'ask-thinking' }, v.native && v.model.provider === 'groq' ? 'Thinking… (Groq sends the whole reply at once in JSON-schema mode)' : 'Thinking…'));
    }
    out.replaceChildren(...children);
  }

  function answer(value, v) {
    const parts = [];
    if (typeof value?.summary === 'string' && value.summary) parts.push(h('p', { class: 'ask-summary' }, value.summary));
    const picks = Array.isArray(value?.picks) ? value.picks : [];
    const rows = picks.filter((p) => p && p.title !== undefined).map((p) => pickRow(p, v));
    if (rows.length) parts.push(h('div', { class: 'ask-picks' }, rows));
    return parts;
  }

  function pickRow(p, v) {
    const it = v.index.get(Number(p.id));
    if (!it) {
      return h('div', { class: 'ask-pick missing' }, h('div', { class: 'ask-pick-body' }, h('b', {}, String(p.title || '?')), h('span', { class: 'ask-fit' }, 'not in the catalog')));
    }
    const vd = verdict(it);
    return h(
      'div',
      { class: 'ask-pick' },
      h('a', { class: 'ask-thumb', href: it.watchLink || it.tmdbUrl || '#', target: '_blank', rel: 'noopener', 'aria-label': `Where to watch ${it.title}` }, poster(it, v.imgBase)),
      h(
        'div',
        { class: 'ask-pick-body' },
        h('div', { class: 'ask-pick-title' }, h('b', {}, it.title), h('span', { class: `verdict v-${vd.id}` }, vd.label), p.fit === 'partial' ? h('span', { class: 'ask-fit' }, 'partial fit') : null),
        typeof p.reason === 'string' ? h('p', { class: 'ask-reason' }, p.reason) : null,
        h('div', { class: 'where' }, (it.providers || []).slice(0, 5).map((pr) => logo(v.imgBase, pr, 'w45')), it.watchLink ? h('a', { class: 'watch', href: it.watchLink, target: '_blank', rel: 'noopener' }, 'Where to watch ↗') : null),
      ),
    );
  }

  function meta(r) {
    const first = r.attempts[0];
    const validity = r.ok
      ? r.retried
        ? `Fixed on retry (first reply: ${first.check.errors[0]})${r.demo ? ' [demo]' : ''}`
        : `Valid JSON on the first try${first.check.fenced ? ' (inside a code fence)' : ''}`
      : 'Failed validation twice';
    const secs = (ms) => `${(ms / 1000).toFixed(1)} s`;
    const tok = `${r.usage.inputTokens.toLocaleString('en-IN')} in / ${r.usage.outputTokens.toLocaleString('en-IN')} out${r.usage.thinkingTokens ? ` (${r.usage.thinkingTokens} thinking)` : ''}`;
    return h(
      'div',
      { class: 'ask-meta' },
      h('span', { class: r.ok ? 'ok' : 'bad' }, validity),
      h('span', {}, `${secs(r.totalMs)} total · first words ${secs(r.ttftMs)}`),
      h('span', {}, `${tok} tokens · ${formatUsd(r.costUsd)} at list price`),
    );
  }

  return { sync: syncPicker };
}
