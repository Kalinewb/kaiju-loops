// VibMngr service worker: keeps the app's own files (the "shell") so the app opens without a
// connection. It never touches /api/: your data always comes straight from your server.
//
// The build stamps the two lines below with this build's version and file list (web/sw-build.ts).
// Keep them exactly as they are, or the build stops with an error.
const BUILD = 'dev';
const BUILD_ASSETS = [];

const PREFIX = 'vibmngr-shell-';
const CACHE = PREFIX + BUILD;
const SHELL = '/';

const isApi = (pathname) => pathname === '/api' || pathname.startsWith('/api/');
const PRECACHE = [SHELL, ...BUILD_ASSETS].filter((p) => !isApi(p));
const PRECACHED = new Set(PRECACHE);

// A new build has a new version, so the browser installs this worker, fetches the new shell and
// takes over at once.
self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(PRECACHE)).then(() => self.skipWaiting()));
});

// Old builds' caches are deleted, so an old shell can never come back.
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin || isApi(url.pathname)) return; // the network answers, untouched
  if (req.mode === 'navigate') {
    event.respondWith(pageFromNetworkFirst(req));
    return;
  }
  if (PRECACHED.has(url.pathname)) event.respondWith(fromShellCache(req, url.pathname));
});

/** Pages: always ask the server first, so a new deploy shows at once; the saved shell only when it cannot answer. */
async function pageFromNetworkFirst(req) {
  try {
    const res = await fetch(req);
    if (res.status < 500) return res;
    return (await caches.match(SHELL, { cacheName: CACHE })) || res;
  } catch (err) {
    const shell = await caches.match(SHELL, { cacheName: CACHE });
    if (shell) return shell;
    throw err;
  }
}

/** Built files have a fixed name per version, so this build's saved copy is the right one. */
async function fromShellCache(req, pathname) {
  return (await caches.match(pathname, { cacheName: CACHE })) || fetch(req);
}
