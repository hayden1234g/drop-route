// Makes the site installable as an app and lets it open on a bad connection.
// Only this site's own files are cached; live data always comes from the network.
// Newest version first; if the network hasn't answered in 2.5 s (or is down), the saved copy opens instead.
const CACHE = "drop-route-v2";
const SHELL = ["./", "index.html", "icon-pin.png", "manifest.webmanifest"];
const WAIT_MS = 2500;

self.addEventListener("install", e => {
  e.waitUntil(caches.open(CACHE).then(c => Promise.all(SHELL.map(u => c.add(u).catch(() => {})))));
  self.skipWaiting();
});
self.addEventListener("activate", e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener("fetch", e => {
  const req = e.request;
  if (req.method !== "GET" || new URL(req.url).origin !== location.origin) return;
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const net = fetch(req).then(r => { if (r.ok) cache.put(req, r.clone()); return r; });
    const first = await Promise.race([net.catch(() => null), new Promise(res => setTimeout(res, WAIT_MS))]);
    if (first) return first;
    const saved = await cache.match(req, { ignoreSearch: req.mode === "navigate" })
      || (req.mode === "navigate" ? await cache.match("index.html") : null);
    return saved || net;
  })());
});
