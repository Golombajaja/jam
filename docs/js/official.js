// Finds the official YouTube upload of a recommended song, almost always without a search.
//
// YouTube allows about 100 searches a day for all of Jam together, but 10,000 other questions.
// So Jam looks the song up in the list of videos on the artist's own channel instead.
import { youtubeList, youtubeSearch, videoDetails, youtubeSearchesUsedUp } from './meta.js';
import { normalize, blockedIn, officialUpload, songOf, titleKey } from './match.js';

const PAGES = 6;         // 50 videos each: enough for the songs of nearly every artist
const MIN_FANS = 1000;   // a channel found by guessing its name must have this many subscribers
const KEEP_MS = 7 * 24 * 60 * 60 * 1000;
const KEY = 'jam.channels';
const HERE = /-([A-Z]{2})$/.exec(navigator.language || '')?.[1]; // the country, if the phone says it

const uploads = new Map(); // channel id → pages of its videos

function memory() {
  try {
    const all = JSON.parse(localStorage.getItem(KEY)) || {};
    return Object.fromEntries(Object.entries(all).filter(([, v]) => Date.now() - v.at < KEEP_MS).slice(-300));
  } catch {
    return {};
  }
}

function remember(artist, channel) {
  try { localStorage.setItem(KEY, JSON.stringify({ ...memory(), [artist]: { ...channel, at: Date.now() } })); } catch { /* full */ }
}

const plain = (s) => normalize(s).replace(/ /g, '');

function belongsTo(channel, artist) {
  const c = plain(channel.snippet.title);
  const n = plain(artist);
  return !!n && [n, `${n}vevo`, `${n}official`, `official${n}`, `${n}music`, `${n}tv`].includes(c);
}

// The artist's own channel: { id, listed }, with an empty id if none was found. links: addresses that
// the music database lists for the artist. Without one, the channel is found by its name.
async function channelOf(artist, links = []) {
  const known = memory()[artist];
  if (known) return known;
  const part = 'snippet,statistics';
  const asked = [];
  for (const link of links) {
    const id = /youtube\.com\/channel\/(UC[\w-]{22})/.exec(link)?.[1];
    const handle = /youtube\.com\/@([^/?#]+)/.exec(link)?.[1];
    const user = /youtube\.com\/user\/([^/?#]+)/.exec(link)?.[1];
    if (id) { remember(artist, { id, listed: true }); return { id, listed: true }; }
    if (handle) asked.push({ forHandle: decodeURIComponent(handle) }); else if (user) asked.push({ forUsername: user });
  }
  const name = plain(artist).replace(/[^a-z0-9._-]/g, '');
  if (name.length > 1) asked.push({ forHandle: name }, { forHandle: `${name}official` }, { forHandle: `${name}vevo` });
  const found = { id: '', listed: false };
  for (const q of asked) {
    const c = (await youtubeList('channels', { part, ...q })).items?.[0];
    if (c && belongsTo(c, artist) && Number(c.statistics?.subscriberCount || 0) >= MIN_FANS) { found.id = c.id; break; }
  }
  remember(artist, found);
  return found;
}

// The videos of a channel, newest first, page by page. What was read is kept while Jam is open.
async function* pagesOf(channelId) {
  if (!uploads.has(channelId)) uploads.set(channelId, []);
  const pages = uploads.get(channelId);
  for (let i = 0; i < PAGES; i++) {
    if (!pages[i]) {
      pages[i] = Promise.resolve(pages[i - 1]).then((before) => youtubeList('playlistItems', {
        part: 'snippet', playlistId: `UU${channelId.slice(2)}`, ...(before && { pageToken: before.next }),
      })).then((r) => ({
        next: r.nextPageToken,
        videos: (r.items || []).map((x) => ({ id: x.snippet.resourceId.videoId, title: x.snippet.title, channel: x.snippet.channelTitle })),
      }));
      pages[i].catch(() => { pages.length = 0; }); // ask again next time
    }
    const page = await pages[i];
    yield page.videos;
    if (!page.next) return;
  }
}

function best(song, videos) {
  let top = null;
  for (const v of videos) {
    if (blockedIn(v.restriction, HERE)) continue;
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
  if (!channel.id) return null;
  const want = titleKey(song.title);
  if (!want) return null;
  for await (const videos of pagesOf(channel.id)) {
    const maybe = videos.filter((v) => ` ${normalize(v.title)} `.includes(` ${want} `));
    if (!maybe.length) continue;
    const details = await videoDetails(maybe.map((x) => x.id));
    const v = best(song, details.map((x) => ({ ...x, trusted: channel.listed })));
    if (v) return playable(song, v);
  }
  return null;
}

// The artist's best-known song that isn't in `avoid` (title keys): for artists whose channel
// doesn't have the song asked for, which is common for jazz, classics and small scenes.
export async function hitFromOwnChannel(song, avoid) {
  const channel = await channelOf(song.leadArtist || song.artist, song.links);
  if (!channel.id) return null;
  const artist = song.leadArtist || song.artist;
  const all = [];
  for await (const videos of pagesOf(channel.id)) all.push(...videos);
  const named = all.filter((v) => /\b(?:offici?al|offizielle[sr]?|officiel(?:le)?)\b.*\b(?:video|audio|visuali[sz]er|clip|musikvideo)\b/i.test(v.title))
    .map((v) => ({ ...v, song: { ...song, durationMs: undefined, artist, title: songOf({ source: 'youtube', title: v.title, artist }).title } }))
    .filter((v) => titleKey(v.song.title) && !normalize(v.song.title).startsWith(normalize(artist)) && !avoid.has(titleKey(v.song.title)));
  if (!named.length) return null;
  const details = new Map((await videoDetails(named.slice(-50).map((v) => v.id))).map((v) => [v.id, v]));
  const good = named.filter((v) => details.has(v.id) && officialUpload(v.song, { ...details.get(v.id), trusted: channel.listed }) !== null)
    .sort((x, y) => details.get(y.id).views - details.get(x.id).views);
  return good.length ? playable(good[0].song, details.get(good[0].id)) : null;
}

// With one of the few searches: for the first song, but whatever else turns up is used too.
export async function fromSearch(songs) {
  if (youtubeSearchesUsedUp()) return [];
  const [first] = songs;
  const items = await youtubeSearch({ videoEmbeddable: 'true', maxResults: '50', q: `"Provided to YouTube by" ${first.leadArtist || first.artist} ${first.title}` });
  const videos = await videoDetails(items.map((it) => it.id.videoId));
  return songs.map((song) => { const v = best(song, videos); return v && playable(song, v); }).filter(Boolean);
}
