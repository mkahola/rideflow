// Offline map storage: downloads map tiles into Cache Storage and keeps one
// saved route next to them. No DOM and no Leaflet in here, so it is unit-tested
// in tests/offline.test.js. The service worker (sw.js) serves from this cache
// first, which is what makes the saved tiles show up while offline.

import { tilesForCorridor } from "./nav-core.js";

// Keep in sync with OFFLINE_CACHE in sw.js (a test checks this).
export const OFFLINE_CACHE = "rideflow-offline-v1";
const ROUTE_PATH = "/__rideflow/saved-route.json";

// How much map to save around the route. Wider and shallower where the rider
// only needs an overview, narrow and detailed where the navigation view lives.
export const OFFLINE_PLAN = [
  { zooms: [8, 9, 10, 11, 12], bufferM: 5000 },
  { zooms: [13, 14], bufferM: 3000 },
  { zooms: [15, 16], bufferM: 1500 },
];
export const OFFLINE_MAX_TILES = 15000;

// Street tiles include the closer zooms used while navigating. Keep their
// corridor tighter at high zooms so route downloads stay within practical size.
export const OFFLINE_STREET_PLAN = [
  { zooms: [8, 9, 10, 11, 12], bufferM: 5000 },
  { zooms: [13, 14], bufferM: 3000 },
  { zooms: [15, 16], bufferM: 1500 },
  { zooms: [17], bufferM: 250 },
];
export const OFFLINE_STREET_MAX_TILES = 15000;

// Tile URLs to save for a route (coords are [lon, lat] pairs).
// Returns { urls, count, tooMany }.
export function planOfflineTiles(
  coords,
  tileUrl,
  plan = OFFLINE_PLAN,
  maxTiles = OFFLINE_MAX_TILES,
) {
  const urls = [];
  let tooMany = false;
  for (const part of plan) {
    const { tiles, tooMany: over } = tilesForCorridor(coords, {
      ...part,
      maxTiles,
    });
    for (const [z, x, y] of tiles) urls.push(tileUrl(z, x, y));
    if (over || urls.length > maxTiles) {
      tooMany = true;
      break;
    }
  }
  return { urls, count: urls.length, tooMany };
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const routeKey = (base) =>
  new URL(ROUTE_PATH, base ?? globalThis.location?.href ?? "http://localhost/")
    .href;

export const openOfflineCache = (cachesApi = globalThis.caches) =>
  cachesApi.open(OFFLINE_CACHE);

// Downloads `urls` into `cache`. Resumable: tiles already saved are skipped.
// Gentle on the tile service: a few parallel requests, retries with backoff for
// 429/5xx/network errors, and it stops for good on a storage-quota error.
// Resolves to { total, saved, skipped, missing, failed, bytes, reason }
// where reason is "done", "cancelled" or "quota".
export async function downloadTiles({
  urls,
  cache,
  fetchFn = globalThis.fetch.bind(globalThis),
  concurrency = 4,
  retries = 3,
  backoffMs = 600,
  signal,
  onProgress = () => {},
}) {
  const result = {
    total: urls.length,
    saved: 0,
    skipped: 0,
    missing: 0,
    failed: 0,
    bytes: 0,
    reason: "done",
  };
  let next = 0;
  let stop = false;
  const report = () =>
    onProgress({
      ...result,
      done: result.saved + result.skipped + result.missing + result.failed,
    });

  async function one(url) {
    if (await cache.match(url)) {
      result.skipped++;
      return;
    }
    for (let attempt = 0; attempt <= retries; attempt++) {
      if (signal?.aborted) return;
      try {
        const res = await fetchFn(url, {
          mode: "cors",
          credentials: "omit",
          signal,
        });
        if (res.status === 404) {
          result.missing++;
          return;
        }
        if (res.ok) {
          const blob = await res.blob();
          await cache.put(
            url,
            new Response(blob, {
              headers: {
                "Content-Type": res.headers.get("Content-Type") || "image/png",
              },
            }),
          );
          result.saved++;
          result.bytes += blob.size;
          return;
        }
        // 429 and 5xx: the open service sheds load, so back off and retry.
        if (res.status !== 429 && res.status < 500) break;
      } catch (err) {
        if (err?.name === "AbortError" || signal?.aborted) return;
        if (err?.name === "QuotaExceededError") {
          stop = true;
          result.reason = "quota";
          return;
        }
        // network error: retry below
      }
      if (attempt < retries) await wait(backoffMs * 2 ** attempt);
    }
    result.failed++;
  }

  async function worker() {
    while (!stop && !signal?.aborted && next < urls.length) {
      const url = urls[next++];
      await one(url);
      report();
    }
  }

  report();
  await Promise.all(
    Array.from({ length: Math.min(concurrency, urls.length) }, worker),
  );
  if (result.reason === "done" && signal?.aborted) result.reason = "cancelled";
  report();
  return result;
}

export async function writeSavedRoute(cache, saved, base) {
  await cache.put(
    routeKey(base),
    new Response(JSON.stringify({ ...saved, savedAt: Date.now() }), {
      headers: { "Content-Type": "application/json" },
    }),
  );
}

export async function readSavedRoute(cache, base) {
  const res = await cache.match(routeKey(base));
  if (!res) return null;
  try {
    return await res.json();
  } catch {
    return null;
  }
}

// Number of saved tiles (everything in the cache except the saved route).
export async function countSavedTiles(cache, base) {
  const keys = await cache.keys();
  const route = routeKey(base);
  return keys.filter((r) => r.url !== route).length;
}

export async function clearOffline(cachesApi = globalThis.caches) {
  return cachesApi.delete(OFFLINE_CACHE);
}
