// Chooses the songs that keep a Jam going after its queue. Pure functions, so they are unit-tested.
//
// It works like the "radio" of the streaming services: songs that the same people listen to
// together are similar. Every recent song of the Jam brings its own list of similar songs, and
// the lists are combined: a song that several of them suggest fits the Jam as a whole.
import { unwantedVersion, titleKey, mainArtist, artistNames, songOf } from './match.js';

export const LOOKAHEAD = 2;       // recommended songs kept ready, so that Next works right away
export const REST_AFTER = 40;     // this many in a row without anyone doing anything: ask first
const SEEDS = 6;
const ARTIST_GAP = 4;             // songs until the same artist may come again

export function upcoming(queue, currentId) {
  const i = queue.findIndex((q) => q.id === currentId);
  return queue.slice(i + 1).filter((q) => !q.unplayable);
}

// Is a recommended song needed now? The songs people added always come first.
export function songsMissing(queue, currentId) {
  if (!queue.some((q) => q.id === currentId)) return 0;
  const next = upcoming(queue, currentId);
  return next.some((q) => !q.rec) ? 0 : Math.max(0, LOOKAHEAD - next.length);
}

// Recommended songs since a person last added one or used the switch (at `since`).
export function inARow(queue, since = 0) {
  let n = 0;
  for (let i = queue.length - 1; i >= 0 && queue[i].rec && (queue[i].addedAt || 0) > since; i--) n++;
  return n;
}

// Position for a song a person adds: before the recommended songs waiting at the end.
export function indexForAdded(queue, currentId) {
  const cur = queue.findIndex((q) => q.id === currentId);
  let i = queue.length;
  while (i - 1 > cur && queue[i - 1].rec) i--;
  return i;
}

// The same key on every phone for "the song after this one": the database then accepts only one.
export function keyAfter(id) {
  let [a, b] = [0x811c9dc5, 0x1000193];
  for (const c of String(id)) {
    a = Math.imul(a ^ c.charCodeAt(0), 0x01000193) >>> 0;
    b = Math.imul(b ^ c.charCodeAt(0), 0x5bd1e995) >>> 0;
  }
  return `rec${a.toString(36)}${b.toString(36)}`;
}

// The songs that say what this Jam sounds like, most important first. Songs people chose count;
// recommended ones only if there is nothing else, or the music would drift away from the Jam.
export function pickSeeds(queue) {
  const known = queue.filter((q) => q.title && !q.unplayable);
  const chosen = known.filter((q) => !q.rec);
  const recent = (chosen.length ? chosen : known).slice(-SEEDS).reverse();
  const seen = new Set();
  return recent.map((q, i) => ({ id: q.id, ...songOf(q), weight: 0.85 ** i }))
    .filter((s) => { const k = `${titleKey(s.title)}|${mainArtist(s.artist)}`; return !seen.has(k) && seen.add(k); });
}

// lists: [{ weight, songs: [{ title, artist, score, ... }] }], each sorted by similarity.
// avoid: titles that were already played, are waiting, or were removed.
export function rankSongs(lists, { avoid = [], random = Math.random } = {}) {
  const taken = new Set(avoid.map((s) => titleKey(s.title)).filter(Boolean));
  const all = new Map();
  for (const { weight, songs } of lists) {
    const top = songs[0]?.score || 1;
    songs.forEach((s, rank) => {
      const title = titleKey(s.title);
      if (!title || taken.has(title) || unwantedVersion(s.title)) return;
      const key = `${title}|${mainArtist(s.artist)}`;
      const entry = all.get(key) || { ...s, points: 0, votes: 0 };
      // The place in the list matters most; how clear the similarity is refines it.
      entry.points += weight * (10 / (10 + rank)) * (0.5 + 0.5 * Math.sqrt(Math.min(1, (s.score || 0) / top)));
      entry.votes++;
      all.set(key, entry);
    });
  }
  return [...all.values()]
    // A little chance, so that the same songs don't lead to the same evening every time.
    .map((s) => ({ ...s, points: s.points * (1 + 0.25 * (s.votes - 1)) * (0.85 + 0.3 * random()) }))
    .sort((a, b) => b.points - a.points);
}

// Orders the songs so that an artist only returns after a few others. `before`: artists of the last songs.
export function spreadArtists(songs, before = [], gap = ARTIST_GAP) {
  const recent = before.map(mainArtist).filter(Boolean);
  const left = [...songs];
  const out = [];
  while (left.length) {
    const near = new Set(recent.slice(-gap));
    const i = left.findIndex((s) => !artistNames(s.artist).some((n) => near.has(n)));
    if (i < 0) break; // only artists that were just played: better look for others
    const [s] = left.splice(i, 1);
    recent.push(mainArtist(s.artist));
    out.push(s);
  }
  return out;
}
