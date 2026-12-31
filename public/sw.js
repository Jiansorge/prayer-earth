// Joining Palms, offline-ready service worker.
//
// NOTE, when you change the MP3 library or remove prayers, stale audio will
// keep being served from the cache-first SW (and the Cloudflare CDN). To ship
// the new audio: bump the cache name below by one (v2 → v3 → …). The new SW
// installs, deletes the old cache in `activate`, and re-caches fresh files. If
// the app is served through Cloudflare, also purge the CDN cache for /audio/*
// so the edge stops handing out the old files.
//
// `prayer-earth-v26` ships the 274 files recorded after v25 was cut. That miss
// was not cosmetic: the manifest is what tells the player which prayers have a
// recording, and a cached one from before the recordings existed sent every
// newly-recorded prayer down the no-audio path - silent on a phone that has no
// TTS voices at all. It looked like broken audio rather than a stale index,
// because nothing in the failure said "cache".
const CACHE = 'prayer-earth-v27'
const CORE = [
  '/',
  '/index.html',
  '/analytics-loader.js',
  '/boot-failsafe.js',
  '/manifest.webmanifest',
  '/icons/icon-prayer.webp',
  '/icons/icon-prayer-64.webp',
  '/icons/icon-prayer-128.webp',
  '/icons/icon-prayer-256.webp',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/apple-touch-icon-180.png',
  '/land-mask.png?v=50m'
]

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(CORE)))
  self.skipWaiting()
})

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))
    )
  )
  self.clients.claim()
})

self.addEventListener('fetch', (e) => {
  const req = e.request
  if (req.method !== 'GET') return
  const url = new URL(req.url)
  if (url.origin !== location.origin) return
  if (
    url.pathname.startsWith('/api/') ||
    url.pathname === '/health' ||
    url.pathname === '/stats'
  ) return

  if (req.mode === 'navigate') {
    e.respondWith(
      fetch(req)
        .then((res) => {
          if (res.ok) {
            const copy = res.clone()
            caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {})
          }
          return res
        })
        .catch(() => caches.match(req).then((hit) => hit || caches.match('/index.html')))
    )
    return
  }

  // The manifest is the index of what is recorded, so it is the one file in
  // this list that must not be cache-first. Served stale it is not merely old -
  // it is wrong about reality: it claims prayers with no audio, and the player
  // then takes the silent path for a recording that is sitting right there in
  // the cache. Offline it still falls back to the copy it has, so an installed
  // app keeps working with no network; it just cannot lie while connected.
  if (url.pathname === '/audio/manifest.json') {
    e.respondWith(
      fetch(req)
        .then((res) => {
          if (res.ok) {
            const copy = res.clone()
            caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {})
          }
          return res
        })
        .catch(() => caches.match(req).then((hit) => hit || Response.error()))
    )
    return
  }

  const cacheable =
    url.pathname.startsWith('/assets/') ||
    url.pathname.startsWith('/audio/') ||
    url.pathname.startsWith('/icons/') ||
    url.pathname === '/manifest.webmanifest' ||
    url.pathname === '/analytics-loader.js' ||
    // The boot failsafe must be cache-first: it's the recovery path for a stale
    // cached shell, which is served OFFLINE — without this the script 404s/fails
    // to load exactly when it's needed and the app is unrecoverable.
    url.pathname === '/boot-failsafe.js' ||
    url.pathname === '/land-mask.png'
  if (!cacheable) return

  e.respondWith(
    caches.match(req).then(
      (hit) =>
        hit ||
        fetch(req).then((res) => {
          if (res.ok) {
            const copy = res.clone()
            caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {})
          }
          return res
        })
    )
  )
})
