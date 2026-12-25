// Offline-Zwischenspeicher: erst Netz (damit Updates ankommen), sonst gespeicherte Kopie.
const V = 'eh-v2';
const FILES = ['./', './index.html', './manifest.json', './icon-192.png', './icon-512.png', './apple-touch-icon.png',
  '/fonts/fonts.css', '/fonts/Inter-300-latin.woff2', '/fonts/Inter-300-latin-ext.woff2',
  '/fonts/PlayfairDisplay-600-latin.woff2', '/fonts/PlayfairDisplay-600-latin-ext.woff2'];
self.addEventListener('install', e => { e.waitUntil(caches.open(V).then(c => c.addAll(FILES)).then(() => self.skipWaiting())); });
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== V).map(k => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET') return;
  e.respondWith(fetch(e.request,{cache:'no-cache'}).then(r => { const cp = r.clone(); caches.open(V).then(c => c.put(e.request, cp)); return r; })
    .catch(() => caches.match(e.request).then(m => m || caches.match('./index.html'))));
});
