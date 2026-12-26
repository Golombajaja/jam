// Looks up song details when a song is added. Every lookup is best-effort:
// a song can always be added; missing details are filled in later by whoever plays it.
import { CONFIG } from './config.js';
import { normalize, pickSameRecording, labelQuery, plainQuery } from './match.js';
import { spotifyLoggedIn } from './spotifyAuth.js';
import { spotifyTrackMeta, spotifySearch } from './sources/spotify.js';

const YT_API = 'https://www.googleapis.com/youtube/v3';

// Anything but a search: these have a separate daily limit of 10,000.
export async function youtubeList(what, params) {
  const r = await fetch(`${YT_API}/${what}?${new URLSearchParams({ maxResults: '50', ...params, key: CONFIG.youtubeApiKey })}`);
  if (r.status === 404) return { items: [] };
  if (!r.ok) throw new Error(`YouTube ${what} failed (${r.status})`);
  return r.json();
}

// YouTube allows about 100 searches a day for all of Jam together. Once they are used up,
// songs can still be added by link, so the app has to say so instead of finding nothing.
let searchesUsedUp = false;
export function youtubeSearchesUsedUp() {
  return searchesUsedUp;
}

export async function youtubeSearch(params) {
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

// --- TIDAL: from a link to the same recording on YouTube.
//
// A small lookup service (tidal-lookup/) asks TIDAL for the song's title, version, artists,
// album, length and recording code (ISRC). match.js then only accepts a video that is
// confirmed to be that recording. Without the service the name has to be typed, and the
// best search result is used.
//
// What was found is remembered on this phone (YouTube allows 30 days), so adding a song
// again costs none of YouTube's few daily searches.
const TIDAL_KEY = 'jam.tidal2';
const TIDAL_KEEP_MS = 30 * 24 * 60 * 60 * 1000;

function tidalMemory() {
  try {
    const all = JSON.parse(localStorage.getItem(TIDAL_KEY)) || {};
    return Object.fromEntries(Object.entries(all).filter(([, v]) => Date.now() - v.at < TIDAL_KEEP_MS));
  } catch {
    return {};
  }
}

function rememberTidal(ref, found) {
  localStorage.setItem(TIDAL_KEY, JSON.stringify({ ...tidalMemory(), [ref]: { ...found, at: Date.now() } }));
}

export function forgetTidal(ref) {
  const all = tidalMemory();
  delete all[ref];
  localStorage.setItem(TIDAL_KEY, JSON.stringify(all));
}

export function tidalNeedsName() {
  return !CONFIG.tidalLookupUrl;
}

export function knownTidal(ref) {
  const known = tidalMemory()[ref];
  // A match for a typed name may be another version: once the lookup exists, look again.
  return known && (known.exact || tidalNeedsName()) ? known : null;
}

const tidalItem = (ref, { title, artist, match }) => ({
  source: 'tidal', ref, title, artist, ytMatch: match.id, durationMs: match.durationMs, thumb: ytThumb(match.id),
});

// ytMatch is a video id, 'none' (nothing found) or missing (no name, or the search failed).
async function tidalByName(ref, typed) {
  const known = knownTidal(ref);
  const title = (typed || known?.title || '').slice(0, 200);
  if (known && known.title === title) return tidalItem(ref, known);
  const match = await searchYouTubeVersion({ title });
  if (!match) return { source: 'tidal', ref, title };
  if (match === 'none') return { source: 'tidal', ref, title, ytMatch: 'none' };
  rememberTidal(ref, { title, match });
  return tidalItem(ref, { title, match });
}

async function askTidal(ref) {
  const r = await fetch(`${CONFIG.tidalLookupUrl.replace(/\/$/, '')}/track/${encodeURIComponent(ref)}`, { signal: AbortSignal.timeout(12000) });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`TIDAL lookup failed (${r.status})`);
  return r.json();
}

export async function videoDetails(ids) {
  if (!ids.length) return [];
  const r = await fetch(`${YT_API}/videos?${new URLSearchParams({ part: 'snippet,contentDetails,status,statistics', id: ids.join(','), key: CONFIG.youtubeApiKey })}`);
  if (!r.ok) throw new Error(`YouTube details failed (${r.status})`);
  return ((await r.json()).items || []).map((v) => ({
    id: v.id,
    title: v.snippet.title,
    channel: v.snippet.channelTitle,
    description: v.snippet.description,
    durationMs: parseIsoDuration(v.contentDetails.duration),
    restriction: v.contentDetails.regionRestriction,
    embeddable: v.status?.embeddable,
    views: Number(v.statistics?.viewCount || 0),
  }));
}

// Labels deliver recordings to YouTube with a fixed description. YouTube finds them by
// recording code, or by that description, so the first search is usually enough.
async function findSameRecording(song) {
  const queries = [
    song.isrc && { q: song.isrc, byCode: true },
    { q: labelQuery(song), byCode: false },
    { q: plainQuery(song), byCode: false },
  ].filter(Boolean);
  for (const { q, byCode } of queries) {
    const items = await youtubeSearch({ videoEmbeddable: 'true', maxResults: '10', q });
    const best = pickSameRecording(song, await videoDetails(items.map((it) => it.id.videoId)), byCode);
    if (best) return best;
  }
  return null;
}

// `problem` says why the song can't be added: 'unknown' (TIDAL has no such song),
// 'lookup' (TIDAL can't be asked right now), or 'search' (YouTube can't be searched right now).
async function tidalExact(ref) {
  const known = knownTidal(ref);
  if (known) return tidalItem(ref, known);
  const base = { source: 'tidal', ref };
  let song;
  try { song = await askTidal(ref); } catch { return { ...base, problem: 'lookup' }; }
  if (!song) return { ...base, problem: 'unknown' };
  const v = song.version && !normalize(song.title).includes(normalize(song.version)) ? ` (${song.version})` : '';
  const title = `${song.title}${v}`.slice(0, 200);
  const artist = song.artists.join(', ').slice(0, 200);
  let best;
  try { best = await findSameRecording(song); } catch { return { ...base, title, artist, problem: 'search' }; }
  if (!best) return { ...base, title, artist, ytMatch: 'none' };
  const found = { title, artist, exact: true, match: { id: best.id, durationMs: best.durationMs } };
  rememberTidal(ref, found);
  return tidalItem(ref, found);
}

// The YouTube version for a song that is already in the queue without one.
// Returns a video id, 'none', or null if it can't be looked up right now.
export async function matchFor(item) {
  if (item.source !== 'tidal' || tidalNeedsName()) return item.title ? findYouTubeMatch(item) : 'none';
  const m = await tidalExact(item.ref);
  return m.problem === 'unknown' ? 'none' : m.ytMatch || null;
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
  else if (source === 'tidal') meta = await (tidalNeedsName() ? tidalByName(ref, extra.title) : tidalExact(ref));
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
