// Regression tests for sw.js tile handling.
// Bug: a QuotaExceededError while caching tiles made the whole tile response
// fail, so the map stayed blank once the cache filled up. Caching must be
// best effort and must never fail the tile itself.
import { test } from "node:test";
import assert from "node:assert/strict";

const TILE = "https://tile.openstreetmap.de/17/74518/37914.png";

async function loadWorker(
  tag,
  { putError, fetchImpl, offlineHits = {}, tileUrl = TILE },
) {
  const handlers = {};
  const fetchCalls = [];
  const cache = {
    match: async () => undefined,
    put: async () => {
      if (putError) throw putError;
    },
    keys: async () => [],
    delete: async () => true,
  };
  globalThis.self = {
    addEventListener: (type, fn) => (handlers[type] = fn),
    location: { origin: "http://localhost" },
    skipWaiting: async () => {},
    clients: { claim: async () => {} },
  };
  const matchCalls = [];
  globalThis.caches = {
    match: async (url, opts) => {
      matchCalls.push({ url, ...opts });
      return opts?.cacheName === "rideflow-offline-v1"
        ? offlineHits[url]
        : undefined;
    },
    open: async () => cache,
    keys: async () => [],
    delete: async () => true,
  };
  globalThis.fetch = async (input, init) => {
    fetchCalls.push({
      url: String(input.url ?? input),
      mode: init?.mode ?? input.mode,
      cache: init?.cache,
    });
    return fetchImpl(fetchCalls.at(-1));
  };
  await import(`../sw.js?${tag}`);
  const tile = async () => {
    const jobs = [];
    let responded;
    handlers.fetch({
      request: { method: "GET", url: tileUrl, mode: "no-cors" },
      respondWith: (p) => (responded = p),
      waitUntil: (p) => jobs.push(p),
    });
    try {
      return { res: await responded };
    } finally {
      await Promise.all(jobs);
    }
  };
  const appFile = async (path) => {
    const jobs = [];
    let responded;
    handlers.fetch({
      request: {
        method: "GET",
        url: `http://localhost/${path}`,
        mode: "same-origin",
      },
      respondWith: (p) => (responded = p),
      waitUntil: (p) => jobs.push(p),
    });
    try {
      return await responded;
    } finally {
      await Promise.all(jobs);
    }
  };
  return { tile, appFile, fetchCalls, matchCalls };
}

const okResponse = () => ({
  ok: true,
  type: "cors",
  clone() {
    return this;
  },
});

test("a failing cache write (quota exceeded) does not fail the tile", async () => {
  const quota = Object.assign(new Error("Quota exceeded."), {
    name: "QuotaExceededError",
  });
  const { tile } = await loadWorker("quota", {
    putError: quota,
    fetchImpl: async () => okResponse(),
  });
  const { res } = await tile();
  assert.equal(res.ok, true, "tile is still served");
});

test("tiles are requested with CORS so cached copies are not opaque", async () => {
  const { tile, fetchCalls } = await loadWorker("cors", {
    fetchImpl: async () => okResponse(),
  });
  await tile();
  assert.equal(fetchCalls[0].mode, "cors");
  assert.equal(fetchCalls.length, 1);
});

test("if the tile server refuses CORS, tiles are still served and CORS is not retried", async () => {
  const { tile, fetchCalls } = await loadWorker("nocors", {
    fetchImpl: async ({ mode }) => {
      if (mode === "cors") throw new TypeError("Failed to fetch");
      return {
        ok: false,
        type: "opaque",
        clone() {
          return this;
        },
      };
    },
  });
  const first = await tile();
  assert.equal(first.res.type, "opaque", "falls back to the plain request");
  assert.deepEqual(
    fetchCalls.map((c) => c.mode),
    ["cors", "no-cors"],
  );
  await tile();
  assert.deepEqual(
    fetchCalls.slice(2).map((c) => c.mode),
    ["no-cors"],
    "CORS not tried again",
  );
});

test("a real network failure still fails the tile", async () => {
  const { tile } = await loadWorker("offline", {
    fetchImpl: async () => {
      throw new TypeError("Failed to fetch");
    },
  });
  await assert.rejects(tile(), TypeError);
});

const NLS_TILE = "https://ors-proxy.example.workers.dev/tiles/14/9312/4738.png";

test("downloaded offline tiles are served without touching the network", async () => {
  const saved = { ok: true, type: "cors", saved: true };
  for (const url of [TILE, NLS_TILE]) {
    const { tile, fetchCalls, matchCalls } = await loadWorker(`hit-${url}`, {
      tileUrl: url,
      offlineHits: { [url]: saved },
      fetchImpl: async () => {
        throw new TypeError("offline");
      },
    });
    const { res } = await tile();
    assert.equal(res, saved);
    assert.equal(fetchCalls.length, 0);
    assert.equal(matchCalls[0].ignoreVary, true, "lookup ignores Vary: Origin");
  }
});

test("Worker topographic tiles are cached like other tiles, with CORS", async () => {
  const { tile, fetchCalls } = await loadWorker("nls", {
    tileUrl: NLS_TILE,
    fetchImpl: async () => okResponse(),
  });
  const { res } = await tile();
  assert.equal(res.ok, true);
  assert.equal(fetchCalls[0].url, NLS_TILE);
  assert.equal(fetchCalls[0].mode, "cors");
});

const MT_TILE =
  "https://api.maptiler.com/maps/topo-v4/256/17/74518/37914@2x.png?key=abc";

test("MapTiler street tiles are cached like other tiles, with CORS", async () => {
  const { tile, fetchCalls } = await loadWorker("maptiler", {
    tileUrl: MT_TILE,
    fetchImpl: async () => okResponse(),
  });
  const { res } = await tile();
  assert.equal(res.ok, true);
  assert.equal(fetchCalls[0].url, MT_TILE);
  assert.equal(fetchCalls[0].mode, "cors");
});

test("MapTiler styles and vector data are not handled as tiles", async () => {
  const { readFileSync } = await import("node:fs");
  const sw = readFileSync(new URL("../sw.js", import.meta.url), "utf8");
  const m = sw.match(/const MAPTILER_TILE_PATH =\s*(\/.*\/);/);
  const re = eval(m[1]);
  assert.ok(re.test("/maps/topo-v4/256/17/74518/37914@2x.png"));
  assert.ok(!re.test("/maps/topo-v4/style.json"));
  assert.ok(!re.test("/tiles/v3/14/9312/4738.pbf"));
});

test("the offline cache survives service worker activation", async () => {
  const { readFileSync } = await import("node:fs");
  const sw = readFileSync(new URL("../sw.js", import.meta.url), "utf8");
  assert.match(sw, /new Set\(\[SHELL_CACHE, TILE_CACHE, OFFLINE_CACHE\]\)/);
});

test("app files are revalidated, never answered from Chrome's HTTP cache", async () => {
  // Bug: a new rideflow.html was paired with an old css/app.css from the HTTP
  // cache, so the speed badge had no styles and sat below the visible screen.
  const w = await loadWorker("app-files", {
    fetchImpl: async () => okResponse(),
  });
  await w.appFile("css/app.css");
  await w.appFile("js/app.js");
  const files = w.fetchCalls.filter((c) => /\/(css|js)\//.test(c.url));
  assert.equal(files.length, 2);
  for (const c of files) assert.equal(c.cache, "no-cache", c.url);
});
