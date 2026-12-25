// The refresh pipeline: providers -> discover -> details -> ratings -> "first seen" tracking -> save.
// Pure apart from the injected storage and fetch, so it runs the same in the extension and in tests.

import {
  LANGUAGE_LABEL,
  DETAILS_CONCURRENCY,
  RATINGS_DAILY_CAP,
  RATINGS_MAX_PER_REFRESH,
  NEW_WINDOW_DAYS,
} from './config.js';
import {
  ApiError,
  getIndiaProviders,
  pickDefaultProviders,
  discoverLatest,
  getMovieDetails,
  indiaStreamingProviders,
  imageBase,
  isoDate,
} from './tmdb.js';
import { fetchMdblist, fetchOmdb, mergeRatings } from './ratings.js';
import { getSettings } from './store.js';

const DAY = 86400000;
const FATAL = new Set(['NETWORK', 'BAD_KEY']);

export async function mapLimit(items, limit, fn) {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      await fn(items[i], i);
    }
  });
  await Promise.all(workers);
}

function ratingsTtl(item, now) {
  const released = Date.parse(item.releaseDate || '');
  const recent = Number.isFinite(released) && now - released < 60 * DAY;
  return recent ? DAY : 7 * DAY; // new releases' ratings move fast
}

export async function refreshCatalog({ storage, fetchImpl = fetch, now = new Date(), onProgress = async () => {} }) {
  const settings = await getSettings(storage);
  if (!settings.tmdbKey) throw new ApiError('NO_KEY', 'Add your free TMDB API key in Settings to get started.');
  const nowMs = now.getTime();
  const state = await storage.get(['providersCache', 'ratingsCache', 'firstSeen', 'scopeKey', 'ratingCalls', 'trackingSince']);
  const errors = [];

  // 1. India provider list (cached for a week)
  await onProgress({ stage: 'providers' });
  let providersCache = state.providersCache;
  if (!providersCache || nowMs - providersCache.fetchedAt > 7 * DAY || providersCache.via !== settings.proxyUrl) {
    providersCache = { fetchedAt: nowMs, via: settings.proxyUrl, list: await getIndiaProviders(settings, fetchImpl) };
  }
  const all = providersCache.list;
  const selected = settings.providerIds.length
    ? all.filter((p) => settings.providerIds.includes(p.id))
    : pickDefaultProviders(all);
  if (!selected.length) throw new ApiError('NO_PROVIDERS', 'No OTT platforms selected. Pick some in Settings.');
  const providerIds = selected.map((p) => p.id);

  // 2. Discover newest movies per language
  await onProgress({ stage: 'discover' });
  const pages = Math.max(1, Math.ceil(settings.moviesPerLanguage / 20));
  const found = new Map();
  for (const lang of settings.languages) {
    for (let page = 1; page <= pages; page++) {
      let data;
      try {
        data = await discoverLatest(settings, { lang, providerIds, page, now }, fetchImpl);
      } catch (err) {
        if (FATAL.has(err.code)) throw err;
        errors.push(`${LANGUAGE_LABEL[lang] || lang}: ${err.message}`);
        break;
      }
      for (const m of data.results || []) {
        if (!found.has(m.id) && LANGUAGE_LABEL[m.original_language]) found.set(m.id, m);
      }
      if (page >= (data.total_pages || 1)) break;
    }
  }

  // 3. Details (providers in India, IMDb ID, runtime, genres)
  const movies = [...found.values()];
  const details = new Map();
  let done = 0;
  await onProgress({ stage: 'details', done, total: movies.length });
  await mapLimit(movies, DETAILS_CONCURRENCY, async (m) => {
    try {
      details.set(m.id, await getMovieDetails(settings, m.id, fetchImpl));
    } catch (err) {
      if (FATAL.has(err.code)) throw err;
      errors.push(`${m.title}: ${err.message}`);
    }
    done++;
    if (done % 10 === 0 || done === movies.length) await onProgress({ stage: 'details', done, total: movies.length });
  });

  // 4. Build items
  const items = movies.map((m) => {
    const d = details.get(m.id);
    const { link, providers } = indiaStreamingProviders(d);
    const releaseDate = d?.release_date || m.release_date || '';
    return {
      id: m.id,
      title: d?.title || m.title,
      originalTitle: d?.original_title || m.original_title || '',
      lang: m.original_language,
      releaseDate,
      year: releaseDate.slice(0, 4),
      overview: d?.overview || m.overview || '',
      poster: d?.poster_path || m.poster_path || '',
      runtime: d?.runtime || null,
      genres: (d?.genres || []).map((g) => g.name).slice(0, 3),
      imdbId: d?.external_ids?.imdb_id || d?.imdb_id || '',
      providers,
      watchLink: link || `https://www.themoviedb.org/movie/${m.id}/watch?locale=IN`,
      tmdbUrl: `https://www.themoviedb.org/movie/${m.id}`,
      tmdbVote: { value: d?.vote_average ?? m.vote_average ?? 0, votes: d?.vote_count ?? m.vote_count ?? 0 },
    };
  });

  // 5. Ratings (cached; capped per refresh and per day to stay inside free tiers)
  const ratingsCache = state.ratingsCache || {};
  const today = isoDate(now);
  const calls = state.ratingCalls?.date === today ? { ...state.ratingCalls } : { date: today, omdb: 0, mdblist: 0 };
  const off = { mdblist: !settings.mdblistKey, omdb: !settings.omdbKey };
  const noteOnce = new Set();
  const note = (msg) => {
    if (!noteOnce.has(msg)) {
      noteOnce.add(msg);
      errors.push(msg);
    }
  };

  if (!off.mdblist || !off.omdb) {
    const due = items
      .filter((it) => {
        const c = ratingsCache[it.id];
        return !c || nowMs - c.fetchedAt > ratingsTtl(it, nowMs);
      })
      .sort((a, b) => (b.releaseDate || '').localeCompare(a.releaseDate || ''))
      .slice(0, RATINGS_MAX_PER_REFRESH);

    let rdone = 0;
    await onProgress({ stage: 'ratings', done: 0, total: due.length });
    await mapLimit(due, 3, async (it) => {
      let mdblist = null;
      let omdb = null;
      let tried = false;
      let hardFail = false; // key, quota or network problem: don't cache, retry next time
      if (!off.mdblist && calls.mdblist < RATINGS_DAILY_CAP) {
        tried = true;
        calls.mdblist++;
        try {
          mdblist = await fetchMdblist(settings.mdblistKey, it.id, fetchImpl);
        } catch (err) {
          if (['BAD_KEY', 'QUOTA', 'NETWORK'].includes(err.code)) {
            off.mdblist = true;
            hardFail = true;
            note(err.message);
          }
        }
      }
      if (!mdblist && !off.omdb && it.imdbId && calls.omdb < RATINGS_DAILY_CAP) {
        tried = true;
        calls.omdb++;
        try {
          omdb = await fetchOmdb(settings.omdbKey, it.imdbId, fetchImpl);
          hardFail = false;
        } catch (err) {
          if (['BAD_KEY', 'QUOTA', 'NETWORK'].includes(err.code)) {
            off.omdb = true;
            hardFail = true;
            note(err.message);
          }
        }
      }
      if (tried && !hardFail) ratingsCache[it.id] = { fetchedAt: nowMs, mdblist, omdb };
      rdone++;
      if (rdone % 10 === 0 || rdone === due.length) await onProgress({ stage: 'ratings', done: rdone, total: due.length });
    });
  }

  for (const it of items) {
    const c = ratingsCache[it.id];
    it.ratings = mergeRatings({ tmdb: it.tmdbVote, mdblist: c?.mdblist, omdb: c?.omdb });
  }

  // 6. "First seen" tracking: the date this extension first saw a title on your OTTs.
  // A first run, or a change of languages/OTTs, records a baseline so old titles are not marked NEW.
  const scopeKey = JSON.stringify([[...settings.languages].sort(), [...providerIds].sort((a, b) => a - b)]);
  const baselineRun = state.scopeKey !== scopeKey;
  const firstSeen = state.firstSeen || {};
  const nowIso = now.toISOString();
  const current = new Set(items.map((it) => String(it.id)));
  for (const it of items) {
    let fs = firstSeen[it.id];
    if (!fs) fs = firstSeen[it.id] = { at: nowIso, baseline: baselineRun };
    it.firstSeenAt = fs.at;
    it.isNew = !fs.baseline && nowMs - Date.parse(fs.at) < NEW_WINDOW_DAYS * DAY;
  }
  for (const [id, fs] of Object.entries(firstSeen)) {
    if (!current.has(id) && nowMs - Date.parse(fs.at) > 180 * DAY) delete firstSeen[id];
  }
  for (const id of Object.keys(ratingsCache)) {
    if (!current.has(id) && nowMs - ratingsCache[id].fetchedAt > 30 * DAY) delete ratingsCache[id];
  }

  const catalog = {
    updatedAt: nowMs,
    trackingSince: state.trackingSince || nowIso,
    imageBase: imageBase(settings),
    languages: settings.languages,
    providers: selected,
    items,
    errors,
    ratingsEnabled: Boolean(settings.mdblistKey || settings.omdbKey),
  };
  await storage.set({
    catalog,
    providersCache,
    ratingsCache,
    firstSeen,
    scopeKey,
    ratingCalls: calls,
    trackingSince: catalog.trackingSince,
  });
  return { count: items.length, newCount: items.filter((i) => i.isNew).length, errors };
}
