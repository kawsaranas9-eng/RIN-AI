/* RIN Over-The-Air (OTA) Service Worker
 * Stamped with __RIN_SW_VERSION__ during Vite production builds.
 * Never caches /api/*, never touches Firebase Auth, IndexedDB, or localStorage user data.
 */
const SW_VERSION = '__RIN_SW_VERSION__';
const SHELL_CACHE_PREFIX = 'rin-ota-shell-';
const RUNTIME_CACHE = `${SHELL_CACHE_PREFIX}${SW_VERSION}`;
const OTA_RELEASE_PREFIX = 'rin-ota-release-';

let activeOtaVersion = SW_VERSION;

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(RUNTIME_CACHE).then((cache) => cache.addAll(['/manifest.webmanifest']).catch(() => {}))
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys.map((key) => {
          // Only prune obsolete RIN shell caches; leave user/auth storage untouched.
          if (key.startsWith(SHELL_CACHE_PREFIX) && key !== RUNTIME_CACHE) {
            return caches.delete(key);
          }
          return Promise.resolve(false);
        })
      );
      await self.clients.claim();
    })()
  );
});

async function clearOtherReleaseCaches(keepVersion) {
  const keys = await caches.keys();
  await Promise.all(
    keys.map((key) => {
      if (key.startsWith(OTA_RELEASE_PREFIX) && key !== `${OTA_RELEASE_PREFIX}${keepVersion}`) {
        return caches.delete(key);
      }
      if (key.startsWith(SHELL_CACHE_PREFIX) && key !== RUNTIME_CACHE) {
        return caches.delete(key);
      }
      return Promise.resolve(false);
    })
  );
}

self.addEventListener('message', (event) => {
  const msg = event.data || {};
  const port = event.ports && event.ports[0];

  if (msg.type === 'GET_SW_VERSION') {
    if (port) {
      port.postMessage({ version: activeOtaVersion, swBuild: SW_VERSION });
    }
    return;
  }

  if (msg.type === 'ACTIVATE_RELEASE' && typeof msg.version === 'string') {
    event.waitUntil(
      (async () => {
        activeOtaVersion = msg.version;
        await clearOtherReleaseCaches(msg.version);
        if (self.skipWaiting) {
          await self.skipWaiting();
        }
        if (port) port.postMessage({ ok: true, version: activeOtaVersion });
      })()
    );
    return;
  }

  if (msg.type === 'SKIP_WAITING') {
    event.waitUntil(self.skipWaiting());
    return;
  }

  if (msg.type === 'ROLLBACK_CACHE' && typeof msg.targetVersion === 'string') {
    event.waitUntil(
      (async () => {
        activeOtaVersion = msg.targetVersion;
        await clearOtherReleaseCaches(msg.targetVersion);
        if (port) port.postMessage({ ok: true, version: activeOtaVersion });
      })()
    );
  }
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Never intercept API calls, WebSockets, or large streaming video range requests
  if (
    url.pathname.startsWith('/api/') ||
    url.pathname.startsWith('/assets/aistudio/') ||
    url.pathname === '/sw.js'
  ) {
    return;
  }

  // Network-first for navigation so new server releases apply immediately with offline fallback
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(RUNTIME_CACHE).then((cache) => cache.put('/', copy)).catch(() => {});
          }
          return res;
        })
        .catch(async () => {
          const cached = await caches.match('/');
          return cached || Response.error();
        })
    );
    return;
  }

  // Stale-while-revalidate for static assets (JS/CSS/icons/fonts)
  if (/\.(js|mjs|css|png|svg|ico|woff2|webmanifest)$/i.test(url.pathname)) {
    event.respondWith(
      caches.open(RUNTIME_CACHE).then(async (cache) => {
        const cached = await cache.match(req);
        const networkPromise = fetch(req)
          .then((res) => {
            if (res.ok) {
              cache.put(req, res.clone()).catch(() => {});
            }
            return res;
          })
          .catch(() => cached || Response.error());
        return cached || networkPromise;
      })
    );
  }
});
