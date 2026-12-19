// Stand-ins for YouTube and Spotify, installed per simulated phone with Playwright
// routes. They follow the documented behaviour of the real services closely enough
// to exercise the app's real player code.
import crypto from 'node:crypto';

export const TEST_CONFIG = `export const CONFIG = {
  firebase: null,
  spotifyClientId: 'test-client-id',
  youtubeApiKey: '',
};`;

// ---------------------------------------------------------------- YouTube IFrame API
// Durations by video id; "blockplay" simulates a phone that requires a tap before
// sound starts (iPhone autoplay rules); NOEMBEDxxxx returns error 150.
export const YT_MOCK = `
(() => {
  const DUR = { dQw4w9WgXcQ: 30, aaaaaaaaaaa: 12, bbbbbbbbbbb: 9 };
  const S = { UNSTARTED: -1, ENDED: 0, PLAYING: 1, PAUSED: 2, BUFFERING: 3, CUED: 5 };
  class Player {
    constructor(el, opts) {
      window.__yt = this;
      this.opts = opts; this.ev = opts.events || {};
      this.state = S.UNSTARTED; this.base = 0; this.since = 0; this.videoId = opts.videoId;
      this.blocked = !!window.__ytBlockPlay; this.calls = [];
      const frame = document.createElement('div');
      frame.id = 'yt-fake'; frame.style.cssText = 'position:absolute;inset:0;background:#123;color:#fff';
      frame.textContent = 'fake video';
      frame.addEventListener('click', () => { this.blocked = false; this._play(); });
      (typeof el === 'string' ? document.getElementById(el) : el).replaceWith(frame);
      setTimeout(() => { this._cue(this.videoId, 0); this.ev.onReady && this.ev.onReady({ target: this }); }, 50);
      setInterval(() => this._checkEnd(), 100);
    }
    _set(state) { if (this.state !== state) { this.state = state; this.ev.onStateChange && this.ev.onStateChange({ data: state, target: this }); } }
    _now() { return this.state === S.PLAYING ? this.base + (performance.now() - this.since) / 1000 : this.base; }
    _dur() { return DUR[this.videoId] || 20; }
    _checkEnd() { if (this.state === S.PLAYING && this._now() >= this._dur()) { this.base = this._dur(); this._set(S.ENDED); } }
    _cue(id, start) {
      if (String(id).startsWith('NOEMBED')) { this.videoId = id; setTimeout(() => this.ev.onError && this.ev.onError({ data: 150 }), 30); return; }
      this.videoId = id; this.base = start || 0; this._set(S.CUED);
    }
    _play() {
      if (this.blocked) { this.calls.push('play-blocked'); return; }
      if (this.state === S.PLAYING || this.state === S.BUFFERING) return;
      const pos = this.base; this._set(S.BUFFERING);
      clearTimeout(this._t);
      this._t = setTimeout(() => { this.base = pos; this.since = performance.now(); this._set(S.PLAYING); }, 120);
    }
    cueVideoById(o) { this.calls.push('cue'); this._cue(o.videoId, o.startSeconds); }
    playVideo() { this.calls.push('play'); this._play(); }
    pauseVideo() { this.calls.push('pause'); clearTimeout(this._t); if (this.state === S.PLAYING || this.state === S.BUFFERING) { this.base = this._now(); this._set(S.PAUSED); } }
    seekTo(sec) {
      this.calls.push('seek');
      const wasPlaying = this.state === S.PLAYING || this.state === S.BUFFERING;
      this.base = sec; this.since = performance.now();
      // like YouTube: seeking a cued/unstarted video starts it
      if (!wasPlaying && this.state !== S.PAUSED) this._play();
      else if (wasPlaying && this.state === S.PLAYING) { this.since = performance.now(); }
    }
    getCurrentTime() { return this._now(); }
    getDuration() { return this.state === S.CUED || this.state === S.UNSTARTED ? 0 : this._dur(); }
    getPlayerState() { return this.state; }
    getVideoData() { return { title: 'Video ' + this.videoId, author: 'Channel ' + this.videoId.slice(0, 3) }; }
  }
  window.YT = { Player, PlayerState: S };
  setTimeout(() => window.onYouTubeIframeAPIReady && window.onYouTubeIframeAPIReady(), 10);
})();
`;

// ---------------------------------------------------------------- Spotify
// One instance per phone: its own account, token, devices and Spotify app timeline.
export class SpotifyMock {
  constructor({ premium = true, devices = true, latencyMs = 80 } = {}) {
    this.premium = premium;
    this.devices = devices;
    this.latencyMs = latencyMs;
    this.calls = [];
    this.challenge = null;
    this.player = { trackId: null, playing: false, base: 0, since: 0 };
    this.issued = new Set();
  }

  pos() {
    const p = this.player;
    return p.playing ? p.base + (Date.now() - p.since) : p.base;
  }

  async install(context) {
    await context.route('https://accounts.spotify.com/**', (route) => this.accounts(route));
    await context.route('https://api.spotify.com/**', (route) => this.api(route));
    await context.route('https://open.spotify.com/oembed**', (route) => route.fulfill({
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
    const track = (id) => ({ id, name: `Track ${id.slice(0, 4)}`, duration_ms: id.startsWith('SHORT') ? 9000 : 30000, artists: [{ name: 'Artist' }], album: { images: [{ url: 'https://i.scdn.co/image/big' }, { url: 'https://i.scdn.co/image/small' }] } });
    if (p.startsWith('/tracks/')) return json(200, track(p.split('/')[2]));
    if (p === '/search') return json(200, { tracks: { items: [track('SEARCH0000000000000000'), track('SEARCH1111111111111111')] } });
    if (p === '/me/player/devices') return json(200, { devices: this.devices ? [{ id: 'dev1', is_active: false, is_restricted: false, type: 'Smartphone', name: 'Phone' }] : [] });
    if (p === '/me/player/play') {
      if (!this.premium) return json(403, { error: { status: 403, message: 'Premium required', reason: 'PREMIUM_REQUIRED' } });
      if (!this.devices) return json(404, { error: { status: 404, message: 'No active device found', reason: 'NO_ACTIVE_DEVICE' } });
      if (!this.activeDevice && !url.searchParams.get('device_id')) return json(404, { error: { status: 404, message: 'No active device found', reason: 'NO_ACTIVE_DEVICE' } });
      this.activeDevice = true;
      const b = JSON.parse(req.postData() || '{}');
      const id = b.uris ? b.uris[0].split(':')[2] : this.player.trackId;
      const pos = b.position_ms ?? (b.uris ? 0 : this.pos());
      // the phone's Spotify app starts a moment after the command
      this.player = { trackId: id, playing: true, base: pos - this.latencyMs, since: Date.now() };
      this.lastPlay = { id, pos, at: Date.now() };
      return json(204);
    }
    if (p === '/me/player/pause') { this.player = { ...this.player, base: this.pos(), playing: false }; return json(204); }
    if (p === '/me/player/seek') { this.player = { ...this.player, base: Number(url.searchParams.get('position_ms')), since: Date.now() }; return json(204); }
    if (p === '/me/player') {
      if (!this.player.trackId) return json(204);
      return json(200, { is_playing: this.player.playing, progress_ms: Math.round(this.pos()), timestamp: Date.now(), item: track(this.player.trackId) });
    }
    return json(404, { error: { status: 404, message: 'not mocked' } });
  }
}

export const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
