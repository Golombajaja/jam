// Spotify sign-in with Authorization Code + PKCE (no server, no client secret).
import { CONFIG } from './config.js';

const SCOPES = 'user-read-playback-state user-modify-playback-state';
const KEY = 'jam.spotify';
const VERIFIER = 'jam.spotify.verifier';
const STATE = 'jam.spotify.state';
export const SPOTIFY_ACCOUNTS = 'https://accounts.spotify.com';

export function redirectUri() {
  // Must match the redirect URI registered with Spotify exactly, whichever way the app was opened.
  return location.origin + location.pathname.replace(/index\.html$/, '');
}

export function spotifyConfigured() {
  return !!CONFIG.spotifyClientId;
}

function b64url(bytes) {
  return btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function randomString(n = 64) {
  const a = new Uint8Array(n);
  crypto.getRandomValues(a);
  return b64url(a).slice(0, n);
}

export async function startSpotifyLogin() {
  const verifier = randomString(64);
  const state = randomString(16);
  const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  localStorage.setItem(VERIFIER, verifier);
  localStorage.setItem(STATE, state);
  const p = new URLSearchParams({
    client_id: CONFIG.spotifyClientId,
    response_type: 'code',
    redirect_uri: redirectUri(),
    code_challenge_method: 'S256',
    code_challenge: challenge,
    scope: SCOPES,
    state,
  });
  location.assign(`${SPOTIFY_ACCOUNTS}/authorize?${p}`);
}

// Call on page load. Returns true if this load was the return from Spotify.
export async function finishSpotifyLogin() {
  const q = new URLSearchParams(location.search);
  const code = q.get('code');
  const state = q.get('state');
  const error = q.get('error');
  if (!code && !error) return false;
  history.replaceState(null, '', redirectUri());
  if (error) return 'denied';
  if (!state || state !== localStorage.getItem(STATE)) return 'state-mismatch';
  const body = new URLSearchParams({
    client_id: CONFIG.spotifyClientId,
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri(),
    code_verifier: localStorage.getItem(VERIFIER) || '',
  });
  localStorage.removeItem(VERIFIER);
  localStorage.removeItem(STATE);
  const res = await fetch(`${SPOTIFY_ACCOUNTS}/api/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  if (!res.ok) return 'token-failed';
  localStorage.removeItem(FREE);
  saveTokens(await res.json());
  return true;
}

function saveTokens(t) {
  const prev = loadTokens() || {};
  localStorage.setItem(KEY, JSON.stringify({
    access: t.access_token,
    refresh: t.refresh_token || prev.refresh,
    expires: Date.now() + (t.expires_in - 60) * 1000,
  }));
}

function loadTokens() {
  try { return JSON.parse(localStorage.getItem(KEY)); } catch { return null; }
}

export function spotifyLoggedIn() {
  return !!loadTokens()?.refresh;
}

export function spotifyLogout() {
  localStorage.removeItem(KEY);
  localStorage.removeItem(FREE);
}

// Spotify only lets apps control playback for Premium accounts. A free account
// is remembered so that phone plays Spotify songs through YouTube instead.
const FREE = 'jam.spotify.free';
export function markSpotifyFree() {
  localStorage.setItem(FREE, '1');
}

export function spotifyIsFree() {
  return localStorage.getItem(FREE) === '1';
}

export function spotifyPlayableHere() {
  return spotifyLoggedIn() && !spotifyIsFree();
}

let refreshing = null;
export async function getAccessToken() {
  const t = loadTokens();
  if (!t) return null;
  if (t.access && Date.now() < t.expires) return t.access;
  if (!refreshing) {
    refreshing = (async () => {
      const res = await fetch(`${SPOTIFY_ACCOUNTS}/api/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: CONFIG.spotifyClientId, grant_type: 'refresh_token', refresh_token: t.refresh }),
      });
      if (res.status === 400 || res.status === 401) { spotifyLogout(); return null; }
      if (!res.ok) return null;
      saveTokens(await res.json());
      return loadTokens().access;
    })().finally(() => { refreshing = null; });
  }
  return refreshing;
}
