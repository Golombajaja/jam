// Writes docs/js/config.js. Usage:
//   node tools/configure.mjs --firebase '<firebaseConfig JSON or JS object>' --spotify <clientId> [--youtube <apiKey>] [--tidal <lookup address>]
import fs from 'node:fs';
const args = Object.fromEntries(process.argv.slice(2).reduce((a, v, i, arr) => (v.startsWith('--') ? [...a, [v.slice(2), arr[i + 1]]] : a), []));
const prev = fs.readFileSync(new URL('../docs/js/config.js', import.meta.url), 'utf8');
let firebase = null;
if (args.firebase) {
  // accept the snippet exactly as the Firebase console shows it (JS object literal)
  const src = args.firebase.replace(/^[^{]*/, '').replace(/[^}]*$/, '');
  const obj = {};
  for (const m of src.matchAll(/["']?(\w+)["']?\s*:\s*["']([^"']*)["']/g)) obj[m[1]] = m[2];
  for (const k of ['apiKey', 'authDomain', 'databaseURL', 'projectId', 'appId']) {
    if (!obj[k]) throw new Error(`firebaseConfig is missing ${k}${k === 'databaseURL' ? ' (create the Realtime Database first, then copy the config again)' : ''}`);
  }
  firebase = obj;
}
const out = `// Settings filled in at deploy time. None of these values are secret:
// they are public identifiers that every web app ships to the browser.
export const CONFIG = {
  // Firebase web app config (Project settings → Your apps → Web).
  firebase: ${firebase ? JSON.stringify(firebase, null, 2).replace(/\n/g, '\n  ') : 'null'},
  // Spotify app Client ID (developer.spotify.com/dashboard).
  spotifyClientId: ${JSON.stringify(args.spotify || '')},
  // Optional: YouTube Data API v3 key, enables in-app YouTube search.
  youtubeApiKey: ${JSON.stringify(args.youtube || '')},
  // Address of the TIDAL lookup (see tidal-lookup/README.md), e.g. "https://jam-tidal-lookup.<name>.workers.dev".
  // Without it, people have to type the name of a TIDAL song.
  tidalLookupUrl: ${JSON.stringify(args.tidal || '')},
};
`;
fs.writeFileSync(new URL('../docs/js/config.js', import.meta.url), out);
console.log(out === prev ? 'unchanged' : out);
