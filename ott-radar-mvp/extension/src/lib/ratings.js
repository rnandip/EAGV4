// Ratings from OMDb and MDBList, merged into one shape that keeps critics and audience apart.
//
// Normalised shape (any field may be null):
// {
//   audience: { imdb: {value, votes}, tmdb: {value, votes}, rtAudience: {value}, letterboxd: {value} },
//   critics:  { rt: {value}, metacritic: {value} },
//   sources:  ['tmdb', 'mdblist', 'omdb']
// }

import { ApiError } from './tmdb.js';

const num = (v) => {
  if (v === null || v === undefined) return null;
  const n = typeof v === 'number' ? v : parseFloat(String(v).replace(/[,%]/g, ''));
  return Number.isFinite(n) ? n : null;
};

async function getJson(url, fetchImpl, label) {
  let res;
  try {
    res = await fetchImpl(url, { headers: { Accept: 'application/json' } });
  } catch (err) {
    throw new ApiError('NETWORK', `Could not reach ${label}.`, String(err));
  }
  if (res.status === 401 || res.status === 403) throw new ApiError('BAD_KEY', `${label} rejected the API key.`);
  if (res.status === 429) throw new ApiError('QUOTA', `${label} daily limit reached.`);
  if (res.status === 404) throw new ApiError('NOT_FOUND', `${label}: title not found.`);
  if (!res.ok) throw new ApiError('HTTP', `${label} returned HTTP ${res.status}.`);
  return res.json();
}

// ---------- OMDb ----------

export async function fetchOmdb(key, imdbId, fetchImpl = fetch) {
  const url = `https://www.omdbapi.com/?i=${encodeURIComponent(imdbId)}&apikey=${encodeURIComponent(key)}&type=movie`;
  const data = await getJson(url, fetchImpl, 'OMDb');
  if (data.Response === 'False') {
    const msg = String(data.Error || '');
    if (/invalid api key|no api key/i.test(msg)) throw new ApiError('BAD_KEY', 'OMDb rejected the API key.');
    if (/limit/i.test(msg)) throw new ApiError('QUOTA', 'OMDb daily limit reached.');
    throw new ApiError('NOT_FOUND', `OMDb: ${msg || 'not found'}`);
  }
  return parseOmdb(data);
}

export function parseOmdb(data) {
  const rt = (data.Ratings || []).find((r) => r.Source === 'Rotten Tomatoes');
  const imdbValue = num(data.imdbRating);
  return {
    imdb: imdbValue !== null ? { value: imdbValue, votes: num(data.imdbVotes) } : null,
    rt: rt ? { value: num(rt.Value) } : null,
    metacritic: num(data.Metascore) !== null ? { value: num(data.Metascore) } : null,
  };
}

// ---------- MDBList ----------

export async function fetchMdblist(key, tmdbId, fetchImpl = fetch) {
  const k = encodeURIComponent(key);
  // Current API first; fall back to the older endpoint if it is not available.
  try {
    const data = await getJson(`https://api.mdblist.com/tmdb/movie/${tmdbId}?apikey=${k}`, fetchImpl, 'MDBList');
    if (Array.isArray(data?.ratings)) return parseMdblist(data);
  } catch (err) {
    if (err.code === 'BAD_KEY' || err.code === 'QUOTA') throw err;
  }
  const legacy = await getJson(`https://mdblist.com/api/?apikey=${k}&tm=${tmdbId}&m=movie`, fetchImpl, 'MDBList');
  if (legacy?.response === false && legacy?.error) {
    const msg = String(legacy.error);
    if (/api ?key/i.test(msg)) throw new ApiError('BAD_KEY', 'MDBList rejected the API key.');
    if (/limit/i.test(msg)) throw new ApiError('QUOTA', 'MDBList daily limit reached.');
    throw new ApiError('NOT_FOUND', `MDBList: ${msg}`);
  }
  return parseMdblist(legacy);
}

export function parseMdblist(data) {
  const by = {};
  for (const r of data?.ratings || []) {
    const value = num(r.value);
    if (value === null || value === 0) continue; // MDBList uses null/0 for "no rating yet"
    by[r.source] = { value, votes: num(r.votes) };
  }
  return {
    imdb: by.imdb ? { value: by.imdb.value, votes: by.imdb.votes } : null,
    rt: by.tomatoes ? { value: by.tomatoes.value } : null,
    rtAudience: by.popcorn ? { value: by.popcorn.value } : null,
    metacritic: by.metacritic ? { value: by.metacritic.value } : null,
    letterboxd: by.letterboxd ? { value: by.letterboxd.value } : null,
  };
}

// ---------- Merge ----------

export function mergeRatings({ tmdb, mdblist, omdb }) {
  const pick = (...vals) => vals.find((v) => v) || null;
  const sources = ['tmdb'];
  if (mdblist) sources.push('mdblist');
  if (omdb) sources.push('omdb');
  return {
    audience: {
      imdb: pick(mdblist?.imdb, omdb?.imdb),
      tmdb: tmdb && tmdb.votes > 0 ? { value: Math.round(tmdb.value * 10) / 10, votes: tmdb.votes } : null,
      rtAudience: pick(mdblist?.rtAudience),
      letterboxd: pick(mdblist?.letterboxd),
    },
    critics: {
      rt: pick(mdblist?.rt, omdb?.rt),
      metacritic: pick(mdblist?.metacritic, omdb?.metacritic),
    },
    sources,
  };
}
