// Spotify: tells each person's own Spotify app (via Spotify Connect) what to play
// and from where, then checks every few seconds and corrects drift.
import { getAccessToken, spotifyLoggedIn, markSpotifyFree } from '../spotifyAuth.js';

export const SPOTIFY_API = 'https://api.spotify.com/v1';
const POLL_MS = 4000;
// Phones are only pulled back together when 30 s or more apart; anything less is left alone.
const DRIFT_MS = 30000;
const START_FIX_MS = 400;  // when a new song starts, a phone this far off is lined up once
const START_CHECK_MS = 2500; // ...checked this long after the song started
const COMMAND_COOLDOWN_MS = 5000;
const START_EARLY_MS = 250; // Spotify needs a moment to start; send the command slightly early

export class SpotifyError extends Error {
  constructor(status, reason, message) {
    super(message || reason || `Spotify error ${status}`);
    this.status = status;
    this.reason = reason;
  }
}

let blockedUntil = 0;
export async function spotifyFetch(path, opts = {}) {
  if (Date.now() < blockedUntil) throw new SpotifyError(429, 'RATE_LIMITED');
  const token = await getAccessToken();
  if (!token) throw new SpotifyError(401, 'NOT_LOGGED_IN');
  const res = await fetch(`${SPOTIFY_API}${path}`, {
    ...opts,
    headers: { Authorization: `Bearer ${token}`, ...(opts.body ? { 'Content-Type': 'application/json' } : {}) },
  });
  if (res.status === 429) {
    blockedUntil = Date.now() + (Number(res.headers.get('Retry-After')) || 5) * 1000;
    throw new SpotifyError(429, 'RATE_LIMITED');
  }
  if (res.status === 204) return null;
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* plain-text error body */ }
  if (!res.ok) throw new SpotifyError(res.status, json?.error?.reason, json?.error?.message);
  return json;
}

export async function spotifyTrackMeta(id) {
  const t = await spotifyFetch(`/tracks/${id}`);
  return trackToMeta(t);
}

export function trackToMeta(t) {
  return {
    source: 'spotify',
    ref: t.id,
    title: t.name,
    artist: (t.artists || []).map((a) => a.name).join(', '),
    thumb: (t.album?.images || []).slice(-2)[0]?.url,
    durationMs: t.duration_ms,
  };
}

export async function spotifySearch(q) {
  const r = await spotifyFetch(`/search?${new URLSearchParams({ q, type: 'track', limit: '10' })}`);
  return (r?.tracks?.items || []).filter(Boolean).map(trackToMeta);
}

export class SpotifySource {
  constructor({ onStatus, onMeta }) {
    this.cb = { onStatus, onMeta };
    this.item = null;
    this.weArePlaying = false;
    this.stops = 0; // counts stop(), to notice one that came during a command
    this.lastCommand = 0;
    this.lastPoll = 0;
    this.busy = false;
    this.deviceId = null;
    this.status = null;
  }

  canPlay() {
    return spotifyLoggedIn() ? { ok: true } : { ok: false, kind: 'spotify-connect', text: 'Connect Spotify to hear this song.' };
  }

  setStatus(s) {
    const key = s ? s.kind : null;
    if ((this.status && this.status.kind) === key) return;
    this.status = s;
    this.cb.onStatus(s);
  }

  async sync(item, expectedMs, playing, rev) {
    if (!spotifyLoggedIn()) { this.setStatus(this.canPlay()); return; }
    if (this.busy) return;
    this.busy = true;
    try {
      await this.syncInner(item, expectedMs, playing, rev);
    } catch (e) {
      this.handleError(e);
    } finally {
      this.busy = false;
    }
  }

  async syncInner(item, expectedMsAtCall, playing, rev) {
    // A repeat of a looping song (a new round) starts like any new song.
    const changed = !this.item || this.item.id !== item.id || this.item.round !== item.round;
    if (changed) { this.item = item; this.lastCommand = 0; this.lastPoll = 0; }
    const stops = this.stops;
    const t0 = performance.now();
    const expectedNow = () => expectedMsAtCall + (playing ? performance.now() - t0 : 0);

    if (!playing) {
      this.lastRev = rev;
      if (this.weArePlaying) {
        await spotifyFetch('/me/player/pause', { method: 'PUT' }).catch((e) => { if (e.status !== 403 && e.status !== 404) throw e; });
        this.weArePlaying = false;
        this.lastCommand = Date.now();
      }
      this.setStatus(null);
      return;
    }
    if (expectedMsAtCall < -START_EARLY_MS) return; // countdown: wait for the shared start
    // This song is already over on the shared timeline (Jam was asleep): the timeline moves
    // on in a moment, so don't start an ended song.
    if (item.durationMs && expectedMsAtCall >= item.durationMs - 300) return;

    if (changed || !this.weArePlaying) {
      // The Spotify app may already be playing this song at the right spot: it moved on by
      // itself (songs are handed over in a row), or Jam was reopened after the screen was
      // locked. Adopt it instead of restarting it, which would stutter.
      const sent = performance.now();
      const st = await spotifyFetch('/me/player');
      const rtt = performance.now() - sent;
      if (stops !== this.stops) return; // the Jam went on to another service meanwhile
      if (st?.item?.id === item.ref && st.is_playing && Math.abs(st.progress_ms + rtt / 2 - expectedNow()) < 2500) {
        this.weArePlaying = true;
        this.lastRev = rev;
        this.lastPoll = Date.now();
        this.setStatus(null);
        if (changed && Math.abs(st.progress_ms + rtt / 2 - expectedNow()) > START_FIX_MS) {
          // a new song that Spotify started by itself: line it up once
          await spotifyFetch(`/me/player/seek?position_ms=${Math.round(Math.max(0, expectedNow() + START_EARLY_MS))}`, { method: 'PUT' });
          this.startCheck = true;
        } else {
          this.startCheck = false;
        }
        this.lastCommand = Date.now();
        return;
      }
    }
    if (changed || !this.weArePlaying) {
      this.lastRev = rev;
      await this.start(item, Math.max(0, expectedNow() + START_EARLY_MS));
      return;
    }
    if (rev !== this.lastRev) {
      // Someone seeked: apply it here too.
      this.lastRev = rev;
      await spotifyFetch(`/me/player/seek?position_ms=${Math.round(Math.max(0, expectedNow() + START_EARLY_MS))}`, { method: 'PUT' });
      this.lastCommand = Date.now();
      return;
    }
    const wait = this.startCheck ? START_CHECK_MS : COMMAND_COOLDOWN_MS;
    if ((!this.startCheck && Date.now() - this.lastPoll < POLL_MS) || Date.now() - this.lastCommand < wait) return;
    this.lastPoll = Date.now();
    const sent = performance.now();
    const st = await spotifyFetch('/me/player');
    const rtt = performance.now() - sent;
    if (stops !== this.stops) return;
    this.setStatus(null); // it answers again, after a "not responding"
    if (!st || !st.item) { this.weArePlaying = false; return; }
    if (st.is_playing && item.next?.[0] === st.item.id && item.durationMs && expectedNow() > item.durationMs - 5000) {
      return; // Spotify already went on to the next song; the shared timeline follows in a moment
    }
    if (st.item.id !== item.ref || !st.is_playing) {
      // Someone changed the song in their Spotify app, or it stopped: bring it back.
      await this.start(item, Math.max(0, expectedNow() + START_EARLY_MS));
      return;
    }
    if (!item.durationMs && st.item.duration_ms) this.cb.onMeta(item.id, trackToMeta(st.item));
    const actual = st.progress_ms + rtt / 2;
    // At a new song's start, line up anything noticeable; later, only 30 s or more.
    const limit = this.startCheck ? START_FIX_MS : DRIFT_MS;
    this.startCheck = false;
    if (Math.abs(actual - expectedNow()) > limit) {
      await spotifyFetch(`/me/player/seek?position_ms=${Math.round(expectedNow() + START_EARLY_MS)}`, { method: 'PUT' });
      this.lastCommand = Date.now();
    }
  }

  async start(item, positionMs) {
    const stops = this.stops;
    const uris = [item.ref, ...(item.next || [])].map((r) => `spotify:track:${r}`);
    const body = JSON.stringify({ uris, position_ms: Math.round(positionMs) });
    try {
      await spotifyFetch(`/me/player/play${this.deviceId ? `?device_id=${this.deviceId}` : ''}`, { method: 'PUT', body });
    } catch (e) {
      if (e.status !== 404) throw e;
      // No active Spotify device. Pick one that is available, or ask the person to open Spotify.
      const d = await spotifyFetch('/me/player/devices');
      const devices = (d?.devices || []).filter((x) => !x.is_restricted);
      const pick = devices.find((x) => x.is_active) || devices.find((x) => x.type === 'Smartphone') || devices[0];
      if (!pick) {
        this.deviceId = null;
        this.setStatus({ kind: 'spotify-open', text: 'Open the Spotify app once, then come back here.' });
        return;
      }
      this.deviceId = pick.id;
      await spotifyFetch(`/me/player/play?device_id=${pick.id}`, { method: 'PUT', body });
    }
    if (stops !== this.stops) {
      // The Jam went on to another service while Spotify was still starting: take it back.
      await spotifyFetch('/me/player/pause', { method: 'PUT' }).catch(() => {});
      return;
    }
    this.startCheck = true;
    this.weArePlaying = true;
    this.lastCommand = Date.now();
    this.lastPoll = Date.now();
    this.setStatus(null);
  }

  handleError(e) {
    if (!(e instanceof SpotifyError)) { this.setStatus({ kind: 'spotify-error', text: 'Spotify is not responding. Retrying…' }); return; }
    if (e.status === 401) this.setStatus({ kind: 'spotify-connect', text: 'Connect Spotify again to hear this song.' });
    else if (e.status === 403 && e.reason === 'PREMIUM_REQUIRED') {
      // From now on this phone plays Spotify songs through their YouTube version.
      markSpotifyFree();
      this.weArePlaying = false;
      this.setStatus(null);
    }
    else if (e.status === 403) this.setStatus({ kind: 'spotify-forbidden', text: 'Spotify refused. Ask the Jam owner to add your Spotify email to the app.' });
    else if (e.status === 404) this.setStatus({ kind: 'spotify-open', text: 'Open the Spotify app once, then come back here.' });
    else if (e.status === 429) { /* wait for Retry-After */ }
    else this.setStatus({ kind: 'spotify-error', text: 'Spotify is not responding. Retrying…' });
    if (e.status === 404) { this.weArePlaying = false; this.deviceId = null; }
  }

  // Called when the room moves to a song from another service.
  stop() {
    if (this.weArePlaying) {
      spotifyFetch('/me/player/pause', { method: 'PUT' }).catch(() => {});
    }
    this.stops++;
    this.weArePlaying = false;
    this.item = null;
    this.setStatus(null);
  }

  position() {
    return null;
  }
}
