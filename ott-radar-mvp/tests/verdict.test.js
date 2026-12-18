import { test } from 'node:test';
import assert from 'node:assert/strict';

import { verdict, radarScore, sortItems, sortNote, filterItems, audienceScore } from '../extension/src/lib/view.js';

const movie = (id, { imdb, tmdb, rt, mc, rtAud, release = '2026-12-01', seen = '2026-12-18T05:00:00Z' } = {}) => ({
  id,
  title: `Movie ${id}`,
  originalTitle: '',
  lang: 'te',
  releaseDate: release,
  firstSeenAt: seen,
  providers: [{ id: 8 }],
  ratings: {
    audience: {
      imdb: imdb ? { value: imdb[0], votes: imdb[1] } : null,
      tmdb: tmdb ? { value: tmdb[0], votes: tmdb[1] } : null,
      rtAudience: rtAud ? { value: rtAud } : null,
      letterboxd: null,
    },
    critics: { rt: rt ? { value: rt } : null, metacritic: mc ? { value: mc } : null },
  },
});

test('labels follow the ratings', () => {
  const cases = [
    [movie(1, { imdb: [8.4, 91000], rt: 91, mc: 74 }), 'must'],
    [movie(2, { imdb: [7.9, 12345] }), 'must'],
    [movie(3, { imdb: [7.1, 15400] }), 'try'],
    [movie(4, { imdb: [6.2, 4300] }), 'timepass'],
    [movie(5, { imdb: [5.4, 8800] }), 'skip'],
    [movie(6, { imdb: [6.9, 22000], rt: 64, mc: 58 }), 'timepass'], // critics pull it down
    [movie(7, { rt: 95 }), 'must'], // critics only
    [movie(8, { tmdb: [6.5, 5] }), 'unknown'], // too few votes
    [movie(9, {}), 'unknown'],
  ];
  for (const [m, expected] of cases) assert.equal(verdict(m).id, expected, `movie ${m.id}: score ${radarScore(m)}`);
});

test('a few fan votes cannot make a "Must watch"', () => {
  const hyped = movie(1, { imdb: [9.4, 120] });
  const proven = movie(2, { imdb: [9.4, 40000] });
  assert.notEqual(verdict(hyped).id, 'must');
  assert.equal(verdict(proven).id, 'must');
  assert.match(verdict(hyped).why, /IMDb 9\.4 from 120 votes \(early\)/);
});

test('"Best first" puts labels in order: Must watch, Worth a try, Timepass, Skip, Too early', () => {
  const items = [movie(5, { imdb: [5.4, 8800] }), movie(9), movie(3, { imdb: [7.1, 15400] }), movie(2, { imdb: [7.9, 12345] }), movie(4, { imdb: [6.2, 4300] })];
  assert.deepEqual(sortItems(items, 'best').map((m) => verdict(m).id), ['must', 'try', 'timepass', 'skip', 'unknown']);
});

test('every sort changes the order when the data allows it', () => {
  const items = [
    movie(1, { imdb: [6.0, 900], release: '2026-12-10', seen: '2026-12-01T00:00:00Z' }),
    movie(2, { imdb: [8.2, 5000], rt: 60, release: '2026-12-05', seen: '2026-12-17T00:00:00Z' }),
    movie(3, { imdb: [7.0, 3000], rt: 92, release: '2026-11-20', seen: '2026-12-10T00:00:00Z' }),
  ];
  const order = (mode) => sortItems(items, mode).map((m) => m.id).join('');
  assert.equal(order('release'), '123');
  assert.equal(order('added'), '231');
  assert.equal(order('audience'), '231');
  assert.equal(order('critics'), '321');
  assert.equal(order('best'), '321');
  for (const mode of ['release', 'added', 'audience', 'best']) assert.equal(sortNote(items, mode), '');
  assert.match(sortNote(items, 'critics'), /^2 of 3 movies have a critic score/);
});

test('when a sort cannot separate the movies, the panel says why', () => {
  const firstDay = [movie(1, { tmdb: [7, 3] }), movie(2, { tmdb: [6, 2] })];
  assert.match(sortNote(firstDay, 'added'), /same day/);
  assert.match(sortNote(firstDay, 'critics', { ratingsEnabled: false }), /None of these movies has a critic score yet.*Add an MDBList or OMDb key/);
  assert.match(sortNote(firstDay, 'best'), /None of these movies has enough ratings yet/);
  const mixed = [movie(1, { tmdb: [7, 30] }), movie(2, { tmdb: [6, 2] }), movie(3)];
  assert.equal(sortNote(mixed, 'audience'), '1 of 3 movies have enough ratings to rank; the rest follow in release order.');
  assert.equal(sortNote(mixed, 'release'), '');
});

test('TMDB-only ratings with 10+ votes still rank in "Audience rating"', () => {
  assert.equal(audienceScore(movie(1, { tmdb: [7.5, 12] })), 75);
  assert.equal(audienceScore(movie(1, { tmdb: [7.5, 4] })), null);
});

test('label filter keeps only the chosen labels', () => {
  const items = [movie(2, { imdb: [7.9, 12345] }), movie(3, { imdb: [7.1, 15400] }), movie(5, { imdb: [5.4, 8800] }), movie(9)];
  assert.deepEqual(filterItems(items, { verdicts: ['must', 'try'] }).map((m) => m.id), [2, 3]);
  assert.deepEqual(filterItems(items, { verdicts: ['must', 'try', 'timepass', 'unknown'] }).map((m) => m.id), [2, 3, 9]);
});
