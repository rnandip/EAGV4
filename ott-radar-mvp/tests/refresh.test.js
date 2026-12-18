import { test } from 'node:test';
import assert from 'node:assert/strict';

import { refreshCatalog } from '../extension/src/lib/refresh.js';
import { memoryStorage } from '../extension/src/lib/store.js';
import { fakeApis, makeMovies } from './fake-apis.js';

const NOW = new Date('2026-12-18T05:00:00Z');
const later = (hours) => new Date(NOW.getTime() + hours * 3600000);

function setup(settings = {}, apiOpts = {}) {
  const storage = memoryStorage({ settings: { tmdbKey: 'testkey', mdblistKey: 'mdbkey', ...settings } });
  const api = fakeApis(apiOpts);
  return { storage, api };
}

test('first refresh: Telugu, Hindi and English movies on the recommended OTTs, with ratings', async () => {
  const { storage, api } = setup();
  const progress = [];
  const res = await refreshCatalog({ storage, fetchImpl: api.fetchImpl, now: NOW, onProgress: async (p) => progress.push(p.stage) });

  assert.equal(res.count, 8);
  assert.equal(res.newCount, 0, 'first run is a baseline, nothing is NEW');
  assert.deepEqual(res.errors, []);

  const { catalog } = await storage.get('catalog');
  const byId = Object.fromEntries(catalog.items.map((i) => [i.id, i]));
  assert.deepEqual(new Set(catalog.items.map((i) => i.lang)), new Set(['te', 'hi', 'en']));

  // Recommended platforms: no rental store, no ad tier, no MUBI
  assert.deepEqual(catalog.providers.map((p) => p.id), [8, 119, 2336, 232, 237, 532, 309]);

  // Providers come from the India block only, rent/buy left out
  assert.deepEqual(byId[1001].providers.map((p) => p.name), ['Amazon Prime Video', 'aha']);
  assert.equal(byId[1001].watchLink, 'https://www.themoviedb.org/movie/1001/watch?locale=IN');
  assert.equal(byId[1001].runtime, 142);
  assert.equal(byId[1001].imdbId, 'tt9000001');

  // Ratings: MDBList for everyone; critics only where they exist
  assert.deepEqual(byId[3001].ratings.critics, { rt: { value: 91 }, metacritic: { value: 74 } });
  assert.deepEqual(byId[3001].ratings.audience.rtAudience, { value: 85 });
  assert.deepEqual(byId[1001].ratings.critics, { rt: null, metacritic: null });
  assert.deepEqual(byId[1001].ratings.audience.imdb, { value: 7.9, votes: 12345 });

  // Discover asked TMDB the right question
  const discover = api.requests.filter((u) => u.includes('/discover/movie')).map((u) => new URL(u).searchParams);
  assert.equal(discover.length, 3);
  for (const p of discover) {
    assert.equal(p.get('watch_region'), 'IN');
    assert.equal(p.get('with_watch_monetization_types'), 'flatrate|free|ads');
    assert.equal(p.get('sort_by'), 'primary_release_date.desc');
    assert.equal(p.get('primary_release_date.lte'), '2026-12-18');
    assert.equal(p.get('primary_release_date.gte'), '2026-06-21');
  }
  assert.deepEqual(discover.map((p) => p.get('with_original_language')), ['te', 'hi', 'en']);

  assert.ok(progress.includes('details') && progress.includes('ratings'));
  const { ratingCalls } = await storage.get('ratingCalls');
  assert.equal(ratingCalls.mdblist, 8);
});

test('second refresh: a newly added title is NEW; cached ratings are not fetched again', async () => {
  const { storage, api } = setup();
  await refreshCatalog({ storage, fetchImpl: api.fetchImpl, now: NOW });

  const movies = makeMovies();
  movies.push({ id: 1004, lang: 'te', title: 'Vennela Rathri', release: '2026-12-17', providers: [8], imdb: 'tt9000009' });
  const api2 = fakeApis({ movies });
  const res = await refreshCatalog({ storage, fetchImpl: api2.fetchImpl, now: later(6) });

  assert.equal(res.count, 9);
  assert.equal(res.newCount, 1);
  const { catalog } = await storage.get('catalog');
  assert.deepEqual(catalog.items.filter((i) => i.isNew).map((i) => i.id), [1004]);
  // Only the new title needed a ratings lookup (others are cached for 24 h or more)
  assert.deepEqual(api2.requests.filter((u) => u.includes('mdblist')).map((u) => new URL(u).pathname), ['/tmdb/movie/1004']);

  // NEW wears off after 14 days
  const res3 = await refreshCatalog({ storage, fetchImpl: fakeApis({ movies }).fetchImpl, now: later(24 * 15) });
  assert.equal(res3.newCount, 0);
});

test('changing languages re-baselines, so old titles in the new language are not NEW', async () => {
  const { storage, api } = setup({ languages: ['te'] });
  await refreshCatalog({ storage, fetchImpl: api.fetchImpl, now: NOW });
  const s = (await storage.get('settings')).settings;
  await storage.set({ settings: { ...s, languages: ['te', 'hi'] } });
  const res = await refreshCatalog({ storage, fetchImpl: fakeApis().fetchImpl, now: later(1) });
  assert.equal(res.count, 6);
  assert.equal(res.newCount, 0);
});

test('MDBList falls back to its older endpoint when the new one has no entry', async () => {
  const { storage, api } = setup({}, { mdblistMissing: [2002] });
  await refreshCatalog({ storage, fetchImpl: api.fetchImpl, now: NOW });
  const { catalog } = await storage.get('catalog');
  const m = catalog.items.find((i) => i.id === 2002);
  assert.deepEqual(m.ratings.audience.imdb, { value: 6.4, votes: 230 });
  assert.ok(api.requests.some((u) => u.startsWith('https://mdblist.com/api/?') && u.includes('tm=2002')));
});

test('a rejected MDBList key is reported once and OMDb is used instead', async () => {
  const { storage, api } = setup({ omdbKey: 'omdbkey' }, { mdblistBadKey: true });
  const res = await refreshCatalog({ storage, fetchImpl: api.fetchImpl, now: NOW });
  assert.deepEqual(res.errors, ['MDBList rejected the API key.']);
  const { catalog } = await storage.get('catalog');
  const m = catalog.items.find((i) => i.id === 3001);
  assert.deepEqual(m.ratings.critics.rt, { value: 88 });
  assert.deepEqual(m.ratings.audience.imdb, { value: 8.1, votes: 2345 });
  // The title with no IMDb ID can't be looked up on OMDb, but nothing breaks
  assert.equal(catalog.items.find((i) => i.id === 2003).ratings.audience.imdb, null);
});

test('no ratings keys: still works with TMDB scores only', async () => {
  const { storage, api } = setup({ mdblistKey: '' });
  const res = await refreshCatalog({ storage, fetchImpl: api.fetchImpl, now: NOW });
  assert.equal(res.count, 8);
  assert.ok(!api.requests.some((u) => u.includes('mdblist') || u.includes('omdbapi')));
  const { catalog } = await storage.get('catalog');
  assert.equal(catalog.ratingsEnabled, false);
  assert.deepEqual(catalog.items[0].ratings.audience.tmdb, { value: 7.2, votes: 41 });
});

test('a picked OTT list narrows the results', async () => {
  const { storage, api } = setup({ providerIds: [532] });
  const res = await refreshCatalog({ storage, fetchImpl: api.fetchImpl, now: NOW });
  assert.equal(res.count, 2); // the two Telugu titles on aha
});

test('TMDB blocked by the network: a clear error that mentions the DNS/proxy fix', async () => {
  const { storage, api } = setup({}, { tmdbDown: true });
  await assert.rejects(refreshCatalog({ storage, fetchImpl: api.fetchImpl, now: NOW }), (err) => {
    assert.equal(err.code, 'NETWORK');
    assert.match(err.message, /Jio/);
    return true;
  });
});

test('missing TMDB key is reported before any request', async () => {
  const storage = memoryStorage({});
  const api = fakeApis();
  await assert.rejects(refreshCatalog({ storage, fetchImpl: api.fetchImpl, now: NOW }), { code: 'NO_KEY' });
  assert.equal(api.requests.length, 0);
});

test('proxy URL routes TMDB calls and images through the proxy', async () => {
  const storage = memoryStorage({ settings: { tmdbKey: 'testkey', proxyUrl: 'https://p.example.workers.dev/' } });
  const seen = [];
  const inner = fakeApis().fetchImpl;
  const viaProxy = async (url) => {
    seen.push(url);
    return inner(url.replace('https://p.example.workers.dev/3/', 'https://api.themoviedb.org/3/'));
  };
  await refreshCatalog({ storage, fetchImpl: viaProxy, now: NOW });
  assert.ok(seen.every((u) => u.startsWith('https://p.example.workers.dev/3/')));
  const { catalog } = await storage.get('catalog');
  assert.equal(catalog.imageBase, 'https://p.example.workers.dev/img');
});
