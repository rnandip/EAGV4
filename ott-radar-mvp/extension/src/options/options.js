import { LANGUAGES, DEFAULT_SETTINGS, TMDB_NOTICE } from '../lib/config.js';
import { chromeStorage, getSettings, saveSettings } from '../lib/store.js';
import { testTmdb, getIndiaProviders, pickDefaultProviders, imageBase } from '../lib/tmdb.js';
import { fetchOmdb, fetchMdblist } from '../lib/ratings.js';
import { MODELS, PROVIDERS, DEFAULT_MODEL } from '../lib/ai/models.js';
import { streamCompletion } from '../lib/ai/providers.js';

const storage = chromeStorage();
const $ = (id) => document.getElementById(id);

let providerList = [];      // all India providers from TMDB
let selectedIds = new Set(); // empty set = recommended

function setResult(id, text, kind = '') {
  const el = $(id);
  el.textContent = text;
  el.className = `result ${kind}`;
}

function formSettings() {
  return {
    tmdbKey: $('tmdbKey').value.trim(),
    omdbKey: $('omdbKey').value.trim(),
    mdblistKey: $('mdblistKey').value.trim(),
    proxyUrl: normaliseUrl($('proxyUrl').value),
    languages: LANGUAGES.map((l) => l.code).filter((c) => $(`lang-${c}`).checked),
    providerIds: [...selectedIds],
    moviesPerLanguage: Number($('moviesPerLanguage').value),
    lookbackDays: Number($('lookbackDays').value),
    refreshHours: Number($('refreshHours').value),
    aiModel: $('aiModel').value,
    geminiKey: $('geminiKey').value.trim(),
    groqKey: $('groqKey').value.trim(),
    aiNative: $('aiNative').value === 'true',
    geminiThinking: $('geminiThinking').value,
  };
}

function normaliseUrl(v) {
  const s = String(v || '').trim().replace(/\/+$/, '');
  if (!s) return '';
  try {
    const u = new URL(s);
    return u.protocol === 'https:' ? u.toString().replace(/\/+$/, '') : '';
  } catch {
    return '';
  }
}

async function init() {
  $('tmdbNotice').textContent = TMDB_NOTICE;
  const s = await getSettings(storage);

  $('tmdbKey').value = s.tmdbKey;
  $('omdbKey').value = s.omdbKey;
  $('mdblistKey').value = s.mdblistKey;
  $('proxyUrl').value = s.proxyUrl;
  $('moviesPerLanguage').value = String(s.moviesPerLanguage);
  $('lookbackDays').value = String(s.lookbackDays);
  $('refreshHours').value = String(s.refreshHours);
  $('aiModel').replaceChildren(
    ...Object.values(MODELS).map((m) => Object.assign(document.createElement('option'), { value: m.id, textContent: `${m.label} (${m.id})` })),
  );
  $('aiModel').value = MODELS[s.aiModel] ? s.aiModel : DEFAULT_MODEL;
  const showModelNote = () => {
    const m = MODELS[$('aiModel').value];
    $('aiModelNote').textContent = m ? `Uses your ${PROVIDERS[m.provider].label} key. Free tier: ${m.freeTier.note}.` : '';
  };
  $('aiModel').addEventListener('change', showModelNote);
  showModelNote();
  $('geminiKey').value = s.geminiKey;
  $('groqKey').value = s.groqKey || '';
  $('aiNative').value = String(Boolean(s.aiNative));
  $('geminiThinking').value = ['low', 'medium', 'high'].includes(s.geminiThinking) ? s.geminiThinking : 'low';

  $('languages').replaceChildren(
    ...LANGUAGES.map((l) => {
      const label = document.createElement('label');
      const check = Object.assign(document.createElement('input'), { type: 'checkbox', id: `lang-${l.code}`, checked: s.languages.includes(l.code) });
      label.append(check, document.createTextNode(l.label));
      return label;
    }),
  );

  selectedIds = new Set(s.providerIds);
  const { providersCache } = await storage.get('providersCache');
  if (providersCache?.list?.length) {
    providerList = providersCache.list;
    renderProviders(s);
  } else if (s.tmdbKey) {
    loadProviders();
  }
}

function renderProviders(settings = formSettings()) {
  const box = $('providers');
  const rec = new Set(pickDefaultProviders(providerList).map((p) => p.id));
  const useRec = selectedIds.size === 0;
  const base = imageBase(settings);
  // Recommended first, then the rest in TMDB's order.
  const ordered = [...providerList].sort((a, b) => Number(rec.has(b.id)) - Number(rec.has(a.id)));
  box.replaceChildren(
    ...ordered.map((p) => {
      const label = document.createElement('label');
      if (rec.has(p.id)) label.className = 'rec';
      const check = Object.assign(document.createElement('input'), { type: 'checkbox', checked: useRec ? rec.has(p.id) : selectedIds.has(p.id) });
      check.addEventListener('change', () => {
        if (selectedIds.size === 0) for (const id of rec) selectedIds.add(id); // first manual change: start from recommended
        check.checked ? selectedIds.add(p.id) : selectedIds.delete(p.id);
        setResult('providersResult', `${selectedIds.size} selected`);
      });
      let logo;
      if (p.logo) {
        logo = Object.assign(document.createElement('img'), { src: `${base}/w45${p.logo}`, alt: '', loading: 'lazy' });
        logo.addEventListener('error', () => logo.replaceWith(fallbackLogo(p.name)), { once: true });
      } else {
        logo = fallbackLogo(p.name);
      }
      const name = document.createElement('span');
      name.className = 'nm';
      name.append(document.createTextNode(p.name));
      if (rec.has(p.id)) {
        const tag = document.createElement('small');
        tag.textContent = 'recommended';
        name.append(tag);
      }
      label.append(check, logo, name);
      return label;
    }),
  );
  setResult('providersResult', useRec ? `Using the ${rec.size} recommended platforms` : `${selectedIds.size} selected`);
}

function fallbackLogo(name) {
  const span = document.createElement('span');
  span.className = 'lf';
  span.textContent = name.slice(0, 2).toUpperCase();
  return span;
}

async function loadProviders() {
  const s = formSettings();
  if (!s.tmdbKey) return setResult('providersResult', 'Add your TMDB key first.', 'bad');
  setResult('providersResult', 'Loading…');
  try {
    providerList = await getIndiaProviders(s);
    await storage.set({ providersCache: { fetchedAt: Date.now(), via: s.proxyUrl, list: providerList } });
    renderProviders(s);
  } catch (err) {
    setResult('providersResult', err.message, 'bad');
  }
}

// ---------- tests ----------

$('testTmdb').addEventListener('click', async () => {
  const s = formSettings();
  if (!s.tmdbKey) return setResult('tmdbResult', 'Paste a key first.', 'bad');
  setResult('tmdbResult', 'Testing…');
  try {
    await testTmdb(s);
    setResult('tmdbResult', 'Works.', 'ok');
    if (!providerList.length) loadProviders();
  } catch (err) {
    setResult('tmdbResult', err.message, 'bad');
  }
});

$('testMdblist').addEventListener('click', async () => {
  const key = $('mdblistKey').value.trim();
  if (!key) return setResult('mdblistResult', 'Paste a key first.', 'bad');
  setResult('mdblistResult', 'Testing…');
  try {
    const r = await fetchMdblist(key, 278); // The Shawshank Redemption
    setResult('mdblistResult', r.imdb ? `Works (test title IMDb ${r.imdb.value}).` : 'Key accepted.', 'ok');
  } catch (err) {
    setResult('mdblistResult', err.message, 'bad');
  }
});

$('testOmdb').addEventListener('click', async () => {
  const key = $('omdbKey').value.trim();
  if (!key) return setResult('omdbResult', 'Paste a key first.', 'bad');
  setResult('omdbResult', 'Testing…');
  try {
    const r = await fetchOmdb(key, 'tt0111161');
    setResult('omdbResult', r.imdb ? `Works (test title IMDb ${r.imdb.value}).` : 'Key accepted.', 'ok');
  } catch (err) {
    setResult('omdbResult', err.message, 'bad');
  }
});

async function testModel(modelId, key, resultId) {
  if (!key) return setResult(resultId, 'Paste a key first.', 'bad');
  setResult(resultId, 'Testing…');
  try {
    const r = await streamCompletion({
      model: MODELS[modelId],
      apiKey: key,
      system: 'Reply with the JSON object {"ok":true} and nothing else.',
      messages: [{ role: 'user', text: 'Test' }],
      maxTokens: 512,
      thinkingLevel: 'low',
    });
    setResult(resultId, `Works: ${MODELS[modelId].label} answered in ${(r.totalMs / 1000).toFixed(1)} s.`, 'ok');
  } catch (err) {
    setResult(resultId, err.message, 'bad');
  }
}
// Test Gemini with the chosen Gemini model, or Flash-Lite (bigger free daily allowance) if a Groq model is chosen.
$('testGemini').addEventListener('click', () => {
  const chosen = $('aiModel').value;
  testModel(MODELS[chosen]?.provider === 'gemini' ? chosen : 'gemini-3.5-flash-lite', $('geminiKey').value.trim(), 'geminiResult');
});
$('testGroq').addEventListener('click', () => testModel('openai/gpt-oss-120b', $('groqKey').value.trim(), 'groqResult'));

for (const btn of document.querySelectorAll('[data-reveal]')) {
  btn.addEventListener('click', () => {
    const input = $(btn.dataset.reveal);
    const hidden = input.type === 'password';
    input.type = hidden ? 'text' : 'password';
    btn.textContent = hidden ? 'Hide' : 'Show';
  });
}

$('loadProviders').addEventListener('click', loadProviders);
$('useRecommended').addEventListener('click', () => {
  selectedIds = new Set();
  renderProviders();
});

// ---------- save ----------

$('form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const s = formSettings();

  if ($('proxyUrl').value.trim() && !s.proxyUrl) return setResult('saveResult', 'The proxy URL must start with https://', 'bad');
  if (s.proxyUrl) {
    // Must be the first await: Chrome only shows the permission prompt during the click.
    const granted = await chrome.permissions.request({ origins: [`${new URL(s.proxyUrl).origin}/*`] });
    if (!granted) return setResult('saveResult', 'Chrome needs permission to reach your proxy.', 'bad');
  }
  if (!s.tmdbKey) return setResult('saveResult', 'Add your TMDB API key first.', 'bad');
  if (!s.languages.length) return setResult('saveResult', 'Pick at least one language.', 'bad');

  // If the user ticked exactly the recommended set, store [] so future recommended additions apply.
  const rec = pickDefaultProviders(providerList).map((p) => p.id).sort();
  if (s.providerIds.length && JSON.stringify([...s.providerIds].sort()) === JSON.stringify(rec)) s.providerIds = [];

  await saveSettings(storage, { ...DEFAULT_SETTINGS, ...s });
  setResult('saveResult', 'Saved. Refreshing movies now; open OTT Radar from the toolbar icon.', 'ok');
  chrome.runtime.sendMessage({ type: 'settings-changed' }).then((r) => {
    if (r && !r.ok) setResult('saveResult', `Saved, but the refresh failed: ${r.message}`, 'bad');
    else if (r?.ok) setResult('saveResult', `Saved. Found ${r.count} movies.`, 'ok');
  });
});

init();
