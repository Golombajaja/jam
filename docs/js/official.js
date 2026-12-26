// Finds the official YouTube upload of a recommended song, almost always without a search.
//
// YouTube allows about 100 searches a day for all of Jam together, but 10,000 other questions.
// So Jam looks the song up in the list of videos on the artist's own channel instead.
import { youtubeList, youtubeSearch, videoDetails, youtubeSearchesUsedUp } from './meta.js';
import { artistNames, normalize, officialUpload, songOf, titleKey, mainArtist } from './match.js';

const PAGES = 6;         // 50 videos each: enough for the songs of nearly every artist
const MIN_FANS = 1000;   // a channel found by guessing its name must have this many subscribers
const KEEP_MS = 7 * 24 * 60 * 60 * 1000;
const KEY = 'jam.channels';

const uploads = new Map(); // channel id → its videos, as long as Jam is open

function memory() {
  try {
    const all = JSON.parse(localStorage.getItem(KEY)) || {};
    return Object.fromEntries(Object.entries(all).filter(([, v]) => Date.now() - v.at < KEEP_MS).slice(-300));
  } catch {
    return {};
  }
}

function remember(artist, id) {
  try { localStorage.setItem(KEY, JSON.stringify({ ...memory(), [artist]: { id, at: Date.now() } })); } catch { /* full */ }
}

const plain = (s) => normalize(s).replace(/ /g, '');

function belongsTo(channel, artist) {
  const c = plain(channel.snippet.title);
  const n = plain(artist);
  return !!n && [n, `${n}vevo`, `${n}official`, `official${n}`, `${n}music`, `${n}tv`].includes(c);
}

// The id of the artist's own channel, or '' if none was found. links: addresses listed for the artist.
async function channelOf(artist, links = []) {
  const known = memory()[artist];
  if (known) return known.id;
  const part = 'snippet,statistics';
  const asked = [];
  for (const link of links) {
    const id = /youtube\.com\/channel\/(UC[\w-]{22})/.exec(link)?.[1];
    const handle = /youtube\.com\/@([^/?#]+)/.exec(link)?.[1];
    const user = /youtube\.com\/user\/([^/?#]+)/.exec(link)?.[1];
    if (id) asked.push({ id }); else if (handle) asked.push({ forHandle: decodeURIComponent(handle) }); else if (user) asked.push({ forUsername: user });
  }
  const name = plain(artist).replace(/[^a-z0-9._-]/g, '');
  if (name.length > 1) asked.push({ forHandle: name }, { forHandle: `${name}official` }, { forHandle: `${name}vevo` });
  let found = '';
  for (const q of asked) {
    const c = (await youtubeList('channels', { part, ...q })).items?.[0];
    if (c && belongsTo(c, artist) && Number(c.statistics?.subscriberCount || 0) >= MIN_FANS) { found = c.id; break; }
  }
  remember(artist, found);
  return found;
}

async function videosOf(channelId) {
  if (uploads.has(channelId)) return uploads.get(channelId);
  const all = [];
  let pageToken;
  for (let i = 0; i < PAGES; i++) {
    const r = await youtubeList('playlistItems', { part: 'snippet', playlistId: `UU${channelId.slice(2)}`, ...(pageToken && { pageToken }) });
    all.push(...(r.items || []).map((x) => ({ id: x.snippet.resourceId.videoId, title: x.snippet.title, channel: x.snippet.channelTitle })));
    pageToken = r.nextPageToken;
    if (!pageToken) break;
  }
  uploads.set(channelId, all);
  return all;
}

function best(song, videos) {
  let top = null;
  for (const v of videos) {
    const penalty = officialUpload(song, v);
    if (penalty !== null && (!top || penalty < top.penalty)) top = { ...v, penalty };
  }
  return top;
}

const playable = (song, v) => ({
  source: 'youtube', ref: v.id, title: song.title, artist: song.artist, durationMs: v.durationMs, thumb: `https://i.ytimg.com/vi/${v.id}/mqdefault.jpg`,
});

// Without a search. Returns a song ready for the queue, or null.
export async function fromOwnChannel(song) {
  const artist = song.leadArtist || song.artist;
  const channel = await channelOf(artist, song.links);
  if (!channel) return null;
  const want = titleKey(song.title);
  const names = artistNames(song.artist);
  const maybe = (await videosOf(channel)).filter((v) => titleKey(songOf({ source: 'youtube', title: v.title, artist: v.channel }).title) === want
    || titleKey(v.title).includes(want));
  if (!maybe.length || !names.length) return null;
  const v = best(song, await videoDetails(maybe.slice(0, 50).map((x) => x.id)));
  return v && playable(song, v);
}

// With one of the few searches.
export async function fromSearch(song) {
  if (youtubeSearchesUsedUp()) return null;
  const items = await youtubeSearch({ videoEmbeddable: 'true', maxResults: '25', q: `${mainArtist(song.artist)} ${song.title}` });
  const v = best(song, await videoDetails(items.map((it) => it.id.videoId)));
  return v && playable(song, v);
}
