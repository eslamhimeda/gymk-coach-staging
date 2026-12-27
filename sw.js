/* GYMK Coach service worker.
   Cache only the public app shell. Never cache Supabase/Auth/API,
   signed/private videos, account data, or any cross-origin response. */
const CACHE = 'gymk-coach-shell-v2-20261227-picker-touch1';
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
      .then(cache => Promise.all(SHELL.map(url =>
        fetch(new Request(url, { cache: 'no-store' })).then(response => {
          if (!response || !response.ok) throw new Error('Shell fetch failed: ' + url);
          return cache.put(url, response);
        })
      )))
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

async function cachedResponse(request, fallbackUrl) {
  const cached = await caches.match(request, { ignoreSearch: true });
  if (cached) return cached;
  if (fallbackUrl) return caches.match(fallbackUrl, { ignoreSearch: true });
  return null;
}

async function networkFirst(request, fallbackUrl) {
  const cachedPromise = cachedResponse(request, fallbackUrl);
  const networkPromise = fetch(request, { cache: 'no-store' }).then(async response => {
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
  });

  // On a slow phone connection, do not leave navigation/code hanging forever
  // when a shell copy exists. The network request still completes in the
  // background and refreshes the cache; controllerchange reloads once when
  // a new service worker takes over.
  const cached = await cachedPromise;
  if (!cached) return networkPromise;
  return Promise.race([
    networkPromise,
    new Promise(resolve => setTimeout(() => resolve(cached), 4500))
  ]).catch(() => cached);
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
