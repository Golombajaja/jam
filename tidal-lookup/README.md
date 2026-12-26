# TIDAL lookup

Tells Jam which song a TIDAL link is: title, version, artists, album, length and recording code.
TIDAL only answers apps that have a secret, and a secret can't be in a public website, so this small
service keeps it. It runs free on Cloudflare Workers, never sees anyone's TIDAL account, and stores
and logs nothing about visitors. Only Jam's own website can use it from a browser.

## Set it up (about 10 minutes, works on a phone)

Never put the Client Secret in this repository, in a chat or in a message. It belongs only in step 2.

1. **TIDAL:** sign in at [developer.tidal.com/dashboard](https://developer.tidal.com/dashboard) and create
   an app. Any name works, e.g. "Jam lookup". Open the app and leave its Client ID and Client Secret
   on the screen.
2. **Cloudflare:** open
   [this set-up page](https://deploy.workers.cloudflare.com/?url=https://github.com/Golombajaja/jam/tree/main/tidal-lookup),
   create a free account if you have none, and connect GitHub when asked. Paste the Client ID and the
   Client Secret into their fields, leave the rest as it is, and tap the deploy button.
3. Open the address you get, which ends in `.workers.dev`. It should say "The TIDAL lookup works."
4. Put that address (it is not secret) into `tidalLookupUrl` in `docs/js/config.js`.

## Without the button

```
cd tidal-lookup && npm install
npx wrangler deploy
npx wrangler secret put TIDAL_CLIENT_ID
npx wrangler secret put TIDAL_CLIENT_SECRET
```

Test: `node test/tidal-lookup.test.mjs` in the main folder.
