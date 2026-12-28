import { test } from "node:test";
import assert from "node:assert/strict";
import {
  FUEL_TILE_DEG,
  FUEL_TILE_TTL_MS,
  createFuelTileStore,
  fuelBlockBox,
  fuelBlockOf,
  fuelBlockTiles,
  fuelTileId,
  fuelTilesAround,
  fuelTilesInBox,
  openIdbBackend,
  positionAhead,
  routePointsAhead,
} from "../js/fuel-cache.js";

test("tiles: id, box and ring", () => {
  assert.equal(fuelTileId(60.17, 24.94), "1203_498");
  assert.equal(fuelTilesInBox(60.16, 24.91, 60.26, 24.96).length, 3 * 2);
  assert.deepEqual(fuelTilesInBox(50, 10, 70, 30), []); // far too many tiles
  const ring = fuelTilesAround([[60.17, 24.94]]);
  assert.equal(ring.length, 9);
  assert.ok(
    ring.includes("1203_498") &&
      ring.includes("1202_497") &&
      ring.includes("1204_499"),
  );
  const two = fuelTilesAround([
    [60.17, 24.94],
    [60.17, 25.5],
  ]);
  assert.equal(new Set(two).size, two.length); // no tile twice
  assert.equal(two.length, 18);
});

test("blocks: 16 tiles, and the box asked for snaps to exactly the block at the Worker", () => {
  const id = fuelTileId(60.17, 24.94),
    block = fuelBlockOf(id);
  assert.equal(block, "300_124");
  const tiles = fuelBlockTiles(block);
  assert.equal(tiles.length, 16);
  assert.ok(tiles.includes(id));
  assert.ok(tiles.every((t) => fuelBlockOf(t) === block));
  // the Worker grows the box outwards to the 0.05 degree grid (see fuelStations)
  const box = fuelBlockBox(block),
    down = (v) => Math.floor(v / FUEL_TILE_DEG) * FUEL_TILE_DEG,
    up = (v) => Math.ceil(v / FUEL_TILE_DEG) * FUEL_TILE_DEG;
  const snapped = [
    down(box.south),
    down(box.west),
    up(box.north),
    up(box.east),
  ].map((v) => +v.toFixed(5));
  assert.deepEqual(snapped, [60, 24.8, 60.2, 25]);
});

test("routePointsAhead: a point every 2.5 km up to 40 km ahead", () => {
  // a straight road north, a vertex every 1 km
  const coords = Array.from({ length: 101 }, (_, i) => [
    24.9,
    60 + (i * 1000) / 111195,
  ]);
  const cum = coords.map((_, i) => i * 1000);
  const pts = routePointsAhead(coords, cum, 10, 10000);
  assert.ok(pts.length >= 12 && pts.length <= 17, String(pts.length));
  assert.ok(Math.abs(pts[0][0] - coords[10][1]) < 1e-9);
  assert.ok(pts.at(-1)[0] <= coords[50][1] + 1e-9); // not beyond along + 40 km
});

test("positionAhead: only the rider when standing, else 6/14/24 km along the heading", () => {
  assert.deepEqual(positionAhead(60, 25, null, 10), [[60, 25]]);
  assert.deepEqual(positionAhead(60, 25, 90, 0.5), [[60, 25]]);
  const p = positionAhead(60, 25, 0, 20); // north
  assert.equal(p.length, 4);
  assert.ok(Math.abs(p[1][0] - (60 + 6000 / 111320)) < 1e-9);
  assert.equal(p[1][1], 25);
  const east = positionAhead(60, 25, 90, 20);
  assert.ok(east[1][1] > 25 && Math.abs(east[1][0] - 60) < 1e-6);
});

function memoryBackend() {
  const rows = new Map();
  return {
    rows,
    get: async (ids) =>
      new Map(ids.filter((i) => rows.has(i)).map((i) => [i, rows.get(i)])),
    put: async (id, v) => void rows.set(id, v),
    remove: async (ids) => ids.forEach((i) => rows.delete(i)),
    all: async () => [...rows].map(([id, v]) => ({ id, fetched: v.fetched })),
  };
}

test("store: saved tiles come back (also in a new store: the next visit), stale ones are marked", async () => {
  const backend = memoryBackend();
  let t = 1_000_000;
  const a = createFuelTileStore({ backend, now: () => t });
  await a.save("1_1", [{ id: 1, lat: 0.05, lon: 0.05 }]);
  await a.save("1_2", []); // a tile with no station is remembered too
  const b = createFuelTileStore({ backend, now: () => t });
  const got = await b.load(["1_1", "1_2", "1_3"]);
  assert.deepEqual([...got.keys()], ["1_1", "1_2"]);
  assert.equal(got.get("1_1").stations[0].id, 1);
  assert.ok(b.isFresh(got.get("1_1")));
  t += FUEL_TILE_TTL_MS + 1;
  assert.ok(!b.isFresh(got.get("1_1")));
  assert.ok(!b.isFresh(undefined));
});

test("store: works without a backend and drops the oldest tiles over the limit", async () => {
  const none = createFuelTileStore({ backend: null });
  await none.save("1_1", [{ id: 9 }]);
  assert.equal((await none.load(["1_1"])).get("1_1").stations[0].id, 9);
  const backend = memoryBackend();
  let t = 0;
  const s = createFuelTileStore({ backend, now: () => ++t, maxTiles: 50 });
  for (let i = 0; i < 200; i++) await s.save(`1_${i}`, []);
  assert.equal(backend.rows.size, 50);
  assert.ok(backend.rows.has("1_199") && !backend.rows.has("1_0"));
});

// the least of an IndexedDB that openIdbBackend uses
function fakeIdb() {
  const data = new Map();
  const request = (run) => {
    const r = {};
    queueMicrotask(() => {
      r.result = run();
      r.onsuccess?.();
    });
    return r;
  };
  const store = {
    get: (k) => request(() => data.get(k)),
    put: (v, k) => request(() => void data.set(k, v)),
    delete: (k) => request(() => void data.delete(k)),
    openCursor() {
      const keys = [...data.keys()];
      let i = 0;
      const r = {};
      const step = () => {
        r.result =
          i < keys.length
            ? {
                key: keys[i],
                value: data.get(keys[i]),
                continue: () => (i++, queueMicrotask(step)),
              }
            : null;
        r.onsuccess?.();
      };
      queueMicrotask(step);
      return r;
    },
  };
  return {
    data,
    open() {
      const req = {
        result: {
          createObjectStore() {},
          transaction() {
            const tx = { objectStore: () => store };
            setTimeout(() => tx.oncomplete?.(), 5);
            return tx;
          },
        },
      };
      queueMicrotask(() => {
        req.onupgradeneeded?.();
        req.onsuccess?.();
      });
      return req;
    },
  };
}

test("IndexedDB backend: put, get, all, remove", async () => {
  const idb = fakeIdb(),
    db = await openIdbBackend("x", idb);
  await db.put("1_1", { fetched: 5, stations: [{ id: 1 }] });
  await db.put("1_2", { fetched: 7, stations: [] });
  const got = await db.get(["1_1", "1_9"]);
  assert.deepEqual([...got.keys()], ["1_1"]);
  assert.deepEqual(
    (await db.all()).map((r) => r.fetched),
    [5, 7],
  );
  await db.remove(["1_1"]);
  assert.deepEqual([...idb.data.keys()], ["1_2"]);
  assert.equal(await openIdbBackend("x", null), null);
});

test("store: tiles fetched with an older question are shown but asked for again", async () => {
  const backend = memoryBackend();
  await backend.put("1_1", { fetched: Date.now(), stations: [{ id: 1 }] }); // no version: v1
  const s = createFuelTileStore({ backend });
  const got = await s.load(["1_1"]);
  assert.equal(got.get("1_1").stations[0].id, 1); // still usable meanwhile
  assert.ok(!s.isFresh(got.get("1_1")));
  await s.save("1_2", []);
  assert.ok(s.isFresh((await s.load(["1_2"])).get("1_2")));
});
