import { LANGUAGES, LANGUAGE_LABEL, TMDB_NOTICE, VERDICTS } from '../lib/config.js';
import {
  filterItems,
  sortItems,
  sortNote,
  SORTS,
  verdict,
  formatVotes,
  formatRuntime,
  formatDate,
  timeAgo,
} from '../lib/view.js';
import { initAsk } from './ask.js';

const $ = (id) => document.getElementById(id);

// Small DOM helper. Data from APIs only ever goes in through textContent or attributes, never as HTML.
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

const state = {
  catalog: null,
  status: null,
  settings: null,
  ui: { lang: 'all', providers: [], sort: 'release', newOnly: false, label: 'all', query: '' },
};

// The "Show" filter: which verdict labels to keep.
const LABEL_FILTERS = {
  all: { label: 'All labels', ids: [] },
  good: { label: 'Must watch + Worth a try', ids: ['must', 'try'] },
  must: { label: 'Must watch only', ids: ['must'] },
  noskip: { label: 'Hide Skip', ids: ['must', 'try', 'timepass', 'unknown'] },
};

async function load() {
  const data = await chrome.storage.local.get(['catalog', 'status', 'settings', 'uiState']);
  state.catalog = data.catalog || null;
  state.status = data.status || null;
  state.settings = data.settings || {};
  ask.sync();
  state.ui = { ...state.ui, ...(data.uiState || {}), query: '' };
  render();
  chrome.runtime.sendMessage({ type: 'panel-viewed' }).catch(() => {});
}

function saveUi() {
  const { query, ...persist } = state.ui;
  chrome.storage.local.set({ uiState: persist });
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  let dirty = false;
  if (changes.catalog) {
    state.catalog = changes.catalog.newValue || null;
    dirty = true;
    chrome.runtime.sendMessage({ type: 'panel-viewed' }).catch(() => {});
  }
  if (changes.status) {
    state.status = changes.status.newValue || null;
    renderStatus();
    renderBanner();
  }
  if (changes.settings) {
    state.settings = changes.settings.newValue || {};
    ask.sync(); // keys or model changed on the Settings page
    dirty = true;
  }
  if (dirty) render();
});

// ---------- rendering ----------

function render() {
  renderStatus();
  renderControls();
  renderBanner();
  renderList();
  $('tmdbNotice').textContent = TMDB_NOTICE;
  renderLegend();
  $('ratingSources').textContent = 'Ratings: TMDB users' + (state.catalog?.ratingsEnabled ? ', plus IMDb, Rotten Tomatoes and Metacritic via OMDb/MDBList.' : '. Add an OMDb or MDBList key in Settings for IMDb and critic scores.');
}

function renderStatus() {
  const el = $('status');
  const s = state.status;
  const c = state.catalog;
  el.classList.remove('error');
  $('refreshBtn').classList.toggle('spinning', s?.state === 'refreshing');

  if (s?.state === 'refreshing') {
    const step = { providers: 'Loading OTT list', discover: 'Finding new movies', details: 'Checking where to watch', ratings: 'Fetching ratings' }[s.stage] || 'Refreshing';
    el.textContent = s.total ? `${step}… ${s.done}/${s.total}` : `${step}…`;
    return;
  }
  if (s?.state === 'error' && !c) {
    el.textContent = 'Could not refresh';
    el.classList.add('error');
    return;
  }
  if (c) {
    const newCount = c.items.filter((i) => i.isNew).length;
    el.textContent = `Updated ${timeAgo(c.updatedAt)} · ${c.items.length} movies${newCount ? ` · ${newCount} new` : ''}`;
  } else {
    el.textContent = state.settings?.tmdbKey ? 'Waiting for first refresh' : 'Setup needed';
  }
}

function renderControls() {
  const items = state.catalog?.items || [];
  const langs = (state.catalog?.languages || LANGUAGES.map((l) => l.code)).filter((c) => LANGUAGE_LABEL[c]);
  if (state.ui.lang !== 'all' && !langs.includes(state.ui.lang)) state.ui.lang = 'all';

  // Language tabs
  const tabs = $('langTabs');
  tabs.replaceChildren(
    ...[{ code: 'all', label: 'All' }, ...langs.map((c) => ({ code: c, label: LANGUAGE_LABEL[c] }))].map(({ code, label }) => {
      const count = code === 'all' ? items.length : items.filter((i) => i.lang === code).length;
      return h(
        'button',
        {
          type: 'button',
          role: 'tab',
          'aria-selected': String(state.ui.lang === code),
          onclick: () => {
            state.ui.lang = code;
            saveUi();
            renderControls();
            renderList();
          },
        },
        label,
        items.length ? h('span', { class: 'count' }, count) : null,
      );
    }),
  );

  // Sort
  const sort = $('sort');
  if (!sort.options.length) {
    for (const [value, { label }] of Object.entries(SORTS)) sort.append(h('option', { value }, label));
    sort.addEventListener('change', () => {
      state.ui.sort = sort.value;
      saveUi();
      renderList();
    });
    $('query').addEventListener('input', (e) => {
      state.ui.query = e.target.value;
      renderList();
    });
    $('newOnly').addEventListener('change', (e) => {
      state.ui.newOnly = e.target.checked;
      saveUi();
      renderList();
    });
    const labelSel = $('labelFilter');
    for (const [value, { label }] of Object.entries(LABEL_FILTERS)) labelSel.append(h('option', { value }, label));
    labelSel.addEventListener('change', () => {
      state.ui.label = labelSel.value;
      saveUi();
      renderList();
    });
  }
  if (!SORTS[state.ui.sort]) state.ui.sort = 'release';
  if (!LABEL_FILTERS[state.ui.label]) state.ui.label = 'all';
  sort.value = state.ui.sort;
  $('labelFilter').value = state.ui.label;
  $('newOnly').checked = Boolean(state.ui.newOnly);

  // OTT chips: the platforms selected in Settings
  const providers = state.catalog?.providers || [];
  const known = new Set(providers.map((p) => p.id));
  state.ui.providers = state.ui.providers.filter((id) => known.has(id));
  const imgBase = state.catalog?.imageBase;
  const chips = $('ottChips');
  chips.replaceChildren(
    h(
      'button',
      {
        type: 'button',
        class: 'ott-chip all',
        'aria-pressed': String(state.ui.providers.length === 0),
        onclick: () => {
          state.ui.providers = [];
          saveUi();
          renderControls();
          renderList();
        },
      },
      'All OTTs',
    ),
    ...providers.map((p) =>
      h(
        'button',
        {
          type: 'button',
          class: 'ott-chip',
          title: p.name,
          'aria-pressed': String(state.ui.providers.includes(p.id)),
          onclick: () => {
            const set = new Set(state.ui.providers);
            set.has(p.id) ? set.delete(p.id) : set.add(p.id);
            state.ui.providers = [...set];
            saveUi();
            renderControls();
            renderList();
          },
        },
        logo(imgBase, p, 'w45'),
        shortName(p.name),
      ),
    ),
  );
  chips.hidden = providers.length === 0;
}

function renderBanner() {
  const b = $('banner');
  const s = state.status;
  b.replaceChildren();
  b.className = 'banner';
  b.hidden = true;

  if (s?.state === 'error' && state.catalog) {
    b.hidden = false;
    b.classList.add('error');
    b.append(h('div', {}, `Last refresh failed: ${s.message}`), retryButton());
    return;
  }
  const warnings = s?.state === 'ok' ? s.warnings || [] : [];
  if (warnings.length) {
    b.hidden = false;
    b.append(
      h('details', {}, h('summary', {}, `Some data could not load (${warnings.length})`), h('ul', {}, warnings.slice(0, 8).map((w) => h('li', {}, w)))),
    );
  }
}

function retryButton() {
  return h('button', { type: 'button', class: 'btn ghost', onclick: refreshNow }, 'Try again');
}

function renderList() {
  const list = $('list');
  const c = state.catalog;
  const s = state.status;

  $('sortNote').hidden = true;
  if (!state.settings?.tmdbKey) {
    list.replaceChildren(
      h(
        'div',
        { class: 'empty' },
        h('h2', {}, 'Welcome to OTT Radar'),
        h('p', {}, 'See the newest Telugu, Hindi and English movies on Indian OTT platforms, with ratings. Add a free TMDB API key to start.'),
        h('button', { type: 'button', class: 'btn', onclick: () => chrome.runtime.openOptionsPage() }, 'Open settings'),
      ),
    );
    return;
  }
  if (!c) {
    if (s?.state === 'error') {
      list.replaceChildren(
        h('div', { class: 'empty' }, h('h2', {}, 'Could not load movies'), h('p', {}, s.message), retryButton()),
      );
    } else {
      list.replaceChildren(...Array.from({ length: 4 }, () => h('div', { class: 'skeleton', 'aria-hidden': 'true' })));
    }
    return;
  }

  const filtered = filterItems(c.items, { ...state.ui, verdicts: LABEL_FILTERS[state.ui.label]?.ids || [] });
  const shown = sortItems(filtered, state.ui.sort);
  const note = sortNote(shown, state.ui.sort, { ratingsEnabled: c.ratingsEnabled });
  $('sortNote').textContent = note;
  $('sortNote').hidden = !note;
  if (!shown.length) {
    list.replaceChildren(
      h(
        'div',
        { class: 'empty' },
        h('h2', {}, 'No movies match'),
        h(
          'p',
          {},
          state.ui.newOnly
            ? `Nothing new on your OTTs since tracking began on ${formatDate(c.trackingSince)}. Untick "only new" to see everything.`
            : state.ui.label !== 'all'
              ? 'No movies with that label here. Try "All labels" or another language or OTT.'
              : 'Try another language or OTT.',
        ),
      ),
    );
    return;
  }
  list.replaceChildren(...shown.map((it) => card(it, c.imageBase)));
}

function card(it, imgBase) {
  const sub = [
    it.originalTitle && it.originalTitle !== it.title ? it.originalTitle : null,
    LANGUAGE_LABEL[it.lang],
    formatDate(it.releaseDate),
    formatRuntime(it.runtime),
  ].filter(Boolean);

  const v = verdict(it);
  return h(
    'article',
    { class: 'card' },
    h('a', { class: 'poster', href: it.watchLink, target: '_blank', rel: 'noopener', 'aria-label': `Where to watch ${it.title}` }, poster(it, imgBase)),
    h(
      'div',
      { class: 'body' },
      h(
        'span',
        { class: `verdict v-${v.id}`, title: v.score === null ? v.why : `${v.label} · score ${Math.round(v.score)}/100 · ${v.why}` },
        v.label,
      ),
      h(
        'div',
        { class: 'title-row' },
        h('a', { class: 'title', href: it.tmdbUrl, target: '_blank', rel: 'noopener' }, it.title),
        it.isNew ? h('span', { class: 'badge-new', title: `First seen on your OTTs ${formatDate(it.firstSeenAt)}` }, 'NEW') : null,
      ),
      h('div', { class: 'sub' }, sub.join(' · ')),
      it.genres?.length ? h('div', { class: 'genres' }, it.genres.join(', ')) : null,
      ratings(it),
      h(
        'div',
        { class: 'where' },
        it.providers.slice(0, 6).map((p) => logo(imgBase, p, 'w45')),
        h('a', { class: 'watch', href: it.watchLink, target: '_blank', rel: 'noopener' }, 'Where to watch ↗'),
      ),
    ),
  );
}

function ratings(it) {
  const a = it.ratings?.audience || {};
  const c = it.ratings?.critics || {};

  const audience = [];
  if (a.imdb) audience.push(score('IMDb', a.imdb.value.toFixed(1), a.imdb.value * 10, formatVotes(a.imdb.votes), it.imdbId ? `https://www.imdb.com/title/${it.imdbId}/` : null, 'IMDb user rating'));
  if (a.rtAudience) audience.push(score('RT', `${a.rtAudience.value}%`, a.rtAudience.value, null, null, 'Rotten Tomatoes audience score'));
  if (a.tmdb) audience.push(score('TMDB', a.tmdb.value.toFixed(1), a.tmdb.votes >= 20 ? a.tmdb.value * 10 : null, formatVotes(a.tmdb.votes), null, 'TMDB user rating'));
  if (a.letterboxd) audience.push(score('Letterboxd', a.letterboxd.value.toFixed(1), a.letterboxd.value * 20, null, null, 'Letterboxd rating out of 5'));

  const critics = [];
  if (c.rt) critics.push(score('RT', `${c.rt.value}%`, c.rt.value, null, null, 'Rotten Tomatoes critics (Tomatometer)'));
  if (c.metacritic) critics.push(score('Metacritic', c.metacritic.value, c.metacritic.value, null, null, 'Metacritic critics score'));

  return h(
    'div',
    { class: 'ratings' },
    h(
      'div',
      { class: 'rgroup' },
      h('span', { class: 'rlabel' }, 'Audience'),
      audience.length ? audience : h('span', { class: 'none' }, 'No ratings yet'),
    ),
    h(
      'div',
      { class: 'rgroup' },
      h('span', { class: 'rlabel' }, 'Critics'),
      critics.length ? critics : h('span', { class: 'none' }, state.catalog?.ratingsEnabled ? 'No critic scores yet' : 'Add a ratings key in Settings'),
    ),
  );
}

function score(label, value, pct, votes, href, longLabel = label) {
  // Same cut-offs as the labels: green from "Worth a try" up, amber for "Timepass", red for "Skip".
  const cut = Object.fromEntries(VERDICTS.map((v) => [v.id, v.min]));
  const tier = pct === null || pct === undefined ? '' : pct >= cut.try ? 'good' : pct >= cut.timepass ? 'mid' : 'low';
  const inner = [h('span', {}, label), h('b', {}, value), votes ? h('small', {}, `(${votes})`) : null];
  const title = `${longLabel}: ${value}${votes ? ` from ${votes} votes` : ''}`;
  return href
    ? h('a', { class: `score ${tier}`, href, target: '_blank', rel: 'noopener', title }, inner)
    : h('span', { class: `score ${tier}`, title }, inner);
}

const PALETTE = ['#7c3aed', '#0e7490', '#b45309', '#be185d', '#15803d', '#1d4ed8'];

function poster(it, imgBase) {
  const fallback = () =>
    h(
      'div',
      { class: 'poster-fallback', style: `background:${PALETTE[it.id % PALETTE.length]}` },
      initials(it.title),
    );
  if (!it.poster || !imgBase) return fallback();
  const img = h('img', { src: `${imgBase}/w185${it.poster}`, alt: '', loading: 'lazy' });
  img.addEventListener('error', () => img.replaceWith(fallback()), { once: true });
  return img;
}

function logo(imgBase, p, size) {
  const fallback = () => h('span', { class: 'logo-fallback', title: p.name, 'aria-label': p.name }, initials(p.name));
  if (!p.logo || !imgBase) return fallback();
  const img = h('img', { src: `${imgBase}/${size}${p.logo}`, alt: p.name, title: p.name, loading: 'lazy' });
  img.addEventListener('error', () => img.replaceWith(fallback()), { once: true });
  return img;
}

function initials(s) {
  return String(s || '?')
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0].toUpperCase())
    .join('');
}

function shortName(name) {
  return name.replace(/^Amazon\s+/i, '').replace(/\s+Plus$/i, '+');
}

function renderLegend() {
  const box = $('legend');
  if (box.childElementCount) return;
  const ranges = VERDICTS.map((v, i) => {
    const max = i === 0 ? 100 : VERDICTS[i - 1].min - 1;
    return h('li', {}, h('span', { class: `verdict v-${v.id}` }, v.label), ` ${v.min}–${max}`);
  });
  box.append(
    h('summary', {}, 'How the labels are decided'),
    h(
      'p',
      {},
      'Each movie gets a score out of 100. Audience rating (IMDb, else Rotten Tomatoes audience, else TMDB users) counts 60% and critics (Rotten Tomatoes, Metacritic) 40%. When there are no critic scores, the audience score is used alone. Ratings with few votes are pulled toward an average film, so a handful of fan votes can\'t make something "Must watch".',
    ),
    h('ul', { class: 'legend-list' }, ranges, h('li', {}, h('span', { class: 'verdict v-unknown' }, 'Too early to tell'), ' not enough ratings yet')),
  );
}

// ---------- actions ----------

async function refreshNow() {
  $('refreshBtn').classList.add('spinning');
  await chrome.runtime.sendMessage({ type: 'refresh' }).catch(() => {});
}

$('refreshBtn').addEventListener('click', refreshNow);
const ask = initAsk({
  h,
  poster,
  logo,
  getCatalog: () => state.catalog,
  getSettings: () => state.settings,
  saveSettings: (patch) => {
    state.settings = { ...state.settings, ...patch };
    return chrome.storage.local.set({ settings: state.settings });
  },
  openSettings: () => chrome.runtime.openOptionsPage(),
});
$('settingsBtn').addEventListener('click', () => chrome.runtime.openOptionsPage());

// Keep "Updated x min ago" fresh while the panel is open.
setInterval(renderStatus, 60000);

load();
