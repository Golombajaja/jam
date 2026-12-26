// TIDAL lookup for Jam, a Cloudflare Worker.
//
// GET /track/<number> → { title, version, artists, album, durationMs, isrc, country }
//
// It exists because TIDAL only answers apps that have a secret, and a secret can't be in a
// public website. It reads public song details only: no TIDAL account of any listener is
// involved, and nothing about visitors is stored or logged.

import { toSong } from './song.js';

const TOKEN_URL = 'https://auth.tidal.com/v1/oauth2/token';
const API = 'https://openapi.tidal.com/v2';

let token = null; // { value, until }: kept while this copy of the worker runs

async function getToken(env) {
  if (token && Date.now() < token.until) return token.value;
  const r = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${btoa(`${env.TIDAL_CLIENT_ID.trim()}:${env.TIDAL_CLIENT_SECRET.trim()}`)}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: 'grant_type=client_credentials',
  });
  if (!r.ok) throw new Error(`TIDAL sign-in failed (${r.status})`);
  const j = await r.json();
  token = { value: j.access_token, until: Date.now() + (j.expires_in - 300) * 1000 };
  return token.value;
}

async function fetchTrack(env, id, country) {
  const url = `${API}/tracks/${id}?${new URLSearchParams({ countryCode: country, include: 'artists,albums' })}`;
  for (let attempt = 0; ; attempt++) {
    const r = await fetch(url, { headers: { Authorization: `Bearer ${await getToken(env)}`, Accept: 'application/vnd.api+json' } });
    if (r.status === 401 && attempt === 0) { token = null; continue; }
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`TIDAL answered ${r.status}`);
    return r.json();
  }
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    const allowed = (env.ALLOWED_ORIGIN || '').split(',').map((x) => x.trim());
    const headers = { 'Content-Type': 'application/json', Vary: 'Origin', 'X-Content-Type-Options': 'nosniff' };
    const reply = (status, body, extra = {}) => new Response(JSON.stringify(body), { status, headers: { ...headers, ...extra } });

    const path = new URL(request.url).pathname;
    if (path === '/') {
      // Opened in a browser to check the set-up. Says yes or no, never shows a value.
      if (!env.TIDAL_CLIENT_ID || !env.TIDAL_CLIENT_SECRET) return reply(500, { ok: false, message: 'The TIDAL Client ID or Client Secret is missing.' });
      try { await getToken(env); } catch { return reply(502, { ok: false, message: 'TIDAL did not accept the Client ID and Client Secret.' }); }
      return reply(200, { ok: true, message: 'The TIDAL lookup works.' });
    }

    if (!allowed.includes(origin)) return reply(403, { error: 'Only Jam can use this.' });
    headers['Access-Control-Allow-Origin'] = origin;
    if (request.method !== 'GET') return reply(405, { error: 'Not supported.' });
    const id = /^\/track\/(\d{1,15})$/.exec(path)?.[1];
    if (!id) return reply(404, { error: 'Not a song.' });

    try {
      const here = /^[A-Z]{2}$/.test(request.cf?.country || '') ? request.cf.country : '';
      // A song may be missing from one country's catalogue but known in another.
      for (const country of new Set([here || 'US', 'US', 'GB'])) {
        const song = toSong(await fetchTrack(env, id, country));
        if (song) return reply(200, { ...song, country: here }, { 'Cache-Control': 'private, max-age=86400' });
      }
      return reply(404, { error: 'TIDAL has no such song.' });
    } catch (e) {
      return reply(502, { error: e.message });
    }
  },
};
