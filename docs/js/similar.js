// Finds songs that fit the Jam, ready to be played.
//
// Which songs go together comes from ListenBrainz, the open music data of the non-profit
// MetaBrainz Foundation: songs that the same people listened to one after the other. It needs
// no account or key. Only names of songs in the queue are sent, never anything about people.
import { artistNames, normalize, titleKey, unwantedVersion, withoutGuests, songOf } from './match.js';
import { pickSeeds, rankSongs, spreadArtists } from './recommend.js';
import { fromOwnChannel, hitFromOwnChannel, fromSearch } from './official.js';
import { youtubeSearchesUsedUp } from './meta.js';

const LABS = 'https://labs.api.listenbrainz.org';
const API = 'https://api.listenbrainz.org/1';
// How ListenBrainz counts "listened to together". In a comparison on real songs this one, where
// a few very busy listeners can't dominate, fitted best, also for recent and for German songs.
const ALGORITHM = 'session_based_days_7500_session_300_contribution_5_threshold_15_limit_50_skip_30_top_n_listeners_1000';

const WANTED = 6;        // songs per lookup
const TRIES = 36;        // songs looked at on YouTube before giving up
const AT_ONCE = 6;
const MAX_SEARCHES = 2;  // of YouTube's few daily searches, only if nothing was found without
const ENOUGH = 15;       // fewer similar songs than this: also ask for similar artists

async function ask(url, params) {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) for (const x of [v].flat()) q.append(k, x);
  const once = async () => {
    const r = await fetch(`${url}?${q}`, { signal: AbortSignal.timeout(12000) });
    if (!r.ok) throw new Error(`ListenBrainz answered ${r.status}`);
    return r.json();
  };
  // It turns away requests now and then when many arrive at once: try again a moment later.
  try { return await once(); } catch { await new Promise((resolve) => { setTimeout(resolve, 3000); }); return once(); }
}

const known = new Map(); // seed → its recording ids, as long as Jam is open

// A song's ids in the database. Popular songs have several.
async function recordingsOf(seed) {
  const text = `${withoutGuests(seed.artist)} ${withoutGuests(seed.title)}`.trim();
  if (known.has(text)) return known.get(text);
  const found = await ask(`${LABS}/recording-search/json`, { query: text.slice(0, 200) });
  const all = ` ${normalize(text)} `;
  const has = (words) => !!words && all.includes(` ${words} `);
  const fits = (r) => has(titleKey(r.recording_name) && normalize(r.recording_name.replace(/[([].*$/, ''))) && artistNames(r.artist_credit_name).some(has) && !unwantedVersion(r.recording_name);
  const ids = (Array.isArray(found) ? found : []).filter(fits).slice(0, 3).map((r) => r.recording_mbid);
  known.set(text, ids);
  return ids;
}

// Details of up to 50 recordings: names, length and the artist's own YouTube channel.
async function detailsOf(ids) {
  if (!ids.length) return {};
  return ask(`${API}/metadata/recording/`, { recording_mbids: ids.slice(0, 50).join(','), inc: 'artist' });
}

function describe(song, d) {
  const artists = d?.artist?.artists || [];
  return {
    ...song,
    title: d?.recording?.name || song.title,
    artist: d?.artist?.name || song.artist,
    durationMs: d?.recording?.length || undefined,
    leadArtist: artists[0]?.name,
    links: [artists[0]?.rels?.youtube].filter(Boolean),
  };
}

async function similarSongs(seeds) {
  const withIds = (await Promise.all(seeds.map(async (s) => ({ ...s, ids: await recordingsOf(s) })))).filter((s) => s.ids.length);
  if (!withIds.length) return { lists: [], ids: [] };
  const rows = await ask(`${LABS}/similar-recordings/json`, { recording_mbids: withIds.flatMap((s) => s.ids), algorithm: ALGORITHM });
  const lists = withIds.map((s) => ({
    weight: s.weight,
    songs: rows.filter((r) => s.ids.includes(r.reference_mbid) && r.recording_name)
      .map((r) => ({ mbid: r.recording_mbid, title: r.recording_name, artist: r.artist_credit_name, score: r.score }))
      .sort((a, b) => b.score - a.score),
  }));
  return { lists, ids: withIds.map((s) => ({ id: s.ids[0], weight: s.weight })) };
}

// For music with few listeners there, e.g. in dialect: well-known songs of similar artists.
async function songsOfSimilarArtists(ids) {
  const details = await detailsOf(ids.map((x) => x.id));
  const lists = await Promise.all(ids.slice(0, 3).map(async ({ id, weight }) => {
    const artist = details[id]?.artist?.artists?.[0]?.artist_mbid;
    if (!artist) return null;
    const found = await ask(`${API}/lb-radio/artist/${artist}`, { mode: 'easy', max_similar_artists: 8, max_recordings_per_artist: 3, pop_begin: 60, pop_end: 100 }).catch(() => ({}));
    const rows = Object.values(found).flat().filter((r) => r?.recording_mbid).sort((a, b) => (b.total_listen_count || 0) - (a.total_listen_count || 0)).slice(0, 25);
    const names = await detailsOf(rows.map((r) => r.recording_mbid));
    const songs = rows.filter((r) => names[r.recording_mbid]?.recording?.name)
      .map((r) => ({ mbid: r.recording_mbid, title: names[r.recording_mbid].recording.name, artist: names[r.recording_mbid].artist.name, score: r.total_listen_count }));
    return { weight: weight * 0.6, songs };
  }));
  return lists.filter(Boolean);
}

// Returns { songs, problem }: songs are ready for the queue, best first.
// problem: 'nothing' (none fits), 'searches' (today's YouTube searches are used up).
export async function findRecommended({ queue, removed = [] }) {
  const seeds = pickSeeds(queue);
  if (!seeds.length) return { songs: [], problem: 'nothing' };
  const { lists, ids } = await similarSongs(seeds);
  if (new Set(lists.flatMap((l) => l.songs.map((s) => s.mbid))).size < ENOUGH && ids.length) lists.push(...await songsOfSimilarArtists(ids).catch(() => []));

  const played = queue.map(songOf);
  const ranked = rankSongs(lists, { avoid: [...played, ...removed.map(songOf)] });
  const before = played.slice(-4).map((s) => s.artist);
  const order = spreadArtists(ranked, before).slice(0, TRIES);
  const songs = [];
  const missed = [];
  let failure = null;
  const tried = new Set(queue.map((q) => q.ref));
  const take = (s) => { if (s && !tried.has(s.ref) && songs.length < WANTED) { tried.add(s.ref); songs.push(s); } };
  const details = await detailsOf(order.map((s) => s.mbid)).catch(() => ({})); // the names alone are enough to go on
  for (let i = 0; i < order.length && songs.length < WANTED; i += AT_ONCE) {
    const some = order.slice(i, i + AT_ONCE).map((s) => describe(s, details[s.mbid]));
    const found = await Promise.all(some.map((s) => fromOwnChannel(s).catch((e) => { failure = e; return null; })));
    found.forEach((s, j) => (s ? take(s) : missed.push(some[j])));
  }
  if (songs.length < 2) {
    const avoid = new Set([...played, ...removed.map(songOf), ...songs].map((s) => titleKey(s.title)));
    const artists = [...new Map(missed.map((s) => [s.leadArtist || s.artist, s])).values()].slice(0, 12);
    (await Promise.all(artists.map((s) => hitFromOwnChannel(s, avoid).catch((e) => { failure = e; return null; })))).forEach(take);
  }
  for (let i = 0; !songs.length && i < Math.min(MAX_SEARCHES, missed.length); i++) {
    (await fromSearch(missed.slice(i)).catch((e) => { failure = e; return []; })).forEach(take);
  }
  // Some songs weren't on YouTube, so the same artist may have moved too close together.
  if (songs.length) { const spread = spreadArtists(songs, before, 3); return { songs: spread.length ? spread : songs, problem: '' }; }
  if (youtubeSearchesUsedUp()) return { songs, problem: 'searches' };
  if (failure) throw failure;
  return { songs, problem: 'nothing' };
}
