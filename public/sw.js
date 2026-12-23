const SHELL_CACHE = 'mi-spotify-shell-v2';
const MEDIA_CACHE = 'mi-spotify-offline-v1';
const SHELL_ASSETS = ['/', '/index.html', '/manifest.webmanifest'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE).then((cache) => cache.addAll(SHELL_ASSETS)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((k) => k !== SHELL_CACHE && k !== MEDIA_CACHE)
          .map((k) => caches.delete(k))
      )
    ).then(() => self.clients.claim())
  );
});

async function handleMediaRequest(request) {
  const cache = await caches.open(MEDIA_CACHE);
  const url = new URL(request.url);
  const fullKey = url.pathname + url.search;
  const cached = (await cache.match(fullKey)) || (await cache.match(url.pathname));
  if (cached) {
    const rangeHeader = request.headers.get('range');
    if (!rangeHeader) return cached;
    const buf = await cached.arrayBuffer();
    const total = buf.byteLength;
    const match = /bytes=(\d+)-(\d*)/.exec(rangeHeader);
    const start = match ? Number(match[1]) : 0;
    const end = match && match[2] ? Math.min(Number(match[2]), total - 1) : total - 1;
    const chunk = buf.slice(start, end + 1);
    return new Response(chunk, {
      status: 206,
      statusText: 'Partial Content',
      headers: {
        'Content-Range': `bytes ${start}-${end}/${total}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': String(chunk.byteLength),
        'Content-Type': cached.headers.get('Content-Type') || 'audio/mp4'
      }
    });
  }
  return fetch(request);
}

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;

  if (url.pathname.startsWith('/media/') || url.pathname === '/api/stream') {
    event.respondWith(handleMediaRequest(event.request));
    return;
  }

  if (url.pathname.startsWith('/api/')) {
    event.respondWith(fetch(event.request));
    return;
  }

  event.respondWith(
    fetch(event.request).then((res) => {
      if (res && res.status === 200 && event.request.method === 'GET') {
        const clone = res.clone();
        caches.open(SHELL_CACHE).then((c) => c.put(event.request, clone));
      }
      return res;
    }).catch(() => caches.match(event.request).then((c) => c || caches.match('/index.html')))
  );
});
