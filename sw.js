// RIDEFLOW service worker: offline app shell + a capped map-tile cache.
// Routing and place search always go to the network (never cached).
// Bump VERSION whenever a shell file changes so clients pick up the update.
const VERSION = "v130";
const SHELL_CACHE = `rideflow-shell-${VERSION}`;
// New name on purpose: older versions stored tiles as opaque responses, and
// browsers count every opaque response as several MB against the storage
// quota. Renaming drops that cache on activation (see below).
const TILE_CACHE = "rideflow-tiles-v2";
const TILE_HOST = "tile.openstreetmap.de";
// MapTiler raster tiles (the street map); its style and vector data are not tiles
const MAPTILER_HOST = "api.maptiler.com";
const MAPTILER_TILE_PATH =
  /^\/maps\/[\w-]+\/256\/\d{1,2}\/\d{1,7}\/\d{1,7}(@2x)?\.(png|jpg|webp)$/;
// Tiles the rider downloaded for offline use (js/offline.js). Never trimmed,
// never deleted by activation, and looked up before the network.
const OFFLINE_CACHE = "rideflow-offline-v1";
// Topographic tiles come from the Worker: https://<worker>/tiles/{z}/{x}/{y}.png
const WORKER_TILE_PATH = /^\/tiles\/\d{1,2}\/\d{1,7}\/\d{1,7}\.png$/;
const TILE_LIMIT = 600;

const SHELL_FILES = [
  "./rideflow.html",
  "./css/app.css",
  "./js/app.js",
  "./js/config.js",
  "./js/dom.js",
  "./js/zoom.js",
  "./js/stop-order.js",
  "./js/gps-tier.js",
  "./js/net.js",
  "./js/fuel-cache.js",
  "./vendor/leaflet/leaflet.css",
  "./vendor/leaflet/leaflet.js",
  "./vendor/leaflet-rotate/leaflet-rotate.umd.min.js",
  "./js/roaddata.js",
  "./js/speech.js",
  "./js/fuel.js",
  "./js/lanes.js",
  "./js/christmas.js",
  "./js/roadbook.js",
  "./js/segmented.js",
  "./js/traffic.js",
  "./js/group.js",
  "./js/voice.js",
  "./js/voice-codec.js",
  "./js/voice-crypto.js",
  "./js/mic-worklet.js",
  "./js/map3d.js",
  "./js/nav-core.js",
  "./js/canvas-icons.js",
  "./js/gpx.js",
  "./js/gpx-client.js",
  "./js/gpx-worker.js",
  "./js/offline.js",
  "./manifest.webmanifest",
  "./assets/speed-camera.png",
  "./assets/speed-limit/10.svg",
  "./assets/speed-limit/20.svg",
  "./assets/speed-limit/30.svg",
  "./assets/speed-limit/40.svg",
  "./assets/speed-limit/50.svg",
  "./assets/speed-limit/60.svg",
  "./assets/speed-limit/70.svg",
  "./assets/speed-limit/80.svg",
  "./assets/speed-limit/100.svg",
  "./assets/speed-limit/120.svg",
  "./js/install.js",
  "./js/intercom.js",
  "./assets/fuel-seo.jpg",
  "./assets/fuel-neste.png",
  "./assets/fuel-st1.png",
  "./assets/fuel-abc.svg",
  "./assets/fuel-teboil.png",
  "./assets/fuel-gulf.png",
  "./assets/fuel-station.svg",
  "./assets/rideflow-icon-192.png",
  "./assets/rideflow-icon-512.png",
];
// Cross-origin libraries to cache at install (fetched with no-cors, so the
// cached copies are opaque but usable offline). Leaflet and its rotation
// plugin are served from /vendor/ and are in SHELL_FILES; MapLibre (3D) is
// loaded from unpkg only when it is first needed and is cached then.
const CDN_FILES = [];
const CDN_HOSTS = ["unpkg.com", "fonts.googleapis.com", "fonts.gstatic.com"];

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(SHELL_CACHE);
      await cache.addAll(SHELL_FILES);
      // Best effort: a CDN hiccup must not block installing the shell.
      await Promise.allSettled(
        CDN_FILES.map((url) =>
          cache.add(new Request(url, { mode: "no-cors" })),
        ),
      );
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keep = new Set([SHELL_CACHE, TILE_CACHE, OFFLINE_CACHE]);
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

// Writing to the cache is best effort. A failed write (for instance
// QuotaExceededError) must NEVER fail the response that is being served:
// Leaflet does not retry a tile that failed, so the map would stay blank there.
function safePut(event, cache, request, response, then) {
  const job = cache
    .put(request, response)
    .then(then)
    .catch(() => {});
  event.waitUntil(job);
}

async function networkFirst(event, request, fallbackUrl) {
  const cache = await caches.open(SHELL_CACHE);
  try {
    // "no-cache": always ask the server whether the file changed. Without it
    // Chrome may answer from its HTTP cache for minutes or hours, so a new
    // rideflow.html could be paired with an old css/app.css (the speed badge
    // then has no styles and ends up below the visible screen).
    const res = await fetch(request, { cache: "no-cache" });
    if (res.ok) safePut(event, cache, request, res.clone());
    return res;
  } catch (err) {
    const hit =
      (await cache.match(request)) || (await cache.match(fallbackUrl));
    if (hit) return hit;
    throw err;
  }
}

async function staleWhileRevalidate(event, request) {
  const cache = await caches.open(SHELL_CACHE);
  const hit = await cache.match(request);
  const refresh = fetch(request)
    .then((res) => {
      if (cacheable(res)) safePut(event, cache, request, res.clone());
      return res;
    })
    .catch(() => hit);
  return hit || refresh;
}

// Tiles are requested by <img> without CORS, which yields opaque responses.
// Cache storage charges each opaque response a large fixed amount (several MB
// in Chrome) regardless of its real size, so a few dozen tiles exhaust the
// quota. So the worker asks for tiles with CORS and caches those small, real
// responses. If the tile server does not allow CORS, tiles are still served
// (uncached) from a normal request.
let tilesCors = true;
async function tileStrategy(event, request) {
  // Downloaded offline tiles first. ignoreVary: the cached CORS response says
  // "Vary: Origin" and the lookup must not depend on the request's headers.
  const saved = await caches.match(request.url, {
    cacheName: OFFLINE_CACHE,
    ignoreVary: true,
  });
  if (saved) return saved;
  const cache = await caches.open(TILE_CACHE);
  const hit = await cache.match(request, { ignoreVary: true });
  if (hit) return hit;
  if (tilesCors) {
    try {
      const res = await fetch(request.url, {
        mode: "cors",
        credentials: "omit",
      });
      if (res.ok)
        safePut(event, cache, request, res.clone(), () =>
          trimCache(cache, TILE_LIMIT),
        );
      return res;
    } catch (err) {
      // Either CORS is refused or the network failed; the plain request tells
      // them apart. If it works, stop trying CORS until the worker restarts.
      const res = await fetch(request);
      tilesCors = false;
      return res;
    }
  }
  return fetch(request);
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);

  const workerTile =
    url.origin !== self.location.origin && WORKER_TILE_PATH.test(url.pathname);
  const maptilerTile =
    url.hostname === MAPTILER_HOST && MAPTILER_TILE_PATH.test(url.pathname);
  if (url.hostname === TILE_HOST || workerTile || maptilerTile) {
    event.respondWith(tileStrategy(event, request));
  } else if (CDN_HOSTS.includes(url.hostname)) {
    event.respondWith(staleWhileRevalidate(event, request));
  } else if (url.origin === self.location.origin) {
    event.respondWith(networkFirst(event, request, "./rideflow.html"));
  }
  // Anything else (the ORS proxy) is left to the network untouched.
});
