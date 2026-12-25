// Optional Cloudflare Worker that forwards requests to TMDB.
// Use it only if your internet provider blocks api.themoviedb.org or image.tmdb.org.
//
//   https://<your-worker>.workers.dev/3/...   ->  https://api.themoviedb.org/3/...
//   https://<your-worker>.workers.dev/img/... ->  https://image.tmdb.org/t/p/...
//
// It only allows GET requests to those two paths, so it can't be used as a general open proxy.

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Accept',
  'Access-Control-Max-Age': '86400',
};

export default {
  async fetch(request) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    if (request.method !== 'GET') return new Response('Method not allowed', { status: 405, headers: CORS });

    const url = new URL(request.url);
    let upstream;
    let isImage = false;
    if (url.pathname.startsWith('/3/')) {
      upstream = `https://api.themoviedb.org${url.pathname}${url.search}`;
    } else if (url.pathname.startsWith('/img/')) {
      upstream = `https://image.tmdb.org/t/p/${url.pathname.slice('/img/'.length)}`;
      isImage = true;
    } else {
      return new Response('Not found', { status: 404, headers: CORS });
    }

    const headers = new Headers({ Accept: request.headers.get('Accept') || '*/*' });
    const auth = request.headers.get('Authorization');
    if (auth) headers.set('Authorization', auth);

    const res = await fetch(upstream, {
      headers,
      // Cache posters and logos at Cloudflare's edge; never cache API answers (they carry your key).
      cf: isImage ? { cacheTtl: 604800, cacheEverything: true } : { cacheTtl: 0 },
    });

    const out = new Response(res.body, res);
    for (const [k, v] of Object.entries(CORS)) out.headers.set(k, v);
    return out;
  },
};
