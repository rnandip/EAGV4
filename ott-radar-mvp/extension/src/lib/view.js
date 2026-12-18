// Pure helpers for filtering, sorting, verdict labels and formatting, shared by the side panel and the tests.

import { EARLY_VOTES_THRESHOLD, VERDICTS, VERDICT_RULES as R } from './config.js';

export function filterItems(items, { lang = 'all', providers = [], newOnly = false, query = '', verdicts = [] } = {}) {
  const q = query.trim().toLowerCase();
  return items.filter((it) => {
    if (lang !== 'all' && it.lang !== lang) return false;
    if (providers.length && !it.providers.some((p) => providers.includes(p.id))) return false;
    if (newOnly && !it.isNew) return false;
    if (verdicts.length && !verdicts.includes(verdict(it).id)) return false;
    if (q && !`${it.title} ${it.originalTitle}`.toLowerCase().includes(q)) return false;
    return true;
  });
}

// ---------- scores ----------

/**
 * The audience rating to trust most, on a 0-100 scale:
 * IMDb first, then Rotten Tomatoes audience, then TMDB users. Needs a minimum number of votes.
 */
export function audienceSignal(it, minTmdbVotes = R.tmdbMinVotes) {
  const a = it.ratings?.audience || {};
  if (a.imdb && (a.imdb.votes ?? 0) >= R.imdbMinVotes) {
    return { source: 'IMDb', score: a.imdb.value * 10, votes: a.imdb.votes, weight: R.imdbPriorWeight };
  }
  if (a.rtAudience) return { source: 'RT audience', score: a.rtAudience.value, votes: null, weight: 0 };
  if (a.tmdb && a.tmdb.votes >= minTmdbVotes) {
    return { source: 'TMDB', score: a.tmdb.value * 10, votes: a.tmdb.votes, weight: R.tmdbPriorWeight };
  }
  return null;
}

/** Audience score as shown on the card (no adjustment), for the "Audience rating" sort. */
export function audienceScore(it) {
  return audienceSignal(it, R.tmdbMinVotesForSort)?.score ?? null;
}

/** Critic score on a 0-100 scale: average of Rotten Tomatoes and Metacritic, whichever exist. */
export function criticScore(it) {
  const c = it.ratings?.critics || {};
  const vals = [c.rt?.value, c.metacritic?.value].filter((v) => typeof v === 'number');
  return vals.length ? vals.reduce((s, v) => s + v, 0) / vals.length : null;
}

/**
 * One 0-100 score behind the verdict label.
 * Audience counts 60% and critics 40% when both exist. Ratings with few votes are pulled
 * toward an average film, so a 9/10 from a handful of fans doesn't become "Must watch".
 */
export function radarScore(it) {
  const a = audienceSignal(it);
  const c = criticScore(it);
  let aud = null;
  if (a) {
    aud = a.weight && a.votes !== null ? (a.votes * a.score + a.weight * R.prior) / (a.votes + a.weight) : a.score;
  }
  if (aud === null && c === null) return null;
  const score = aud !== null && c !== null ? R.audienceShare * aud + (1 - R.audienceShare) * c : aud ?? c;
  return Math.round(score * 10) / 10;
}

/** The label for a movie, plus the reasons behind it (for the tooltip). */
export function verdict(it) {
  const score = radarScore(it);
  if (score === null) {
    return { id: 'unknown', label: 'Too early to tell', score: null, why: 'Not enough ratings yet.' };
  }
  const v = VERDICTS.find((x) => score >= x.min) || VERDICTS[VERDICTS.length - 1];
  return { id: v.id, label: v.label, score, why: verdictReasons(it) };
}

function verdictReasons(it) {
  const parts = [];
  const a = audienceSignal(it);
  const c = it.ratings?.critics || {};
  if (a?.source === 'IMDb') {
    parts.push(`IMDb ${(a.score / 10).toFixed(1)} from ${a.votes.toLocaleString('en-IN')} votes${a.votes < EARLY_VOTES_THRESHOLD ? ' (early)' : ''}`);
  } else if (a?.source === 'RT audience') {
    parts.push(`Rotten Tomatoes audience ${a.score}%`);
  } else if (a?.source === 'TMDB') {
    parts.push(`TMDB users ${(a.score / 10).toFixed(1)} from ${a.votes} votes`);
  }
  if (c.rt) parts.push(`Rotten Tomatoes critics ${c.rt.value}%`);
  if (c.metacritic) parts.push(`Metacritic ${c.metacritic.value}`);
  return parts.join(' · ');
}

// ---------- sorting ----------

const byNullableDesc = (fa) => (a, b) => {
  const x = fa(a);
  const y = fa(b);
  if (x === null && y === null) return 0;
  if (x === null) return 1;
  if (y === null) return -1;
  return y - x;
};

const byRelease = (a, b) => (b.releaseDate || '').localeCompare(a.releaseDate || '') || a.title.localeCompare(b.title);

export const SORTS = {
  release: { label: 'Newest release', fn: byRelease },
  added: {
    label: 'Recently added to OTT',
    fn: (a, b) => (b.firstSeenAt || '').localeCompare(a.firstSeenAt || '') || byRelease(a, b),
  },
  best: { label: 'Best first (label)', fn: (a, b) => byNullableDesc(radarScore)(a, b) || byRelease(a, b) },
  audience: { label: 'Audience rating', fn: (a, b) => byNullableDesc(audienceScore)(a, b) || byRelease(a, b) },
  critics: { label: 'Critic rating', fn: (a, b) => byNullableDesc(criticScore)(a, b) || byRelease(a, b) },
};

export function sortItems(items, mode = 'release') {
  return [...items].sort((SORTS[mode] || SORTS.release).fn);
}

/**
 * When a sort can't tell the movies apart, say why, so it doesn't look broken.
 * Returns '' when the sort works normally.
 */
export function sortNote(items, mode, { ratingsEnabled = true } = {}) {
  if (!items.length || mode === 'release') return '';
  const keyHint = ratingsEnabled ? '' : ' Add an MDBList or OMDb key in Settings to get IMDb and critic scores.';

  if (mode === 'added') {
    const days = new Set(items.map((i) => (i.firstSeenAt || '').slice(0, 10)));
    return days.size <= 1
      ? 'All of these were first seen on the same day, so for now this is the same as "Newest release". From the next refreshes, titles that newly arrive on your OTTs will move to the top.'
      : '';
  }
  const scoreFn = { best: radarScore, audience: audienceScore, critics: criticScore }[mode];
  if (!scoreFn) return '';
  const rated = items.filter((i) => scoreFn(i) !== null).length;
  if (rated === items.length) return '';
  const what = mode === 'critics' ? 'a critic score' : 'enough ratings';
  if (rated === 0) {
    const why = mode === 'critics' ? ' Critics rarely review new Telugu and Hindi films.' : ' New releases collect ratings over their first weeks.';
    return `None of these movies has ${what} yet, so they stay in release order.${why}${keyHint}`;
  }
  return `${rated} of ${items.length} movies have ${what} to rank; the rest follow in release order.${keyHint}`;
}

export function isEarlyRating(it) {
  const a = it.ratings?.audience || {};
  if (a.imdb) return (a.imdb.votes ?? 0) < EARLY_VOTES_THRESHOLD;
  return true;
}

// ---------- formatting ----------

export function formatVotes(n) {
  if (n === null || n === undefined) return '';
  if (n >= 1e6) return `${(n / 1e6).toFixed(1).replace(/\.0$/, '')}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1).replace(/\.0$/, '')}k`;
  return String(n);
}

export function formatRuntime(min) {
  if (!min) return '';
  const h = Math.floor(min / 60);
  const m = min % 60;
  return h ? `${h}h ${m}m` : `${m}m`;
}

export function formatDate(iso) {
  if (!iso) return '';
  const d = new Date(`${iso.slice(0, 10)}T00:00:00Z`);
  return d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
}

export function timeAgo(ms, now = Date.now()) {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}
