// TMDB client: India watch providers, discover, and movie details.
// Works with a v3 API key or a v4 read access token, directly or through your own proxy.

import {
  REGION,
  UI_LANGUAGE,
  MAJOR_OTT_PATTERNS,
  EXCLUDED_PROVIDER_PATTERNS,
  MONETIZATION_TYPES,
  TMDB_DIRECT_API,
  TMDB_DIRECT_IMG,
} from './config.js';

export class ApiError extends Error {
  constructor(code, message, detail) {
    super(message);
    this.code = code; // NETWORK | BAD_KEY | RATE_LIMIT | HTTP | QUOTA | NOT_FOUND
    this.detail = detail;
  }
}

const trimSlash = (s) => String(s || '').trim().replace(/\/+$/, '');

export function apiBase(settings) {
  return settings.proxyUrl ? `${trimSlash(settings.proxyUrl)}/3` : TMDB_DIRECT_API;
}

export function imageBase(settings) {
  return settings.proxyUrl ? `${trimSlash(settings.proxyUrl)}/img` : TMDB_DIRECT_IMG;
}

export function imageUrl(settings, path, size = 'w185') {
  return path ? `${imageBase(settings)}/${size}${path}` : '';
}

// A v4 read access token is a JWT (starts with "eyJ"); a v3 key is a 32-character hex string.
export function authFor(key) {
  const k = String(key || '').trim();
  if (k.startsWith('eyJ')) return { headers: { Authorization: `Bearer ${k}` }, params: {} };
  return { headers: {}, params: { api_key: k } };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function tmdbGet(settings, path, params = {}, fetchImpl = fetch) {
  const auth = authFor(settings.tmdbKey);
  const url = new URL(`${apiBase(settings)}${path}`);
  for (const [k, v] of Object.entries({ ...params, ...auth.params })) {
    if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
  }

  for (let attempt = 0; attempt < 3; attempt++) {
    let res;
    try {
      res = await fetchImpl(url.toString(), { headers: { Accept: 'application/json', ...auth.headers } });
    } catch (err) {
      throw new ApiError(
        'NETWORK',
        'Could not reach TMDB. Some Indian networks (Jio in particular) block it: try DNS 8.8.8.8 or 9.9.9.9, another network, or the proxy option in Settings.',
        String(err),
      );
    }
    if (res.status === 429) {
      const wait = Number(res.headers?.get?.('Retry-After')) || 2 ** attempt;
      await sleep(wait * 1000);
      continue;
    }
    if (res.status === 401) throw new ApiError('BAD_KEY', 'TMDB rejected the API key. Check it in Settings.');
    if (res.status === 404) throw new ApiError('NOT_FOUND', `TMDB: not found (${path})`);
    if (!res.ok) throw new ApiError('HTTP', `TMDB returned HTTP ${res.status} for ${path}`);
    return res.json();
  }
  throw new ApiError('RATE_LIMIT', 'TMDB is rate-limiting requests. Try again in a minute.');
}

/** All streaming providers TMDB knows for India, sorted by TMDB's display priority. */
export async function getIndiaProviders(settings, fetchImpl = fetch) {
  const data = await tmdbGet(settings, '/watch/providers/movie', { watch_region: REGION, language: UI_LANGUAGE }, fetchImpl);
  return (data.results || [])
    .map((p) => ({
      id: p.provider_id,
      name: p.provider_name,
      logo: p.logo_path || '',
      priority: p.display_priorities?.[REGION] ?? p.display_priority ?? 999,
    }))
    .sort((a, b) => a.priority - b.priority || a.name.localeCompare(b.name));
}

/** The major Indian OTTs, picked by name from TMDB's list. */
export function pickDefaultProviders(providers) {
  return providers.filter(
    (p) => MAJOR_OTT_PATTERNS.some((re) => re.test(p.name)) && !EXCLUDED_PROVIDER_PATTERNS.some((re) => re.test(p.name)),
  );
}

export function isoDate(d) {
  return new Date(d).toISOString().slice(0, 10);
}

/** Newest movies in one original language that stream in India on the given providers. */
export async function discoverLatest(settings, { lang, providerIds, page = 1, now = new Date() }, fetchImpl = fetch) {
  const from = new Date(now.getTime() - settings.lookbackDays * 86400000);
  return tmdbGet(
    settings,
    '/discover/movie',
    {
      language: UI_LANGUAGE,
      watch_region: REGION,
      with_watch_providers: providerIds.join('|'),
      with_watch_monetization_types: MONETIZATION_TYPES.join('|'),
      with_original_language: lang,
      sort_by: 'primary_release_date.desc',
      'primary_release_date.gte': isoDate(from),
      'primary_release_date.lte': isoDate(now),
      include_adult: 'false',
      include_video: 'false',
      page,
    },
    fetchImpl,
  );
}

/** Details plus India watch providers and IMDb ID, in one call. */
export async function getMovieDetails(settings, id, fetchImpl = fetch) {
  return tmdbGet(settings, `/movie/${id}`, { language: UI_LANGUAGE, append_to_response: 'watch/providers,external_ids' }, fetchImpl);
}

/** Streaming (not rent/buy) providers for India from a details response. */
export function indiaStreamingProviders(details) {
  const ind = details?.['watch/providers']?.results?.[REGION];
  if (!ind) return { link: '', providers: [] };
  const seen = new Map();
  for (const type of MONETIZATION_TYPES) {
    for (const p of ind[type] || []) {
      if (!seen.has(p.provider_id)) {
        seen.set(p.provider_id, {
          id: p.provider_id,
          name: p.provider_name,
          logo: p.logo_path || '',
          priority: p.display_priority ?? 999,
          type,
        });
      }
    }
  }
  return { link: ind.link || '', providers: [...seen.values()].sort((a, b) => a.priority - b.priority) };
}

/** Quick check used by the Settings page. */
export async function testTmdb(settings, fetchImpl = fetch) {
  await tmdbGet(settings, '/configuration', {}, fetchImpl);
  return true;
}
