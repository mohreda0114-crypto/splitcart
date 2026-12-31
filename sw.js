// SplitCart service worker. Bump CACHE when you ship a new build so phones pick it up.
const CACHE = 'splitcart-2026-12-31-1';
const SHELL = ['./', './index.html', './app.js', './app.css', './manifest.webmanifest', './icon-192.png', './icon-512.png'];

self.addEventListener('install', (event) => {
    event.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
    event.waitUntil(
        caches
            .keys()
            .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
            .then(() => self.clients.claim()),
    );
});

self.addEventListener('fetch', (event) => {
    const request = event.request;
    if (request.method !== 'GET') return;
    const url = new URL(request.url);
    if (url.origin !== self.location.origin) return;

    // The shell and the prices always try the network first, so a new build or a new data.json
    // shows up on the next open instead of sitting behind a cached copy for days.
    if (/\.(json|js|css|html)$/.test(url.pathname) || url.pathname.endsWith('/')) {
        event.respondWith(
            fetch(request)
                .then((res) => {
                    const copy = res.clone();
                    caches.open(CACHE).then((c) => c.put(request, copy));
                    return res;
                })
                .catch(() => caches.match(request)),
        );
        return;
    }

    // Everything else: the cached copy, refreshed in the background.
    event.respondWith(
        caches.match(request).then((cached) => {
            const fresh = fetch(request)
                .then((res) => {
                    const copy = res.clone();
                    caches.open(CACHE).then((c) => c.put(request, copy));
                    return res;
                })
                .catch(() => cached);
            return cached || fresh;
        }),
    );
});
