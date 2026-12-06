/* Soloviiko Player service worker: app shell only. Never caches user books. */
const CACHE_PREFIX = 'soloviiko-pwa-shell-';
const VERSION = `${CACHE_PREFIX}v4`;
const SHELL = [
  './',
  './index.html',
  './manifest.webmanifest',
  './css/app.css',
  './js/app.js',
  './js/db.js',
  './js/opfs.js',
  './js/import.js',
  './js/solobook.js',
  './js/book-json.js',
  './js/hash.js',
  './js/m4b.js',
  './js/chapters.js',
  './js/player.js',
  './js/progress.js',
  './js/media-session.js',
  './vendor/sha256.js',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png'
];
const SHELL_PATHS = new Set(SHELL.map((entry) => new URL(entry, self.location.href).pathname));

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(VERSION)
      .then((cache) => cache.addAll(SHELL))
      .catch(async (error) => {
        // Never leave a half-filled cache behind for this version.
        await caches.delete(VERSION).catch(() => {});
        throw error;
      })
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(
      // Only stale caches owned by Soloviiko PWA; other apps on the same origin
      // keep theirs.
      keys.filter((key) => key.startsWith(CACHE_PREFIX) && key !== VERSION).map((key) => caches.delete(key))
    ))
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') self.skipWaiting();
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  const scope = new URL('./', self.location).pathname;
  if (!url.pathname.startsWith(scope)) return;

  if (request.mode === 'navigate') {
    event.respondWith(
      caches.match('./index.html').then((hit) => hit || fetch(request))
    );
    return;
  }

  // Cache only the declared shell. Books and anything else stay on the network
  // path (and books are never fetched by the SW anyway).
  if (!SHELL_PATHS.has(url.pathname)) return;

  event.respondWith(
    caches.match(request).then((hit) => {
      if (hit) return hit;
      return fetch(request).then((response) => {
        if (response.ok) {
          const copy = response.clone();
          caches.open(VERSION).then((cache) => cache.put(request, copy));
        }
        return response;
      });
    })
  );
});
