// RIDEFLOW service worker: offline app shell + a capped map-tile cache.
// Routing and place search always go to the network (never cached).
// Bump VERSION whenever a shell file changes so clients pick up the update.
const VERSION = "v4";
const SHELL_CACHE = `rideflow-shell-${VERSION}`;
const TILE_CACHE = "rideflow-tiles";
const TILE_HOST = "tile.openstreetmap.de";
const TILE_LIMIT = 600;

const SHELL_FILES = [
  "./rideflow.html",
  "./css/app.css",
  "./js/app.js",
  "./js/nav-core.js",
  "./manifest.webmanifest",
  "./assets/rideflow-icon.svg",
  "./assets/rideflow-icon-192.png",
  "./assets/rideflow-icon-512.png",
];
// Cross-origin libraries are fetched with no-cors (like the <script> tags do),
// so the cached copies are opaque but still usable offline.
const CDN_FILES = [
  "https://unpkg.com/leaflet@1.9.4/dist/leaflet.css",
  "https://unpkg.com/leaflet@1.9.4/dist/leaflet.js",
  "https://unpkg.com/@tomickigrzegorz/leaflet-rotate@0.3.0/dist/leaflet-rotate.umd.min.js",
];
const CDN_HOSTS = ["unpkg.com", "fonts.googleapis.com", "fonts.gstatic.com"];

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(SHELL_CACHE);
      await cache.addAll(SHELL_FILES);
      // Best effort: a CDN hiccup must not block installing the shell.
      await Promise.allSettled(
        CDN_FILES.map((url) => cache.add(new Request(url, { mode: "no-cors" }))),
      );
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keep = new Set([SHELL_CACHE, TILE_CACHE]);
      for (const key of await caches.keys())
        if (!keep.has(key)) await caches.delete(key);
      await self.clients.claim();
    })(),
  );
});

async function trimCache(cache, limit) {
  const keys = await cache.keys();
  for (let i = 0; i < keys.length - limit; i++) await cache.delete(keys[i]);
}

const cacheable = (res) => res && (res.ok || res.type === "opaque");

async function networkFirst(request, fallbackUrl) {
  const cache = await caches.open(SHELL_CACHE);
  try {
    const res = await fetch(request);
    if (res.ok) cache.put(request, res.clone());
    return res;
  } catch (err) {
    const hit = (await cache.match(request)) || (await cache.match(fallbackUrl));
    if (hit) return hit;
    throw err;
  }
}

async function staleWhileRevalidate(request) {
  const cache = await caches.open(SHELL_CACHE);
  const hit = await cache.match(request);
  const refresh = fetch(request)
    .then((res) => {
      if (cacheable(res)) cache.put(request, res.clone());
      return res;
    })
    .catch(() => hit);
  return hit || refresh;
}

async function tileStrategy(request) {
  const cache = await caches.open(TILE_CACHE);
  const hit = await cache.match(request);
  if (hit) return hit;
  const res = await fetch(request);
  if (cacheable(res)) {
    await cache.put(request, res.clone());
    trimCache(cache, TILE_LIMIT);
  }
  return res;
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);

  if (url.hostname === TILE_HOST) {
    event.respondWith(tileStrategy(request));
  } else if (CDN_HOSTS.includes(url.hostname)) {
    event.respondWith(staleWhileRevalidate(request));
  } else if (url.origin === self.location.origin) {
    event.respondWith(networkFirst(request, "./rideflow.html"));
  }
  // Anything else (the ORS proxy) is left to the network untouched.
});
