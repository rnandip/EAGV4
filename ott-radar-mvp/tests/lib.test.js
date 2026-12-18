import { test } from 'node:test';
import assert from 'node:assert/strict';

import { authFor, pickDefaultProviders, indiaStreamingProviders } from '../extension/src/lib/tmdb.js';
import { parseOmdb, parseMdblist, mergeRatings } from '../extension/src/lib/ratings.js';
import { filterItems, sortItems, audienceScore, criticScore, formatVotes, formatRuntime, isEarlyRating } from '../extension/src/lib/view.js';

test('TMDB auth: v3 key goes in the query, v4 token in a Bearer header', () => {
  assert.deepEqual(authFor(' abc123 '), { headers: {}, params: { api_key: 'abc123' } });
  assert.deepEqual(authFor('eyJhbGciOi.x.y'), { headers: { Authorization: 'Bearer eyJhbGciOi.x.y' }, params: {} });
});

test('recommended OTTs: major Indian platforms, no rental stores or ad tiers', () => {
  const list = [
    'Netflix', 'Amazon Prime Video', 'JioHotstar', 'Zee5', 'Sony Liv', 'aha', 'Sun Nxt', 'ETV Win',
    'Apple TV Plus', 'Amazon MX Player', 'Lionsgate Play', 'Amazon Video', 'Netflix basic with Ads', 'MUBI', 'Hoichoi',
    'Lionsgate Play Amazon Channel',
  ].map((name, i) => ({ id: i + 1, name }));
  const picked = pickDefaultProviders(list).map((p) => p.name);
  assert.deepEqual(picked, [
    'Netflix', 'Amazon Prime Video', 'JioHotstar', 'Zee5', 'Sony Liv', 'aha', 'Sun Nxt', 'ETV Win',
    'Apple TV Plus', 'Amazon MX Player', 'Lionsgate Play',
  ]);
});

test('India streaming providers ignore rent/buy and other countries', () => {
  const d = {
    'watch/providers': {
      results: {
        IN: {
          link: 'L',
          flatrate: [{ provider_id: 8, provider_name: 'Netflix', logo_path: '/n', display_priority: 2 }],
          ads: [{ provider_id: 8, provider_name: 'Netflix', logo_path: '/n', display_priority: 2 }, { provider_id: 9, provider_name: 'Free', display_priority: 1 }],
          rent: [{ provider_id: 10, provider_name: 'Amazon Video' }],
        },
        US: { flatrate: [{ provider_id: 15, provider_name: 'Hulu' }] },
      },
    },
  };
  const r = indiaStreamingProviders(d);
  assert.equal(r.link, 'L');
  assert.deepEqual(r.providers.map((p) => p.id), [9, 8]);
  assert.deepEqual(indiaStreamingProviders({}), { link: '', providers: [] });
});

test('OMDb parsing', () => {
  const r = parseOmdb({
    imdbRating: '7.4',
    imdbVotes: '1,234',
    Metascore: 'N/A',
    Ratings: [{ Source: 'Rotten Tomatoes', Value: '91%' }],
  });
  assert.deepEqual(r, { imdb: { value: 7.4, votes: 1234 }, rt: { value: 91 }, metacritic: null });
  assert.deepEqual(parseOmdb({ imdbRating: 'N/A', Ratings: [] }), { imdb: null, rt: null, metacritic: null });
});

test('MDBList parsing treats null/0 as "no rating"', () => {
  const r = parseMdblist({
    ratings: [
      { source: 'imdb', value: 8.2, votes: 5000 },
      { source: 'tomatoes', value: 0, votes: 0 },
      { source: 'popcorn', value: 76 },
      { source: 'metacritic', value: null },
    ],
  });
  assert.deepEqual(r, { imdb: { value: 8.2, votes: 5000 }, rt: null, rtAudience: { value: 76 }, metacritic: null, letterboxd: null });
});

test('merge keeps critics and audience apart and prefers MDBList over OMDb', () => {
  const r = mergeRatings({
    tmdb: { value: 7.25, votes: 40 },
    mdblist: { imdb: { value: 8, votes: 900 }, rt: null, rtAudience: { value: 80 }, metacritic: null, letterboxd: null },
    omdb: { imdb: { value: 7, votes: 10 }, rt: { value: 60 }, metacritic: { value: 55 } },
  });
  assert.deepEqual(r.audience.imdb, { value: 8, votes: 900 });
  assert.deepEqual(r.audience.tmdb, { value: 7.3, votes: 40 });
  assert.deepEqual(r.critics, { rt: { value: 60 }, metacritic: { value: 55 } });
  assert.deepEqual(r.sources, ['tmdb', 'mdblist', 'omdb']);
  assert.equal(mergeRatings({ tmdb: { value: 0, votes: 0 } }).audience.tmdb, null);
});

const items = [
  { id: 1, title: 'Alpha', originalTitle: 'అల్ఫా', lang: 'te', releaseDate: '2026-12-01', providers: [{ id: 8 }], isNew: true, firstSeenAt: '2026-12-10T00:00:00Z', ratings: { audience: { imdb: { value: 6.1, votes: 300 } }, critics: {} } },
  { id: 2, title: 'Bravo', originalTitle: 'Bravo', lang: 'en', releaseDate: '2026-12-08', providers: [{ id: 119 }], isNew: false, firstSeenAt: '2026-12-01T00:00:00Z', ratings: { audience: { imdb: { value: 8.4, votes: 90000 } }, critics: { rt: { value: 95 } } } },
  { id: 3, title: 'Charlie', originalTitle: 'चार्ली', lang: 'hi', releaseDate: '2026-11-20', providers: [{ id: 8 }, { id: 2336 }], isNew: false, firstSeenAt: '2026-12-01T00:00:00Z', ratings: { audience: {}, critics: { metacritic: { value: 70 } } } },
];

test('filters: language, OTT, new-only and search (also matches original-script titles)', () => {
  assert.deepEqual(filterItems(items, { lang: 'te' }).map((i) => i.id), [1]);
  assert.deepEqual(filterItems(items, { providers: [8] }).map((i) => i.id), [1, 3]);
  assert.deepEqual(filterItems(items, { newOnly: true }).map((i) => i.id), [1]);
  assert.deepEqual(filterItems(items, { query: 'चार्ली' }).map((i) => i.id), [3]);
  assert.equal(filterItems(items).length, 3);
});

test('sorting by release, added, audience and critics', () => {
  assert.deepEqual(sortItems(items, 'release').map((i) => i.id), [2, 1, 3]);
  assert.deepEqual(sortItems(items, 'added').map((i) => i.id), [1, 2, 3]);
  assert.deepEqual(sortItems(items, 'audience').map((i) => i.id), [2, 1, 3]); // no score sorts last
  assert.deepEqual(sortItems(items, 'critics').map((i) => i.id), [2, 3, 1]);
  assert.equal(audienceScore(items[2]), null);
  assert.equal(criticScore(items[2]), 70);
});

test('formatting helpers', () => {
  assert.equal(formatVotes(950), '950');
  assert.equal(formatVotes(12345), '12.3k');
  assert.equal(formatVotes(2000000), '2M');
  assert.equal(formatRuntime(148), '2h 28m');
  assert.equal(formatRuntime(0), '');
  assert.equal(isEarlyRating(items[0]), true);
  assert.equal(isEarlyRating(items[1]), false);
});
