// Network first, so people always get the newest version; the cache only helps
// the app open when the connection is briefly gone.
const CACHE = 'jam-v2';

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k !== CACHE) await caches.delete(k);
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  const page = url.origin + url.pathname; // without ?r=CODE, so that no room codes pile up here
  e.respondWith((async () => {
    try {
      // Ask the server each time whether a file changed. Otherwise the browser may mix files of
      // the old and the new version for some minutes after an update, and Jam doesn't start.
      const res = await fetch(e.request, { cache: 'no-cache' });
      if (res.ok) {
        const copy = res.clone();
        e.waitUntil(caches.open(CACHE).then((c) => c.put(page, copy)));
        // The same for the browser's short-term memory, which doesn't ask this worker at all.
        const headers = new Headers(res.headers);
        headers.set('Cache-Control', 'no-cache');
        return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
      }
      return res;
    } catch {
      const hit = await caches.match(page);
      if (hit) return hit;
      throw new Error('offline');
    }
  })());
});
