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
