/* GYMK Coach service worker.
   Cache only the public app shell. Never cache Supabase/Auth/API,
   signed/private videos, account data, or any cross-origin response. */
const CACHE = 'gymk-coach-shell-v1-20261226-pwa1';
const SHELL = [
  './',
  './index.html',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-192.png',
  './icons/icon-maskable-512.png'
];

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE)
      .then(cache => cache.addAll(SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(key => key !== CACHE).map(key => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

function isShellRequest(url) {
  if (url.origin !== self.location.origin) return false;
  const path = url.pathname;
  return path.endsWith('/') ||
    path.endsWith('/index.html') ||
    path.endsWith('/manifest.webmanifest') ||
    /\/icons\/icon-(maskable-)?(192|512)\.png$/.test(path);
}

function isCodeRequest(url) {
  if (url.origin !== self.location.origin) return false;
  return /\/(real|config)\.js$/.test(url.pathname);
}

async function networkFirst(request, fallbackUrl) {
  try {
    const response = await fetch(request, { cache: 'no-store' });
    if (response && response.ok) {
      const cache = await caches.open(CACHE);
      // Store code/shell under a clean URL so version query strings do not
      // accumulate or pin an old release.
      const clean = new URL(request.url);
      clean.search = '';
      clean.hash = '';
      cache.put(clean.toString(), response.clone()).catch(() => {});
    }
    return response;
  } catch (error) {
    const cached = await caches.match(request, { ignoreSearch: true });
    if (cached) return cached;
    if (fallbackUrl) {
      const fallback = await caches.match(fallbackUrl, { ignoreSearch: true });
      if (fallback) return fallback;
    }
    throw error;
  }
}

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);

  // All account/API/media traffic goes straight to the network and is
  // never written to Cache Storage.
  if (url.origin !== self.location.origin) return;
  if (/supabase|auth|rest|storage|functions/i.test(url.pathname)) return;

  if (request.mode === 'navigate') {
    event.respondWith(networkFirst(request, './index.html'));
    return;
  }

  if (isCodeRequest(url)) {
    event.respondWith(networkFirst(request));
    return;
  }

  if (isShellRequest(url)) {
    event.respondWith(networkFirst(request));
  }
});

self.addEventListener('message', event => {
  if (event.data && event.data.type === 'SKIP_WAITING') self.skipWaiting();
});
