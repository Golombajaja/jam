# Jam – listen together, in sync

A phone web app (iPhone and Android) where 2 or more people hear the same music at
the same moment, wherever they are. Friends join with a link or QR code, no account needed.

| Source  | How it plays | Needs |
|---------|--------------|-------|
| YouTube | Inside Jam, kept in sync automatically | Nothing |
| Spotify | Jam remote-controls each person's own Spotify app and keeps it in sync | Spotify Premium; each listener's email added to the Spotify app (max 5, Spotify's rule) |
| TIDAL   | Each person presses play in TIDAL when Jam's countdown ends | TIDAL subscription |

TIDAL can't be controlled by other apps, and its developer player only plays 30-second previews,
which is why TIDAL songs use a countdown.

## How it works

- `docs/` is the whole app (static files, served by GitHub Pages).
- Shared state lives in a Firebase Realtime Database room `rooms/<CODE>`: the queue, who is
  in the Jam, and one playback record `{itemId, playing, positionMs, at}`. "At server time
  `at` the song was at `positionMs`." Every phone computes where the song should be now
  from Firebase's server clock and nudges its own player if it is off. Changes are made in
  transactions, so two people pressing Next at once skip one song.
- New songs start 1.5 s in the future (15 s for TIDAL), so every phone can buffer and starts together.
- Clean-up without a server (free on the Spark plan): `activity/<CODE>` holds the server time
  someone last had the Jam open (refreshed on join, when a song is added, and every 6 hours while
  open). Whenever someone starts a Jam, their phone deletes up to 20 Jams unused for more than
  40 days. The rules let anyone list and delete only those, so active Jams stay private.
- `database.rules.json` refuses unknown fields everywhere, so nothing but the app's own data can
  be stored, and an active Jam can't be wiped as a whole.

## Setup

1. Firebase: create a project, enable Authentication → Anonymous, create a Realtime Database,
   deploy the rules (`npx firebase deploy --only database --project <project-id>`, or paste
   `database.rules.json` into its Rules tab), register a web app and copy `firebaseConfig`.
2. Spotify: create an app at developer.spotify.com/dashboard (Web API), add the redirect URI
   `https://<github-user>.github.io/jam/`, and add each listener under User Management.
3. `node tools/configure.mjs --firebase '<firebaseConfig>' --spotify <clientId> [--youtube <key>]`
4. Push; GitHub Pages serves `main:/docs`.

## Tests

```
npm install
npx firebase emulators:start --only database,auth --project demo-jam   # needs Java 21+
node test/serve.mjs docs 8080
npm test   # links, timeline, database rules, end-to-end
```

The end-to-end tests run several simulated phones (iPhone and Android sizes) in one Jam
against the Firebase emulator, with YouTube and Spotify replaced by faithful mocks.
