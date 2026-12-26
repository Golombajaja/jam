# Jam – listen together, in sync

A phone web app (iPhone and Android) where 2 or more people hear the same music at
the same moment, wherever they are. Friends join with a link or QR code, no account needed.

| Source  | How it plays | Needs |
|---------|--------------|-------|
| YouTube | Inside Jam, kept in sync automatically | Nothing |
| Spotify | As its YouTube version, inside Jam | Nothing (optional sign-in, see below) |
| TIDAL   | As its YouTube version, inside Jam | The TIDAL lookup below; without it, the song's name typed when adding the link |

TIDAL can't be controlled by other apps, and its developer player only plays 30-second previews,
which is why TIDAL songs play as their YouTube version.

To find exactly the same recording from the link alone, Jam asks a small lookup service for the song's
title, version, artists, album, length and recording code (ISRC): see [tidal-lookup](tidal-lookup/README.md).
It then only accepts a video that the label delivered to YouTube, or one on the artist's own channel, whose
title, version, artist and length all agree (`docs/js/match.js`). If there is none, Jam says so instead of
playing another version. Without the lookup, the name is typed and the best search result is used. Each
phone remembers what it found for 30 days.

Optional Spotify sign-in: with a `spotifyClientId`, Jam remote-controls each signed-in person's own
Spotify app instead. Spotify allows this only for people with Premium whose email you added by hand
(max 5), or for registered businesses it has verified. For a Jam that anyone can use, leave it empty,
otherwise strangers see a Connect Spotify button that fails for them.

YouTube allows about 100 searches a day for the whole app. A search by name uses one, and so does adding
a Spotify link. A TIDAL link uses one to three. Pasted YouTube links don't. When they run out, the app says so and when they come back.

## How it works

- `docs/` is the whole app (static files, served by GitHub Pages).
- Shared state lives in a Firebase Realtime Database room `rooms/<CODE>`: the queue, who is
  in the Jam, and one playback record `{itemId, playing, positionMs, at}`. "At server time
  `at` the song was at `positionMs`." Every phone computes where the song should be now
  from Firebase's server clock. It lines itself up at the start of each song, and after that only
  if it is 30 s or more off. The playback speed is never changed. Changes are made in
  transactions, so two people pressing Next at once skip one song.
- A song that follows by itself begins exactly when the previous one ends. Every phone knows that
  moment in advance and loads the next song just before it, while the old one still plays: a locked
  iPhone puts the page to sleep as soon as there is no sound. Nothing waits for the network. The
  price is that the last moments of a song (as long as the phone takes to start one) are cut.
- Next and "Play now" start 1.5 s in the future, so every phone can buffer and starts together.
- Clean-up without a server (free on the Spark plan): `activity/<CODE>` holds the server time
  someone last had the Jam open (refreshed on join, when a song is added, and every 6 hours while
  open). Whenever someone starts a Jam, their phone deletes up to 20 Jams unused for more than
  40 days. The rules let anyone list and delete only those, so active Jams stay private.
- `database.rules.json` refuses unknown fields everywhere, so nothing but the app's own data can
  be stored, and an active Jam can't be wiped as a whole.
- Privacy: song pictures may only come from YouTube's and Spotify's image servers (`docs/js/thumbs.js`
  and the rules hold the same list), a Jam unused for 40 days can't be read any more even before it
  is deleted, and leaving a Jam takes your name off the songs you added.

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
npm test   # links, timeline, song-start sync, database rules, end-to-end
```

The end-to-end tests run several simulated phones (iPhone and Android sizes) in one Jam
against the Firebase emulator, with YouTube and Spotify replaced by faithful mocks.
