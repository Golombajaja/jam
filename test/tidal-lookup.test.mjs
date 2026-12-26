// The lookup worker against a stand-in for TIDAL that answers in the format of TIDAL's API description.
import assert from 'node:assert/strict';
import worker from '../tidal-lookup/src/index.js';
import { isoMs } from '../tidal-lookup/src/song.js';

assert.equal(isoMs('PT2M58S'), 178000);
assert.equal(isoMs('PT1H1S'), 3601000);

const env = { TIDAL_CLIENT_ID: ' id ', TIDAL_CLIENT_SECRET: 'secret\n', ALLOWED_ORIGIN: 'https://golombajaja.github.io' };
const calls = [];
let expired = false;
let badSecret = false;
globalThis.fetch = async (url, opts) => {
  calls.push(String(url));
  if (url === 'https://auth.tidal.com/v1/oauth2/token') {
    assert.equal(opts.headers.Authorization, `Basic ${btoa('id:secret')}`, 'stray spaces and line ends are removed');
    return badSecret ? new Response('{}', { status: 401 }) : Response.json({ access_token: `t${calls.length}`, expires_in: 86400 });
  }
  if (expired) { expired = false; return new Response('{}', { status: 401 }); }
  const u = new URL(url);
  assert.equal(u.searchParams.get('include'), 'artists,albums');
  if (u.pathname !== '/v2/tracks/42' || u.searchParams.get('countryCode') !== 'US') return new Response('{}', { status: 404 });
  return Response.json({
    data: { id: '42', type: 'tracks', attributes: { title: 'Song', version: 'Live', isrc: 'AAA000000001', duration: 'PT4M5S' },
      relationships: { artists: { data: [{ id: '2', type: 'artists' }, { id: '1', type: 'artists' }] }, albums: { data: [{ id: '1', type: 'albums' }] } } },
    included: [{ id: '1', type: 'artists', attributes: { name: 'Guest' } }, { id: '1', type: 'albums', attributes: { title: 'Album' } }, { id: '2', type: 'artists', attributes: { name: 'Band' } }],
  });
};
const get = (path, { origin = env.ALLOWED_ORIGIN, country = 'CH', e = env } = {}) => {
  const r = new Request(`https://x.workers.dev${path}`, { headers: origin ? { Origin: origin } : {} });
  Object.defineProperty(r, 'cf', { value: { country } });
  return worker.fetch(r, e);
};

let r = await get('/', { origin: '', e: { ALLOWED_ORIGIN: env.ALLOWED_ORIGIN } });
assert.equal((await r.json()).message, 'The TIDAL Client ID or Client Secret is missing.');
badSecret = true;
assert.equal((await get('/', { origin: '' })).status, 502);
badSecret = false;
r = await get('/', { origin: '' });
assert.deepEqual(await r.json(), { ok: true, message: 'The TIDAL lookup works.' });

r = await get('/track/42');
assert.equal(r.status, 200);
assert.equal(r.headers.get('Access-Control-Allow-Origin'), env.ALLOWED_ORIGIN);
assert.deepEqual(await r.json(), { title: 'Song', version: 'Live', artists: ['Band', 'Guest'], album: 'Album', durationMs: 245000, isrc: 'AAA000000001', country: 'CH' });
assert.equal(calls.filter((c) => c.includes('oauth2')).length, 2, 'the token is reused');
expired = true;
assert.equal((await get('/track/42')).status, 200, 'an expired token is renewed');
assert.equal((await get('/track/43')).status, 404);
const n = calls.length;
assert.equal((await get('/track/42', { origin: 'https://evil.example' })).status, 403);
assert.equal((await get('/track/42', { origin: '' })).status, 403);
assert.equal((await get('/track/..%2Fusers')).status, 404);
assert.equal(calls.length, n, 'refused requests never reach TIDAL');
console.log('tidal-lookup: all passed');
