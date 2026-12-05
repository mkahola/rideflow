import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  OFFLINE_CACHE,
  clearOffline,
  countSavedTiles,
  OFFLINE_MAX_TILES,
  downloadTiles,
  planOfflineTiles,
  readSavedRoute,
  writeSavedRoute,
} from "../js/offline.js";

const BASE = "https://route.example.org/";

// Minimal in-memory Cache Storage.
function fakeCache() {
  const map = new Map();
  return {
    map,
    match: async (u) => map.get(String(u.url ?? u))?.clone(),
    put: async (u, res) => void map.set(String(u.url ?? u), res),
    keys: async () => [...map.keys()].map((url) => ({ url })),
  };
}
const urls = (n) =>
  Array.from({ length: n }, (_, i) => `https://t.example/tiles/10/${i}/0.png`);
const tileRes = (size = 100) =>
  new Response(new Uint8Array(size), {
    status: 200,
    headers: { "Content-Type": "image/png" },
  });

test("downloads, stores and counts tiles; reports bytes", async () => {
  const cache = fakeCache();
  const progress = [];
  const r = await downloadTiles({
    urls: urls(10),
    cache,
    fetchFn: async () => tileRes(250),
    onProgress: (p) => progress.push(p.done),
  });
  assert.equal(r.reason, "done");
  assert.equal(r.saved, 10);
  assert.equal(r.bytes, 2500);
  assert.equal(cache.map.size, 10);
  assert.equal(progress.at(-1), 10);
  assert.ok(
    progress.every((v, i, a) => i === 0 || v >= a[i - 1]),
    "progress never goes back",
  );
});

test("fetches with CORS and without credentials (cache entries must not be opaque)", async () => {
  const seen = [];
  await downloadTiles({
    urls: urls(1),
    cache: fakeCache(),
    fetchFn: async (u, init) => (seen.push(init), tileRes()),
  });
  assert.equal(seen[0].mode, "cors");
  assert.equal(seen[0].credentials, "omit");
});

test("resumes: tiles already saved are skipped, not downloaded again", async () => {
  const cache = fakeCache();
  const list = urls(6);
  await downloadTiles({
    urls: list.slice(0, 4),
    cache,
    fetchFn: async () => tileRes(),
  });
  let fetched = 0;
  const r = await downloadTiles({
    urls: list,
    cache,
    fetchFn: async () => (fetched++, tileRes()),
  });
  assert.equal(fetched, 2);
  assert.equal(r.skipped, 4);
  assert.equal(r.saved, 2);
});

test("limits parallel requests", async () => {
  let active = 0,
    peak = 0;
  await downloadTiles({
    urls: urls(30),
    cache: fakeCache(),
    concurrency: 4,
    fetchFn: async () => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 5));
      active--;
      return tileRes();
    },
  });
  assert.ok(peak <= 4 && peak >= 2, `peak ${peak}`);
});

test("retries 503/429/network errors with backoff, then succeeds", async () => {
  const attempts = {};
  const r = await downloadTiles({
    urls: urls(3),
    cache: fakeCache(),
    backoffMs: 1,
    fetchFn: async (u) => {
      attempts[u] = (attempts[u] ?? 0) + 1;
      if (u.endsWith("/0/0.png") && attempts[u] < 3)
        return new Response("busy", { status: 503 });
      if (u.endsWith("/1/0.png") && attempts[u] < 2)
        return new Response("slow", { status: 429 });
      if (u.endsWith("/2/0.png") && attempts[u] < 2)
        throw new TypeError("network");
      return tileRes();
    },
  });
  assert.equal(r.saved, 3);
  assert.equal(r.failed, 0);
});

test("gives up on a tile after the retries and counts it as failed", async () => {
  const r = await downloadTiles({
    urls: urls(2),
    cache: fakeCache(),
    retries: 2,
    backoffMs: 1,
    fetchFn: async () => new Response("busy", { status: 503 }),
  });
  assert.equal(r.failed, 2);
  assert.equal(r.saved, 0);
});

test("404 is a missing tile (no retry); other 4xx are failures without retry", async () => {
  let calls = 0;
  const r = await downloadTiles({
    urls: urls(2),
    cache: fakeCache(),
    backoffMs: 1,
    fetchFn: async (u) => (
      calls++,
      new Response("", { status: u.includes("/0/") ? 404 : 403 })
    ),
  });
  assert.equal(r.missing, 1);
  assert.equal(r.failed, 1);
  assert.equal(calls, 2, "no retries for 404/403");
});

test("stops for good on a storage quota error and says so", async () => {
  const cache = fakeCache();
  let puts = 0;
  const realPut = cache.put;
  cache.put = async (u, res) => {
    if (++puts > 3)
      throw Object.assign(new Error("full"), { name: "QuotaExceededError" });
    return realPut(u, res);
  };
  const r = await downloadTiles({
    urls: urls(40),
    cache,
    concurrency: 2,
    fetchFn: async () => tileRes(),
  });
  assert.equal(r.reason, "quota");
  assert.ok(r.saved <= 3);
});

test("cancel: stops without starting further tiles", async () => {
  const ctrl = new AbortController();
  let fetched = 0;
  const r = await downloadTiles({
    urls: urls(100),
    cache: fakeCache(),
    concurrency: 2,
    signal: ctrl.signal,
    fetchFn: async () => {
      if (++fetched === 5) ctrl.abort();
      await new Promise((res) => setTimeout(res, 2));
      return tileRes();
    },
  });
  assert.equal(r.reason, "cancelled");
  assert.ok(fetched < 20, `fetched ${fetched}`);
});

test("saved route round-trips and is not counted as a tile", async () => {
  const cache = fakeCache();
  await downloadTiles({ urls: urls(3), cache, fetchFn: async () => tileRes() });
  assert.equal(await readSavedRoute(cache, BASE), null);
  const saved = {
    name: "Ride",
    stops: [{ lat: 60, lon: 24 }],
    routeData: { type: "FeatureCollection", features: [] },
  };
  await writeSavedRoute(cache, saved, BASE);
  const back = await readSavedRoute(cache, BASE);
  assert.deepEqual(back.stops, saved.stops);
  assert.equal(back.name, "Ride");
  assert.ok(back.savedAt > 0);
  assert.equal(await countSavedTiles(cache, BASE), 3);
});

test("clearOffline deletes the offline cache by name", async () => {
  let deleted;
  assert.equal(
    await clearOffline({ delete: async (n) => ((deleted = n), true) }),
    true,
  );
  assert.equal(deleted, OFFLINE_CACHE);
});

test("cache name matches the one the service worker reads", () => {
  const sw = readFileSync(new URL("../sw.js", import.meta.url), "utf8");
  assert.ok(
    sw.includes(`"${OFFLINE_CACHE}"`),
    "sw.js uses the same OFFLINE_CACHE name",
  );
});

test("planOfflineTiles: urls for every zoom level, route covered, within cap", () => {
  // ~30 km straight line near Helsinki
  const coords = Array.from({ length: 31 }, (_, i) => [
    24.9 + i * 0.0094,
    60.2,
  ]);
  const fmt = (z, x, y) => `https://w/tiles/${z}/${x}/${y}.png`;
  const plan = planOfflineTiles(coords, fmt);
  assert.equal(plan.tooMany, false);
  assert.ok(
    plan.count > 200 && plan.count < OFFLINE_MAX_TILES,
    `count ${plan.count}`,
  );
  const zooms = new Set(
    plan.urls.map((u) => +u.split("/tiles/")[1].split("/")[0]),
  );
  assert.deepEqual(
    [...zooms].sort((a, b) => a - b),
    [8, 9, 10, 11, 12, 13, 14, 15, 16],
  );
  assert.equal(new Set(plan.urls).size, plan.urls.length, "no duplicates");
});

test("planOfflineTiles: flags routes that need too many tiles", () => {
  const coords = [
    [20, 60],
    [30, 70],
  ]; // ~1500 km
  const plan = planOfflineTiles(coords, (z, x, y) => `u/${z}/${x}/${y}`);
  assert.equal(plan.tooMany, true);
});
