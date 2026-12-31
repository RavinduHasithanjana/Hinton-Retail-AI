// Only cache the offline notice. Stock and account data must always come from the server.
const cacheName = 'hinton-mobile-v1';
self.addEventListener('install', (event) =>
  event.waitUntil(caches.open(cacheName).then((cache) => cache.add('/offline.html'))),
);
self.addEventListener('fetch', (event) => {
  if (
    event.request.mode === 'navigate' &&
    !new URL(event.request.url).pathname.startsWith('/api/')
  ) {
    event.respondWith(fetch(event.request).catch(() => caches.match('/offline.html')));
  }
});
