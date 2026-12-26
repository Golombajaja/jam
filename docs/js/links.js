// Turns a pasted or shared link into a queue item reference.
// Returns { source, ref } or { error }.

const YT_ID = /^[A-Za-z0-9_-]{11}$/;
const SP_ID = /^[A-Za-z0-9]{22}$/;
const TIDAL_SHORT = /^(?!\d+$)[A-Za-z0-9_-]{4,64}$/;

export function parseLink(input) {
  const text = String(input || '').trim();
  if (!text) return { error: 'Paste a link first.' };

  // Shared text often contains a title before the link ("Song – Artist https://…").
  const urlMatch = text.match(/(https?:\/\/[^\s]+|spotify:track:[A-Za-z0-9]+)/i);
  const candidate = urlMatch ? urlMatch[1] : text;

  const spUri = candidate.match(/^spotify:track:([A-Za-z0-9]{22})$/i);
  if (spUri) return { source: 'spotify', ref: spUri[1] };

  let url;
  try {
    url = new URL(candidate);
  } catch {
    return { error: "That doesn't look like a YouTube, Spotify or TIDAL link." };
  }
  const host = url.hostname.toLowerCase().replace(/^www\.|^m\./, '');
  const parts = url.pathname.split('/').filter(Boolean);

  if (host === 'youtu.be') {
    return ytResult(parts[0]);
  }
  if (host === 'youtube.com' || host === 'music.youtube.com' || host === 'youtube-nocookie.com') {
    if (url.searchParams.get('v')) return ytResult(url.searchParams.get('v'));
    if (['shorts', 'embed', 'live', 'v'].includes(parts[0])) return ytResult(parts[1]);
    if (url.searchParams.get('list')) return { error: 'Playlists are not supported yet. Share a single video.' };
    return { error: "That YouTube link doesn't point to a video." };
  }

  if (host === 'open.spotify.com' || host === 'play.spotify.com') {
    // /track/ID or /intl-de/track/ID or /embed/track/ID
    const i = parts.indexOf('track');
    if (i >= 0 && SP_ID.test(parts[i + 1] || '')) return { source: 'spotify', ref: parts[i + 1] };
    if (parts.some((p) => ['album', 'playlist', 'artist', 'episode', 'show'].includes(p))) {
      return { error: 'Only single Spotify songs are supported. Share a song, not an album or playlist.' };
    }
    return { error: "That Spotify link doesn't point to a song." };
  }
  if (host === 'spotify.link' || host === 'spotify.app.link') {
    return { error: 'This is a Spotify short link. In Spotify, tap Share → Copy link to get the full open.spotify.com link.' };
  }

  if (host === 'tidal.com' || host === 'listen.tidal.com' || host === 'link.tidal.com') {
    const i = parts.indexOf('track');
    if (i >= 0 && /^\d+$/.test(parts[i + 1] || '')) return { source: 'tidal', ref: parts[i + 1] };
    // A short link doesn't say which song it is, but the name typed with it does.
    if (host === 'link.tidal.com' && parts.length === 1 && TIDAL_SHORT.test(parts[0])) return { source: 'tidal', ref: parts[0] };
    return { error: "That TIDAL link doesn't point to a song." };
  }

  return { error: "That doesn't look like a YouTube, Spotify or TIDAL link." };
}

// A TIDAL ref is a track number, or the code of a link.tidal.com short link.
export function tidalUrl(ref) {
  return /^\d+$/.test(ref) ? `https://tidal.com/browse/track/${ref}` : `https://link.tidal.com/${encodeURIComponent(ref)}`;
}

function ytResult(id) {
  if (YT_ID.test(id || '')) return { source: 'youtube', ref: id };
  return { error: "That YouTube link doesn't point to a video." };
}
