// Stand-ins for YouTube and Spotify, installed per simulated phone with Playwright
// routes. They follow the documented behaviour of the real services closely enough
// to exercise the app's real player code.
import crypto from 'node:crypto';

export const testConfig = (youtubeApiKey = '', tidalLookupUrl = '') => `export const CONFIG = {
  firebase: null,
  spotifyClientId: 'test-client-id',
  youtubeApiKey: ${JSON.stringify(youtubeApiKey)},
  tidalLookupUrl: ${JSON.stringify(tidalLookupUrl)},
};`;
export const TEST_CONFIG = testConfig('');

// YouTube Data API v3 stand-in: search results with lengths, so matching can be checked.
export async function installYouTubeData(context, calls = []) {
  const VIDEOS = {
    LIVEVERSION: { title: 'Never Gonna Give You Up (Live)', channel: 'Fan', len: 'PT4M1S' },
    OFFICIALVID: { title: 'Never Gonna Give You Up (Official Video)', channel: 'Rick Astley', len: 'PT3M33S' },
    TOPICAUDIO1: { title: 'Never Gonna Give You Up', channel: 'Rick Astley - Topic', len: 'PT30S' },
  };
  await context.route('https://www.googleapis.com/youtube/v3/**', (route) => {
    const u = new URL(route.request().url());
    calls.push(u.pathname.split('/').pop() + ':' + (u.searchParams.get('q') || u.searchParams.get('id')));
    const cors = { 'Access-Control-Allow-Origin': '*' };
    // the day's searches are used up; looking up a pasted video still works
    if (u.searchParams.get('key') === 'used-up-key') {
      if (u.pathname.endsWith('/search')) return route.fulfill({ status: 403, headers: cors, contentType: 'application/json', body: JSON.stringify({ error: { code: 403, errors: [{ reason: 'quotaExceeded' }] } }) });
    } else if (u.searchParams.get('key') !== 'test-yt-key') return route.fulfill({ status: 403, headers: cors, body: '{}' });
    if (u.pathname.endsWith('/search')) {
      const q = u.searchParams.get('q') || '';
      const ids = /nothing/i.test(q) ? [] : Object.keys(VIDEOS);
      return route.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: JSON.stringify({ items: ids.map((id) => ({ id: { videoId: id }, snippet: { title: VIDEOS[id].title, channelTitle: VIDEOS[id].channel } })) }) });
    }
    if (u.pathname.endsWith('/videos')) {
      const ids = (u.searchParams.get('id') || '').split(',');
      return route.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: JSON.stringify({ items: ids.filter((id) => VIDEOS[id]).map((id) => ({ id, contentDetails: { duration: VIDEOS[id].len }, status: { embeddable: true }, snippet: { title: VIDEOS[id].title, channelTitle: VIDEOS[id].channel } })) }) });
    }
    return route.fulfill({ status: 404, headers: cors, body: '{}' });
  });
}

// ---------------------------------------------------------------- YouTube IFrame API
// Durations by video id; "blockplay" simulates a phone that requires a tap before
// sound starts (iPhone autoplay rules); NOEMBEDxxxx returns error 150.
export const YT_MOCK = `
(() => {
  const DUR = { dQw4w9WgXcQ: 30, aaaaaaaaaaa: 12, bbbbbbbbbbb: 20, LONGLONGLON: 120, TOPICAUDIO1: 30 };
  const S = { UNSTARTED: -1, ENDED: 0, PLAYING: 1, PAUSED: 2, BUFFERING: 3, CUED: 5 };
  class Player {
    constructor(el, opts) {
      window.__yt = this;
      this.opts = opts; this.ev = opts.events || {};
      const elem = typeof el === 'string' ? document.getElementById(el) : el;
      window.__ytFrameAllow = elem.getAttribute && elem.getAttribute('allow');
      const fromSrc = elem.src ? new URL(elem.src).pathname.split('/').pop() : null;
      this.state = S.UNSTARTED; this.base = 0; this.since = 0; this.videoId = opts.videoId || fromSrc; this.rate = 1; this.stalls = 0;
      this.blocked = !!window.__ytBlockPlay; this.calls = [];
      const frame = document.createElement('div');
      frame.id = 'yt-fake'; frame.style.cssText = 'position:absolute;inset:0;background:#123;color:#fff';
      frame.textContent = 'fake video';
      frame.addEventListener('click', () => { this.calls.push('tap-on-video'); this.blocked = false; this._play(); });
      elem.replaceWith(frame);
      setTimeout(() => { this._cue(this.videoId, 0); this.ev.onReady && this.ev.onReady({ target: this }); }, 50);
      setInterval(() => this._checkEnd(), 100);
    }
    _set(state) { if (this.state !== state) { this.state = state; this.ev.onStateChange && this.ev.onStateChange({ data: state, target: this }); } }
    _now() { return this.state === S.PLAYING ? this.base + ((performance.now() - this.since) / 1000) * (this.rate || 1) : this.base; }
    setPlaybackRate(r) { this.base = this._now(); this.since = performance.now(); this.rate = r; this.calls.push('rate:' + r); }
    getPlaybackRate() { return this.rate || 1; }
    getAvailablePlaybackRates() { return window.__ytRates || [0.25, 0.5, 0.75, 0.9, 0.95, 1, 1.05, 1.1, 1.25, 1.5, 2]; }
    _dur() { return DUR[this.videoId] || 20; }
    _checkEnd() { if (this.state === S.PLAYING && this._now() >= this._dur()) { this.base = this._dur(); this._set(S.ENDED); } }
    _cue(id, start) {
      if (String(id).startsWith('NOEMBED')) { this.videoId = id; this.state = S.UNSTARTED; const wasFine = this.fine; this.fine = false;
        setTimeout(() => { if (this.videoId !== id) return; this.ev.onError && this.ev.onError({ data: 150 }); if (wasFine) this.named = id; }, 30); return; }
      this.videoId = id; this.named = id; this.fine = true; this.base = start || 0; this._set(S.CUED);
    }
    _play() {
      if (String(this.videoId).startsWith('NOEMBED')) return; // refused videos don't react to play
      if (this.blocked) { this.calls.push('play-blocked'); return; }
      if (this.state === S.PLAYING || this.state === S.BUFFERING) return;
      const pos = this.base; this._set(S.BUFFERING);
      clearTimeout(this._t);
      // start delay: like a slow phone, it varies from start to start
      const lat = (window.__ytLatency || 120) * (0.8 + Math.random() * 0.4);
      this._t = setTimeout(() => { this.base = pos; this.since = performance.now(); this._set(S.PLAYING); }, lat);
    }
    cueVideoById(o) { this.calls.push('cue'); this._cue(o.videoId, o.startSeconds); }
    loadVideoById(o) { this.calls.push('load'); clearTimeout(this._t); this._cue(o.videoId, o.startSeconds); if (String(o.videoId).startsWith('NOEMBED')) { this.named = o.videoId; return; } // seen with the real player: a load is named at once, a cue only after the error
      if (!String(o.videoId).startsWith('NOEMBED')) { this.state = S.PAUSED; this._play(); } }
    // Like Chrome on Android: a play() sent during a tap on the page may start sound,
    // because the iframe was given allow="autoplay".
    playVideo() {
      // (Playwright's own page reads count as activation in Chrome, so real taps are tracked instead.)
      const tapped = performance.now() - (window.__lastTap || -1e9) < 5000;
      this.calls.push('play' + (tapped ? '(tap)' : '') + (this.blocked ? '(blocked)' : ''));
      if (this.blocked && !window.__ytIOS && tapped && /autoplay/.test(window.__ytFrameAllow || '')) this.blocked = false;
      this._play();
    }
    pauseVideo() { this.calls.push('pause'); clearTimeout(this._t); if (this.state === S.PLAYING || this.state === S.BUFFERING) { this.base = this._now(); this._set(S.PAUSED); } }
    seekTo(sec) {
      this.calls.push('seek');
      const wasPlaying = this.state === S.PLAYING || this.state === S.BUFFERING;
      this.base = sec; this.since = performance.now();
      this.seeks = (this.seeks || 0) + 1;
      // like YouTube: seeking a cued/unstarted video starts it; seeking while playing rebuffers
      if (!wasPlaying && this.state !== S.PAUSED) this._play();
      else if (wasPlaying) { this.state = S.PAUSED; this._play(); }
    }
    getCurrentTime() { const q = window.__ytQuantize; const t = this._now(); return q ? Math.floor(t / q) * q : t; }
    getDuration() { return this.state === S.CUED || this.state === S.UNSTARTED ? 0 : this._dur(); }
    getPlayerState() { return this.state; }
    // like the real player: when a video is refused, the error comes while the previous one is still named
    getVideoData() { return { video_id: this.named || this.videoId, title: 'Video ' + this.videoId, author: 'Channel ' + this.videoId.slice(0, 3) }; }
  }
  for (const ev of ['click', 'touchend']) window.addEventListener(ev, (e) => { if (e.isTrusted) window.__lastTap = performance.now(); }, true);
  window.YT = { Player, PlayerState: S };
  setTimeout(() => window.onYouTubeIframeAPIReady && window.onYouTubeIframeAPIReady(), 10);
})();
`;

// ---------------------------------------------------------------- Spotify
// One instance per phone: its own account, token, devices and Spotify app timeline.
export class SpotifyMock {
  constructor({ premium = true, devices = true, latencyMs = 80, startDelayMs } = {}) {
    this.premium = premium;
    this.devices = devices;
    this.latencyMs = latencyMs;
    this.startDelayMs = startDelayMs ?? latencyMs; // how late the app starts sound after a play command
    this.calls = [];
    this.challenge = null;
    this.player = { trackId: null, playing: false, base: 0, since: 0 };
    this.issued = new Set();
  }

  static dur(id) { return id && id.startsWith('SHORT') ? 9000 : 30000; }

  // Like the real app: after a song ends it plays the next one it was given, then stops.
  normalize() {
    const p = this.player;
    if (!p.playing || !p.trackId) return;
    let pos = p.base + (Date.now() - p.since);
    while (pos >= SpotifyMock.dur(p.trackId)) {
      pos -= SpotifyMock.dur(p.trackId);
      const list = p.uris || [p.trackId];
      const i = p.index ?? list.indexOf(p.trackId); // the same song may be in the list several times
      if (i < 0 || i + 1 >= list.length) { this.player = { ...p, playing: false, base: SpotifyMock.dur(p.trackId), since: Date.now() }; return; }
      p.trackId = list[i + 1];
      p.index = i + 1;
      p.base = pos; p.since = Date.now(); pos = p.base;
    }
  }

  pos() {
    this.normalize();
    const p = this.player;
    return p.playing ? p.base + (Date.now() - p.since) : p.base;
  }

  async install(context) {
    await context.route('https://accounts.spotify.com/**', (route) => this.accounts(route));
    await context.route('https://api.spotify.com/**', (route) => this.api(route));
    await context.route('https://open.spotify.com/oembed**', (route) => this.noOembed ? route.abort() : route.fulfill({
      status: 200, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' },
      body: JSON.stringify({ title: 'Oembed Song', thumbnail_url: 'https://i.scdn.co/image/test' }),
    }));
    await context.route('https://i.scdn.co/**', (route) => route.fulfill({ status: 200, contentType: 'image/png', body: PNG }));
  }

  accounts(route) {
    const req = route.request();
    const url = new URL(req.url());
    const cors = { 'Access-Control-Allow-Origin': '*' };
    if (url.pathname === '/authorize') {
      this.calls.push('authorize');
      if (url.searchParams.get('code_challenge_method') !== 'S256') return route.fulfill({ status: 400, body: 'bad method' });
      this.challenge = url.searchParams.get('code_challenge');
      this.scope = url.searchParams.get('scope');
      const back = new URL(url.searchParams.get('redirect_uri'));
      back.searchParams.set('code', 'test-code');
      back.searchParams.set('state', url.searchParams.get('state'));
      return route.fulfill({ status: 302, headers: { Location: back.toString() } });
    }
    if (url.pathname === '/api/token') {
      if (req.method() === 'OPTIONS') return route.fulfill({ status: 200, headers: { ...cors, 'Access-Control-Allow-Headers': '*' } });
      const body = new URLSearchParams(req.postData() || '');
      if (body.get('grant_type') === 'authorization_code') {
        const v = body.get('code_verifier') || '';
        const hash = crypto.createHash('sha256').update(v).digest('base64url');
        this.calls.push('token');
        if (hash !== this.challenge || body.get('code') !== 'test-code' || body.get('client_id') !== 'test-client-id') {
          this.calls.push('token-rejected');
          return route.fulfill({ status: 400, headers: cors, contentType: 'application/json', body: '{"error":"invalid_grant"}' });
        }
      } else if (body.get('grant_type') === 'refresh_token') {
        this.calls.push('refresh');
      }
      const tok = `tok-${Math.random().toString(36).slice(2)}`;
      this.issued.add(tok);
      return route.fulfill({
        status: 200, headers: cors, contentType: 'application/json',
        body: JSON.stringify({ access_token: tok, token_type: 'Bearer', expires_in: 3600, refresh_token: 'refresh-1', scope: this.scope }),
      });
    }
    return route.fulfill({ status: 404 });
  }

  async api(route) {
    const req = route.request();
    const url = new URL(req.url());
    const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': '*' };
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 200, headers: cors });
    const json = (status, obj) => route.fulfill({ status, headers: cors, contentType: 'application/json', body: obj === undefined ? '' : JSON.stringify(obj) });
    const auth = (req.headers().authorization || '').replace('Bearer ', '');
    if (!this.issued.has(auth)) return json(401, { error: { status: 401, message: 'Invalid access token' } });
    await new Promise((r) => setTimeout(r, this.latencyMs));
    const p = url.pathname.replace('/v1', '');
    const m = req.method();
    this.calls.push(`${m} ${p}${url.search}`);
    const track = (id) => ({ id, name: `Track ${id.slice(0, 4)}`, duration_ms: SpotifyMock.dur(id), artists: [{ name: 'Artist' }], album: { images: [{ url: 'https://i.scdn.co/image/big' }, { url: 'https://i.scdn.co/image/small' }] } });
    if (p.startsWith('/tracks/')) return json(200, track(p.split('/')[2]));
    if (p === '/search') return json(200, { tracks: { items: [track('SEARCH0000000000000000'), track('SEARCH1111111111111111')] } });
    if (p === '/me/player/devices') return json(200, { devices: this.devices ? [{ id: 'dev1', is_active: false, is_restricted: false, type: 'Smartphone', name: 'Phone' }] : [] });
    if (p === '/me/player/play') {
      if (!this.premium) return json(403, { error: { status: 403, message: 'Premium required', reason: 'PREMIUM_REQUIRED' } });
      if (!this.devices) return json(404, { error: { status: 404, message: 'No active device found', reason: 'NO_ACTIVE_DEVICE' } });
      if (!this.activeDevice && !url.searchParams.get('device_id')) return json(404, { error: { status: 404, message: 'No active device found', reason: 'NO_ACTIVE_DEVICE' } });
      this.activeDevice = true;
      const b = JSON.parse(req.postData() || '{}');
      const uris = b.uris ? b.uris.map((x) => x.split(':')[2]) : this.player.uris;
      const id = b.uris ? uris[0] : this.player.trackId;
      const pos = b.position_ms ?? (b.uris ? 0 : this.pos());
      this.plays = (this.plays || 0) + 1;
      // the phone's Spotify app starts a moment after the command
      this.player = { trackId: id, uris, playing: true, base: pos - this.startDelayMs, since: Date.now() };
      this.lastPlay = { id, pos, at: Date.now() };
      return json(204);
    }
    if (p === '/me/player/pause') { this.player = { ...this.player, base: this.pos(), playing: false }; return json(204); }
    if (p === '/me/player/seek') { this.normalize(); this.player = { ...this.player, base: Number(url.searchParams.get('position_ms')), since: Date.now() }; return json(204); }
    if (p === '/me/player') {
      this.normalize();
      if (!this.player.trackId) return json(204);
      return json(200, { is_playing: this.player.playing, progress_ms: Math.round(this.pos()), timestamp: Date.now(), item: track(this.player.trackId) });
    }
    return json(404, { error: { status: 404, message: 'not mocked' } });
  }
}

export const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

// Stand-in for finding songs: endless "fake" songs of the given length, and a count of the lookups.
export const FIND_SONGS = `(() => {
  window.__finds = 0; window.__songLength = 30000; window.__findDelay = 100;
  window.__findSongs = async ({ removed }) => {
    window.__finds++;
    window.__removedSeen = removed.map((x) => x.title);
    if (window.__findNever) await new Promise(() => {});
    await new Promise((r) => setTimeout(r, window.__findDelay));
    if (window.__findProblem) return { songs: [], problem: window.__findProblem };
    const n = Math.floor(Math.random() * 1e6);
    return { songs: [1, 2, 3].map((i) => ({ source: 'fake', ref: 'fake:' + (window.__songLength + n % 1000 + i), title: 'Tip ' + n + '.' + i, artist: 'Band ' + i, durationMs: window.__songLength })) };
  };
})();`;
