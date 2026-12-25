// A fake TMDB / MDBList / OMDb used by the tests. Routes by URL and records every request.

const PROVIDERS = [
  { provider_id: 8, provider_name: 'Netflix', logo_path: '/netflix.jpg', display_priorities: { IN: 1 } },
  { provider_id: 119, provider_name: 'Amazon Prime Video', logo_path: '/prime.jpg', display_priorities: { IN: 2 } },
  { provider_id: 2336, provider_name: 'JioHotstar', logo_path: '/jiohotstar.jpg', display_priorities: { IN: 3 } },
  { provider_id: 232, provider_name: 'Zee5', logo_path: '/zee5.jpg', display_priorities: { IN: 4 } },
  { provider_id: 237, provider_name: 'Sony Liv', logo_path: '/sonyliv.jpg', display_priorities: { IN: 5 } },
  { provider_id: 532, provider_name: 'aha', logo_path: '/aha.jpg', display_priorities: { IN: 6 } },
  { provider_id: 309, provider_name: 'Sun Nxt', logo_path: '/sunnxt.jpg', display_priorities: { IN: 7 } },
  { provider_id: 10, provider_name: 'Amazon Video', logo_path: '/amazonvideo.jpg', display_priorities: { IN: 8 } },
  { provider_id: 1796, provider_name: 'Netflix basic with Ads', logo_path: '/nfads.jpg', display_priorities: { IN: 9 } },
  { provider_id: 11, provider_name: 'MUBI', logo_path: '/mubi.jpg', display_priorities: { IN: 10 } },
];

export function makeMovies() {
  // id, lang, title, release, providers (ids), imdb
  return [
    [1001, 'te', 'Kaanthi Rekha', '2026-12-05', [119, 532], 'tt9000001'],
    [1002, 'te', 'Godavari Express', '2026-11-20', [532], 'tt9000002'],
    [1003, 'te', 'Simha Garjana', '2026-10-02', [8], 'tt9000003'],
    [2001, 'hi', 'Raat Ki Rani', '2026-12-10', [8], 'tt9000004'],
    [2002, 'hi', 'Dilli Dhamaka', '2026-11-01', [2336], 'tt9000005'],
    [2003, 'hi', 'Chhota Safar', '2026-09-15', [237, 232], ''],
    [3001, 'en', 'The Quiet Harbour', '2026-12-01', [8, 119], 'tt9000007'],
    [3002, 'en', 'Northern Lights Run', '2026-10-20', [2336], 'tt9000008'],
  ].map(([id, lang, title, release, providers, imdb]) => ({ id, lang, title, release, providers, imdb }));
}

export function fakeApis({ movies = makeMovies(), mdblistMissing = [], mdblistBadKey = false, tmdbDown = false } = {}) {
  const requests = [];
  const json = (body, status = 200) => ({
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    json: async () => body,
  });

  async function fetchImpl(url) {
    requests.push(url);
    const u = new URL(url);

    if (u.hostname === 'api.themoviedb.org') {
      if (tmdbDown) throw new TypeError('Failed to fetch');
      if (!u.searchParams.get('api_key')) return json({ status_message: 'Invalid API key' }, 401);
      if (u.pathname === '/3/watch/providers/movie') return json({ results: PROVIDERS });
      if (u.pathname === '/3/discover/movie') {
        const lang = u.searchParams.get('with_original_language');
        const allowed = u.searchParams.get('with_watch_providers').split('|').map(Number);
        const page = Number(u.searchParams.get('page'));
        const list = movies
          .filter((m) => m.lang === lang && m.providers.some((p) => allowed.includes(p)))
          .sort((a, b) => b.release.localeCompare(a.release));
        const results = page === 1 ? list : [];
        return json({
          page,
          total_pages: 1,
          results: results.map((m) => ({
            id: m.id,
            title: m.title,
            original_title: m.lang === 'en' ? m.title : `${m.title} (orig)`,
            original_language: m.lang,
            release_date: m.release,
            poster_path: `/p${m.id}.jpg`,
            vote_average: 7.2,
            vote_count: 41,
          })),
        });
      }
      const detail = u.pathname.match(/^\/3\/movie\/(\d+)$/);
      if (detail) {
        const m = movies.find((x) => x.id === Number(detail[1]));
        if (!m) return json({}, 404);
        const prov = (id) => PROVIDERS.find((p) => p.provider_id === id);
        return json({
          id: m.id,
          title: m.title,
          original_title: m.lang === 'en' ? m.title : `${m.title} (orig)`,
          release_date: m.release,
          runtime: 142,
          genres: [{ id: 28, name: 'Action' }, { id: 18, name: 'Drama' }],
          poster_path: `/p${m.id}.jpg`,
          overview: 'A test movie.',
          vote_average: 7.2,
          vote_count: 41,
          imdb_id: m.imdb || null,
          external_ids: { imdb_id: m.imdb || null },
          'watch/providers': {
            results: {
              IN: {
                link: `https://www.themoviedb.org/movie/${m.id}/watch?locale=IN`,
                flatrate: m.providers.map((id) => ({ ...prov(id), display_priority: prov(id).display_priorities.IN })),
                rent: [{ provider_id: 10, provider_name: 'Amazon Video', logo_path: '/amazonvideo.jpg', display_priority: 8 }],
              },
              US: { link: 'x', flatrate: [{ provider_id: 15, provider_name: 'Hulu' }] },
            },
          },
        });
      }
      return json({}, 404);
    }

    if (u.hostname === 'api.mdblist.com') {
      if (mdblistBadKey) return json({ error: 'Invalid API key' }, 403);
      const id = Number(u.pathname.split('/').pop());
      if (mdblistMissing.includes(id)) return json({ error: 'not found' }, 404);
      return json({
        title: 'x',
        ratings: [
          { source: 'imdb', value: 7.9, score: 79, votes: 12345 },
          { source: 'tmdb', value: 72, score: 72, votes: 41 },
          { source: 'tomatoes', value: id === 3001 ? 91 : null, score: 0, votes: 0 },
          { source: 'popcorn', value: id === 3001 ? 85 : null, score: 0, votes: 0 },
          { source: 'metacritic', value: id === 3001 ? 74 : 0, score: 0, votes: 0 },
          { source: 'letterboxd', value: id === 3001 ? 3.6 : null, score: 0, votes: 0 },
        ],
      });
    }

    if (u.hostname === 'mdblist.com') {
      // legacy endpoint
      return json({ response: true, ratings: [{ source: 'imdb', value: 6.4, score: 64, votes: 230 }] });
    }

    if (u.hostname === 'www.omdbapi.com') {
      return json({
        Response: 'True',
        imdbRating: '8.1',
        imdbVotes: '2,345',
        Metascore: 'N/A',
        Ratings: [
          { Source: 'Internet Movie Database', Value: '8.1/10' },
          { Source: 'Rotten Tomatoes', Value: '88%' },
        ],
      });
    }

    throw new TypeError(`Unexpected URL in test: ${url}`);
  }

  return { fetchImpl, requests };
}
