// Looks up song details when a song is added. Every lookup is best-effort:
// a song can always be added; missing details are filled in later by whoever plays it.
import { CONFIG } from './config.js';
import { spotifyLoggedIn } from './spotifyAuth.js';
import { spotifyTrackMeta, spotifySearch } from './sources/spotify.js';

const YT_API = 'https://www.googleapis.com/youtube/v3';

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

// Finds the YouTube version of a Spotify song for phones without Spotify Premium.
// Prefers official audio uploads whose length matches the Spotify song, so the shared
// timeline (which follows the Spotify length) fits the YouTube version too.
// Returns a video id, 'none' if nothing suitable was found, or null if the lookup failed.
export async function findYouTubeMatch({ title, artist, durationMs }) {
  if (!CONFIG.youtubeApiKey || !title) return null;
  try {
    const q = [artist, title].filter(Boolean).join(' - ') + (durationMs ? ' audio' : '');
    const r = await fetch(`${YT_API}/search?${new URLSearchParams({ part: 'snippet', type: 'video', videoEmbeddable: 'true', maxResults: '8', q, key: CONFIG.youtubeApiKey })}`);
    if (!r.ok) return null;
    const items = (await r.json()).items || [];
    if (!items.length) return 'none';
    const ids = items.map((it) => it.id.videoId);
    const v = await fetch(`${YT_API}/videos?${new URLSearchParams({ part: 'contentDetails,status', id: ids.join(','), key: CONFIG.youtubeApiKey })}`);
    if (!v.ok) return ids[0];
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
        return { id: it.id.videoId, score, off: durationMs && len ? Math.abs(len - durationMs) : 0 };
      })
      .filter(Boolean)
      .sort((a, b) => a.score - b.score);
    const best = scored.find((x) => x.off <= 15000) || null; // more than 15 s off would end or cut badly
    return best ? best.id : 'none';
  } catch {
    return null;
  }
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
  else meta = { source, ref };
  if (source === 'spotify' && !meta.title && extra.title) meta.title = extra.title.slice(0, 200);
  if (source === 'spotify' && CONFIG.youtubeApiKey && meta.title) {
    const m = await findYouTubeMatch(meta);
    if (m !== null) meta.ytMatch = m;
  }
  if (source === 'tidal' && extra.title) meta.title = extra.title.slice(0, 200);
  if (source === 'tidal' && extra.durationMs) meta.durationMs = extra.durationMs;
  return meta;
}

export function searchAvailable() {
  return { spotify: spotifyLoggedIn(), youtube: !!CONFIG.youtubeApiKey };
}

export async function search(q) {
  const jobs = [];
  if (spotifyLoggedIn()) jobs.push(spotifySearch(q).catch(() => []));
  if (CONFIG.youtubeApiKey) {
    jobs.push(fetch(`${YT_API}/search?${new URLSearchParams({ part: 'snippet', type: 'video', maxResults: '8', q, key: CONFIG.youtubeApiKey })}`)
      .then((r) => r.json())
      .then((j) => (j.items || []).map((it) => ({
        source: 'youtube', ref: it.id.videoId, title: decodeEntities(it.snippet.title), artist: decodeEntities(it.snippet.channelTitle), thumb: ytThumb(it.id.videoId),
      })))
      .catch(() => []));
  }
  const lists = await Promise.all(jobs);
  // interleave so both services show near the top
  const out = [];
  for (let i = 0; lists.some((l) => i < l.length); i++) lists.forEach((l) => l[i] && out.push(l[i]));
  return out;
}

function decodeEntities(s) {
  const t = document.createElement('textarea');
  t.innerHTML = s;
  return t.value;
}
