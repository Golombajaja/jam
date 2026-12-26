# Jam – listen together, in sync

A phone web app (iPhone and Android) where 2 or more people hear the same music at
the same moment, wherever they are. Friends join with a link or QR code, no account needed.

| Source  | How it plays | Needs |
|---------|--------------|-------|
| YouTube | Inside Jam, kept in sync automatically | Nothing |
| Spotify | Jam remote-controls each person's own Spotify app and keeps it in sync | Spotify Premium; each listener's email added to the Spotify app (max 5, Spotify's rule) |
| TIDAL   | Its YouTube version plays inside Jam on every phone, kept in sync automatically | The song's name, typed when adding the link; a YouTube Data API key |

TIDAL can't be controlled by other apps, and its developer player only plays 30-second previews,
which is why TIDAL songs play as their YouTube version. TIDAL links don't reveal the song's name
to a website either, so it is typed once; each phone remembers it for 30 days.

## How it works

- `docs/` is the whole app (static files, served by GitHub Pages).
- Shared state lives in a Firebase Realtime Database room `rooms/<CODE>`: the queue, who is
  in the Jam, and one playback record `{itemId, playing, positionMs, at}`. "At server time
  `at` the song was at `positionMs`." Every phone computes where the song should be now
  from Firebase's server clock and nudges its own player if it is off. Changes are made in
  transactions, so two people pressing Next at once skip one song.
- New songs start 1.5 s in the future, so every phone can buffer and starts together.

## Setup

1. Firebase: create a project, enable Authentication → Anonymous, create a Realtime Database,
   paste `database.rules.json` into its Rules tab, register a web app and copy `firebaseConfig`.
2. Spotify: create an app at developer.spotify.com/dashboard (Web API), add the redirect URI
   `https://<github-user>.github.io/jam/`, and add each listener under User Management.
3. `node tools/configure.mjs --firebase '<firebaseConfig>' --spotify <clientId> [--youtube <key>]`
4. Push; GitHub Pages serves `main:/docs`.

## Tests

```
npm install
npx firebase emulators:start --only database,auth --project demo-jam   # needs Java 21+
node test/serve.mjs docs 8080
node test/links.test.mjs && node test/timeline.test.mjs && node test/e2e.mjs
```

The end-to-end tests run several simulated phones (iPhone and Android sizes) in one Jam
against the Firebase emulator, with YouTube and Spotify replaced by faithful mocks.
