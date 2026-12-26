// Looks up song details when a song is added. Every lookup is best-effort:
// a song can always be added; missing details are filled in later by whoever plays it.
import { CONFIG } from './config.js';
import { spotifyLoggedIn } from './spotifyAuth.js';
import { spotifyTrackMeta, spotifySearch } from './sources/spotify.js';

const YT_API = 'https://www.googleapis.com/youtube/v3';

// YouTube allows about 100 searches a day for all of Jam together. Once they are used up,
// songs can still be added by link, so the app has to say so instead of finding nothing.
let searchesUsedUp = false;
export function youtubeSearchesUsedUp() {
  return searchesUsedUp;
}

async function youtubeSearch(params) {
  const r = await fetch(`${YT_API}/search?${new URLSearchParams({ part: 'snippet', type: 'video', maxResults: '8', ...params, key: CONFIG.youtubeApiKey })}`);
  if (!r.ok) {
    const body = await r.text().catch(() => '');
    searchesUsedUp = (r.status === 403 || r.status === 429) && /quota|rateLimit|RESOURCE_EXHAUSTED/i.test(body);
    throw new Error(`YouTube search failed (${r.status})`);
  }
  searchesUsedUp = false;
  return (await r.json()).items || [];
}

// The daily count starts again at midnight in California. Returns that moment as a local clock time.
export function searchesBackAt(now = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles', hourCycle: 'h23', hour: 'numeric', minute: 'numeric',
  }).formatToParts(now).map((x) => [x.type, Number(x.value)]));
  const back = new Date(now.getTime() + (24 * 60 - p.hour * 60 - p.minute) * 60000);
  return back.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

export function ytThumb(id) {
  return `https://i.ytimg.com/vi/${id}/mqdefault.jpg`;
}

export function parseIsoDuration(iso) {
  const m = /^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(iso || '');
  if (!m) return 0;
  const [, d, h, mi, s] = m.map((x) => Number(x || 0));
  return ((d * 24 + h) * 3600 + mi * 60 + s) * 1000;
}

async function youtubeMeta(id) {
  const base = { source: 'youtube', ref: id, thumb: ytThumb(id) };
  if (!CONFIG.youtubeApiKey) return base;
  try {
    const r = await fetch(`${YT_API}/videos?${new URLSearchParams({ part: 'snippet,contentDetails', id, key: CONFIG.youtubeApiKey })}`);
    const v = (await r.json()).items?.[0];
    if (!v) return base;
    return { ...base, title: v.snippet.title, artist: v.snippet.channelTitle, durationMs: parseIsoDuration(v.contentDetails.duration) || undefined };
  } catch {
    return base;
  }
}

// Finds the YouTube version of a Spotify or TIDAL song.
// Prefers official audio uploads. For Spotify the length must match too, so the shared
// timeline (which follows the Spotify length) fits the YouTube version.
// Returns a video id, 'none' if nothing suitable was found, or null if the lookup failed.
export async function findYouTubeMatch(song) {
  const m = await searchYouTubeVersion(song);
  return m && m !== 'none' ? m.id : m;
}

// Same, but returns { id, durationMs } for a match.
async function searchYouTubeVersion({ title, artist, durationMs }) {
  if (!CONFIG.youtubeApiKey || !title) return null;
  try {
    const q = [artist, title].filter(Boolean).join(' - ') + (durationMs ? ' audio' : '');
    const items = await youtubeSearch({ videoEmbeddable: 'true', q });
    if (!items.length) return 'none';
    const ids = items.map((it) => it.id.videoId);
    const v = await fetch(`${YT_API}/videos?${new URLSearchParams({ part: 'contentDetails,status', id: ids.join(','), key: CONFIG.youtubeApiKey })}`);
    if (!v.ok) return { id: ids[0] };
    const details = Object.fromEntries(((await v.json()).items || []).map((x) => [x.id, x]));
    const scored = items
      .map((it, rank) => {
        const d = details[it.id.videoId];
        if (!d || d.status?.embeddable === false) return null;
        const len = parseIsoDuration(d.contentDetails.duration);
        const t = `${it.snippet.title} ${it.snippet.channelTitle}`.toLowerCase();
        let score = rank * 2;                                  // YouTube's own ranking matters
        if (durationMs && len) score += Math.abs(len - durationMs) / 1000; // 1 point per second off
        if (/ - topic$/i.test(it.snippet.channelTitle) || /official audio|\baudio\b/.test(t)) score -= 4;
        if (/live|cover|karaoke|remix|sped up|slowed|nightcore|reaction|8d/.test(t) && !/live|cover|karaoke|remix|sped|slowed|nightcore|8d/.test(title.toLowerCase())) score += 20;
        return { id: it.id.videoId, len, score, off: durationMs && len ? Math.abs(len - durationMs) : 0 };
      })
      .filter(Boolean)
      .sort((a, b) => a.score - b.score);
    const best = scored.find((x) => x.off <= 15000) || null; // more than 15 s off would end or cut badly
    return best ? { id: best.id, durationMs: best.len || undefined } : 'none';
  } catch {
    return null;
  }
}

// TIDAL links don't reveal the song's name, so it is typed once. The name and the YouTube
// version found for it are remembered on this phone (YouTube allows 30 days), which saves
// typing and YouTube's limited daily searches when the song is added again.
const TIDAL_KEY = 'jam.tidal';
const TIDAL_KEEP_MS = 30 * 24 * 60 * 60 * 1000;

function tidalMemory() {
  try {
    const all = JSON.parse(localStorage.getItem(TIDAL_KEY)) || {};
    return Object.fromEntries(Object.entries(all).filter(([, v]) => Date.now() - v.at < TIDAL_KEEP_MS));
  } catch {
    return {};
  }
}

export function knownTidal(ref) {
  return tidalMemory()[ref] || null;
}

export function forgetTidal(ref) {
  const all = tidalMemory();
  delete all[ref];
  localStorage.setItem(TIDAL_KEY, JSON.stringify(all));
}

// ytMatch is a video id, 'none' (nothing found) or missing (no name, or the search failed).
async function tidalMeta(ref, typed) {
  const known = knownTidal(ref);
  const title = (typed || known?.title || '').slice(0, 200);
  const base = { source: 'tidal', ref, title };
  let match = known && known.title === title ? known.match : null;
  if (!match) {
    match = await searchYouTubeVersion({ title });
    if (!match) return base;
    if (match === 'none') return { ...base, ytMatch: 'none' };
    localStorage.setItem(TIDAL_KEY, JSON.stringify({ ...tidalMemory(), [ref]: { title, match, at: Date.now() } }));
  }
  return { ...base, ytMatch: match.id, durationMs: match.durationMs, thumb: ytThumb(match.id) };
}

async function spotifyMeta(id) {
  const base = { source: 'spotify', ref: id };
  if (spotifyLoggedIn()) {
    try { return await spotifyTrackMeta(id); } catch { /* fall through */ }
  }
  try {
    const r = await fetch(`https://open.spotify.com/oembed?url=${encodeURIComponent(`https://open.spotify.com/track/${id}`)}`);
    if (r.ok) {
      const o = await r.json();
      return { ...base, title: o.title, thumb: o.thumbnail_url };
    }
  } catch { /* oEmbed blocked or offline */ }
  return base;
}

export async function lookup({ source, ref }, extra = {}) {
  let meta;
  if (source === 'youtube') meta = await youtubeMeta(ref);
  else if (source === 'spotify') meta = await spotifyMeta(ref);
  else if (source === 'tidal') meta = await tidalMeta(ref, extra.title);
  else meta = { source, ref };
  if (source === 'spotify' && !meta.title && extra.title) meta.title = extra.title.slice(0, 200);
  if (source === 'spotify' && CONFIG.youtubeApiKey && meta.title) {
    const m = await findYouTubeMatch(meta);
    if (m !== null) meta.ytMatch = m;
  }
  return meta;
}

export function searchAvailable() {
  return { spotify: spotifyLoggedIn(), youtube: !!CONFIG.youtubeApiKey };
}

const recentSearches = new Map(); // the same words again don't use up another search

// Returns { results, usedUp, failed }.
export async function search(q) {
  let failed = false;
  const jobs = [];
  if (spotifyLoggedIn()) jobs.push(spotifySearch(q).catch(() => { failed = true; return []; }));
  if (CONFIG.youtubeApiKey) {
    const key = q.toLowerCase();
    const known = recentSearches.get(key);
    jobs.push(known ? Promise.resolve(known) : youtubeSearch({ videoEmbeddable: 'true', q })
      .then((items) => {
        const found = items.map((it) => ({
          source: 'youtube', ref: it.id.videoId, title: decodeEntities(it.snippet.title), artist: decodeEntities(it.snippet.channelTitle), thumb: ytThumb(it.id.videoId),
        }));
        recentSearches.set(key, found);
        return found;
      })
      .catch(() => { failed = true; return []; }));
  }
  const lists = await Promise.all(jobs);
  // interleave so both services show near the top
  const out = [];
  for (let i = 0; lists.some((l) => i < l.length); i++) lists.forEach((l) => l[i] && out.push(l[i]));
  return { results: out, usedUp: failed && searchesUsedUp, failed };
}

function decodeEntities(s) {
  const t = document.createElement('textarea');
  t.innerHTML = s;
  return t.value;
}
