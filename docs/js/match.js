// Decides whether a YouTube video is the same recording as a song on TIDAL.
// Pure functions without network access, so they are unit-tested.
//
// Only two kinds of upload are trusted:
//  - the recording that the record label delivered to YouTube itself. Its description starts
//    with "Provided to YouTube by …" and lists the exact title, artists and album.
//  - an upload on the artist's own channel.
// Title including version, artist and length must all agree. When in doubt the answer is no:
// a missing song is better than a live or remixed version nobody asked for.

const MAX_OFF_MS = 2000; // the same recording differs by rounding only

export function normalize(s) {
  return String(s || '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
    .replace(/&/g, ' and ').replace(/['’‘`´]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

// Guests are credited differently everywhere, so they are not part of the title.
const GUESTS = /[([](?:feat|ft|featuring|with)\b\.?[^)\]]*[)\]]|\s(?:feat\.|ft\.|featuring)\s[^([]*/gi;
// Notes that don't say anything about which recording it is.
const REMASTER = /\b(?:(?:19|20)\d\d )?(?:digital(?:ly)? )?remaster(?:ed)?(?: version)?(?: (?:19|20)\d\d)?\b/g;
const NEUTRAL = /\b(?:album version|original version|original mix|bonus track|explicit(?: version)?)\b/g;

function titleWords(title) {
  const t = normalize(String(title || '').replace(GUESTS, ' '));
  const remaster = /\bremaster/.test(t);
  const words = new Set(t.replace(REMASTER, ' ').replace(NEUTRAL, ' ').split(' ').filter(Boolean));
  return { words, remaster };
}

const sameSet = (a, b) => a.size === b.size && [...a].every((x) => b.has(x));
const within = (a, b) => [...a].every((x) => b.has(x));

// Words that make it a different recording. Used where titles may differ in harmless details.
const VERSION = new Set(['live', 'unplugged', 'remix', 'rmx', 'mix', 'edit', 'extended', 'acoustic', 'instrumental', 'karaoke',
  'cover', 'tribute', 'demo', 'sped', 'speed', 'slowed', 'reverb', 'nightcore', '8d', 'orchestral', 'symphonic', 'piano', 'mono',
  'cappella', 'acapella', 'rerecorded', 'recorded', 'rehearsal', 'session', 'sessions', 'take', 'outtake', 'alternate', 'alternative',
  'short', 'long', 'clean', 'version', 'versions', 'reprise', 'medley', 'dub', 'vip', 'bootleg', 'mashup', 'stripped',
  'rework', 'reworked', 'refix', 'flip', 'reimagined', 'rendition']);
// "Song (Live at Wembley)" and "Song - Live" → the words of "Song"
const coreWords = (title) => titleWords(String(title || '').replace(/[([][^)\]]*[)\]]/g, ' ').replace(/\s[-–—]\s.*$/, '')).words;
const versionWords = (words) => new Set([...words].filter((w) => VERSION.has(w)));

const albumKey = (a) => normalize(String(a || '').replace(/[([][^)\]]*[)\]]/g, ' ')).replace(REMASTER, ' ').replace(/\b(?:deluxe|expanded)(?: edition| version)?\b/g, ' ').replace(/\s+/g, ' ').trim();

// The same album is often named slightly differently, e.g. "Live Aid" and "Queen at Live Aid".
function albumsAgree(a, b) {
  const [x, y] = [albumKey(a), albumKey(b)];
  if (!x || !y) return false;
  const [wx, wy] = [new Set(x.split(' ')), new Set(y.split(' '))];
  return x === y || (Math.min(wx.size, wy.size) >= 2 && (within(wx, wy) || within(wy, wx)));
}

// "Provided to YouTube by <label>", blank, "Title · Artist · Artist", blank, "Album", …
export function labelDelivery(description) {
  const lines = String(description || '').split('\n').map((l) => l.trim()).filter(Boolean);
  if (!/^Provided to YouTube by /.test(lines[0] || '') || !lines[1]) return null;
  const [title, ...artists] = lines[1].split(' · ');
  return { title, artists, album: lines[2] || '' };
}

// Finds label deliveries: YouTube searches descriptions too.
export function labelQuery(song) {
  return ['"Provided to YouTube by"', song.artists[0], song.title, song.version, song.album && `"${song.album.replace(/"/g, '')}"`].filter(Boolean).join(' ');
}

// Used last: also finds uploads on the artist's own channel.
export function plainQuery(song) {
  return [song.artists[0], song.title, song.version].filter(Boolean).join(' ');
}

const VIDEO_NOISE = /\b(?:official|music|video|audio|lyrics?|visuali[sz]er|hd|hq|4k|mv)\b/g;

// "MTV Unplugged", "One Kiss (Remixes)": if the album says so but the song doesn't, its version is unclear.
const ALBUM_HINT = /\b(?:live|unplugged|remix(?:es|ed)?|acoustic|instrumentals?|karaoke|demos?|sessions?)\b/;

// country: two letters, or empty if unknown.
export function blockedIn(restriction, country) {
  if (!restriction || !country) return false;
  return restriction.allowed ? !restriction.allowed.includes(country) : !!restriction.blocked?.includes(country);
}

function ownChannel(channel, artists) {
  const c = normalize(channel).replace(/ /g, '');
  return artists.find((a) => {
    const n = normalize(a).replace(/ /g, '');
    return n && (c === n || c === `${n}vevo` || c === `${n}official` || c === `official${n}`);
  });
}

// song: { title, version, artists, album, durationMs, country }.
// video: { id, title, channel, description, durationMs, embeddable, restriction }.
// byCode: the video was found by searching for the song's recording code (ISRC).
// Returns a penalty (0 = perfect), or null if it isn't confirmed to be the same recording.
export function sameRecording(song, video, byCode = false) {
  if (video.embeddable === false || !song.durationMs || !video.durationMs || blockedIn(video.restriction, song.country)) return null;
  const off = Math.abs(video.durationMs - song.durationMs);
  if (off > MAX_OFF_MS) return null;
  const want = titleWords([song.title, song.version].filter(Boolean).join(' '));
  if (!want.words.size) return null;
  let penalty = off / 1000;

  const label = labelDelivery(video.description);
  if (label) {
    const got = titleWords(label.title);
    const names = new Set(label.artists.map(normalize));
    const artistOk = song.artists.some((a) => names.has(normalize(a)));
    const sameAlbum = albumsAgree(song.album, label.album);
    if (!sameSet(want.words, got.words)) {
      // e.g. "Song (Live)" and "Song (Live at Wembley)": only with other proof, and never across versions
      const version = versionWords(want.words);
      const detailOnly = (within(want.words, got.words) || within(got.words, want.words))
        && sameSet(coreWords(song.title), coreWords(label.title)) && sameSet(version, versionWords(got.words));
      if (!detailOnly || !artistOk || !(byCode || (sameAlbum && version.size))) return null;
      penalty += 3;
    }
    // The artist's name may be written in another script; the recording code then settles it.
    if (!artistOk && !(byCode && off <= 1000)) return null;
    // Many concerts have a "Song (Live)": the album or the recording code tells them apart.
    if ((want.words.has('live') || want.words.has('unplugged')) && !sameAlbum && !byCode) return null;
    if (!sameAlbum) penalty += 1.5;
    if (want.remaster !== got.remaster) penalty += 0.5;
    if (!byCode) penalty += 1;
    return penalty;
  }

  if (!ownChannel(video.channel, song.artists) || off > 1000) return null;
  if (ALBUM_HINT.test(normalize(song.album)) && !versionWords(want.words).size) return null;
  let t = normalize(String(video.title || '').replace(GUESTS, ' ')).replace(VIDEO_NOISE, ' ').replace(/\s+/g, ' ').trim();
  for (const a of song.artists) if (t.startsWith(`${normalize(a)} `)) { t = t.slice(normalize(a).length + 1); break; }
  const clean = new Set([...want.words].filter((w) => !new RegExp(VIDEO_NOISE.source).test(w)));
  if (!sameSet(clean, titleWords(t).words)) return null;
  return penalty + 10;
}

export function pickSameRecording(song, videos, byCode = false) {
  let best = null;
  for (const v of videos) {
    const penalty = sameRecording(song, v, byCode);
    if (penalty !== null && (!best || penalty < best.penalty)) best = { ...v, penalty };
  }
  return best;
}
