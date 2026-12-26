# TIDAL lookup

Tells Jam which song a TIDAL link is: title, version, artists, album, length and recording code.
TIDAL only answers apps that have a secret, and a secret can't be in a public website, so this small
service keeps it. It runs free on Cloudflare Workers, never sees anyone's TIDAL account, and stores
and logs nothing about visitors. Only Jam's own website can use it from a browser.

## Set it up (about 10 minutes, works on a phone)

Never put the Client Secret in this repository, in a chat or in a message. It belongs only in step 3.

1. **TIDAL:** sign in at [developer.tidal.com/dashboard](https://developer.tidal.com/dashboard) and create
   an app. Any name works, e.g. "Jam lookup". It has a Client ID and a Client Secret, used in step 3.
2. **Cloudflare, deploy:** open
   [this set-up page](https://deploy.workers.cloudflare.com/?url=https://github.com/Golombajaja/jam/tree/main/tidal-lookup),
   create a free account if you have none, connect GitHub when asked, and deploy. Leave everything as it
   is. If there is a "Protect with Cloudflare Access" switch, it must be off, or Jam can't reach the lookup.
3. **Cloudflare, add the two codes:** open the new worker (`jam-tidal-lookup`) → Settings → Variables and
   Secrets → Add. Choose the type **Secret**, name `TIDAL_CLIENT_ID`, and paste the Client ID. Add a second
   one named `TIDAL_CLIENT_SECRET` with the Client Secret. Then tap Deploy.
4. Open the worker's address, which ends in `.workers.dev`. It should say "The TIDAL lookup works."
5. Put that address (it is not secret) into `tidalLookupUrl` in `docs/js/config.js`.

The set-up page in step 2 deliberately doesn't ask for the codes. It copies this folder into a new GitHub
repository, and Cloudflare doesn't document whether typed values stay out of it.

## Without the button

```
cd tidal-lookup && npm install
npx wrangler deploy
npx wrangler secret put TIDAL_CLIENT_ID
npx wrangler secret put TIDAL_CLIENT_SECRET
```

Test: `node test/tidal-lookup.test.mjs` in the main folder.
