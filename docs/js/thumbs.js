// Song pictures may only come from YouTube's and Spotify's image servers. Anyone with a Jam's
// code can add songs, and a picture from any other address would show its owner the internet
// address of every phone in the Jam. database.rules.json enforces the same list.
const ALLOWED = /^https:\/\/(i\.ytimg\.com|[a-z0-9-]+\.scdn\.co|[a-z0-9-]+\.spotifycdn\.com)\//;

export function safeThumb(url) {
  return typeof url === 'string' && url.length <= 500 && ALLOWED.test(url) ? url : undefined;
}
