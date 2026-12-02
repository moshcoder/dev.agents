// Minimal offline shell: cache the CSS and icon; pages always go to the network.
const C = 'devagents-v1';
self.addEventListener('install', (e) => e.waitUntil(caches.open(C).then((c) => c.addAll(['/css/profullstack.css', '/css/modern.css', '/app.css', '/icon.svg']))));
self.addEventListener('fetch', (e) => {
  const u = new URL(e.request.url);
  if (e.request.method === 'GET' && (u.pathname.startsWith('/css/') || u.pathname === '/app.css' || u.pathname === '/icon.svg')) {
    e.respondWith(caches.match(e.request).then((r) => r || fetch(e.request)));
  }
});
