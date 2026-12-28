// Fuel stations kept on the device, per map tile. The country is cut into tiles
// of FUEL_TILE_DEG degrees (about 5.5 x 2.8 km in Finland, the same grid the
// Worker snaps its /fuel answers to). A tile that has been looked at once is
// stored in IndexedDB with the time it was fetched, so the stations show at
// once on later rides, offline too, and are only asked for again after
// FUEL_TILE_TTL_MS. Requests are made per block of FUEL_BLOCK_TILES squared
// tiles (0.2 degrees): a fixed grid means riders on the same roads ask the
// Worker the very same questions, and it answers them from its cache.
// Bump when the question asked for the stations changes: tiles stored under an
// older one are still shown but asked for again (v2: ABC stations with
// incomplete tags are included).
export const FUEL_CACHE_VERSION = 2,
  FUEL_TILE_DEG = 0.05,
  FUEL_BLOCK_TILES = 4,
  FUEL_TILE_TTL_MS = 30 * 86400000,
  FUEL_MAX_TILES = 8000; // the oldest tiles go when there are more than this

export const fuelTileId = (lat, lon) =>
  `${Math.floor(lat / FUEL_TILE_DEG)}_${Math.floor(lon / FUEL_TILE_DEG)}`;
export function fuelTilesInBox(south, west, north, east, max = 1200) {
  const ids = [],
    y0 = Math.floor(south / FUEL_TILE_DEG),
    y1 = Math.floor(north / FUEL_TILE_DEG),
    x0 = Math.floor(west / FUEL_TILE_DEG),
    x1 = Math.floor(east / FUEL_TILE_DEG);
  if ((y1 - y0 + 1) * (x1 - x0 + 1) > max) return [];
  for (let y = y0; y <= y1; y++)
    for (let x = x0; x <= x1; x++) ids.push(`${y}_${x}`);
  return ids;
}
// The tiles around some points (a ride's next stretch), nearest points first
export function fuelTilesAround(points, ring = 1) {
  const seen = new Set(),
    ids = [];
  for (const [lat, lon] of points) {
    const y = Math.floor(lat / FUEL_TILE_DEG),
      x = Math.floor(lon / FUEL_TILE_DEG);
    for (let dy = -ring; dy <= ring; dy++)
      for (let dx = -ring; dx <= ring; dx++) {
        const id = `${y + dy}_${x + dx}`;
        if (!seen.has(id)) {
          seen.add(id);
          ids.push(id);
        }
      }
  }
  return ids;
}
// "300_1203" -> its block "75_300" (every block is a fixed group of tiles)
export const fuelBlockOf = (id) => {
  const [y, x] = id.split("_").map(Number);
  return `${Math.floor(y / FUEL_BLOCK_TILES)}_${Math.floor(x / FUEL_BLOCK_TILES)}`;
};
export function fuelBlockTiles(block) {
  const [by, bx] = block.split("_").map(Number),
    ids = [];
  for (let y = 0; y < FUEL_BLOCK_TILES; y++)
    for (let x = 0; x < FUEL_BLOCK_TILES; x++)
      ids.push(`${by * FUEL_BLOCK_TILES + y}_${bx * FUEL_BLOCK_TILES + x}`);
  return ids;
}
// The box to ask for a block: a hair inside its edges, so that the Worker's
// snapping to the 0.05 degree grid gives exactly the block.
export function fuelBlockBox(block) {
  const [by, bx] = block.split("_").map(Number),
    size = FUEL_TILE_DEG * FUEL_BLOCK_TILES,
    eps = 1e-6;
  return {
    south: by * size + eps,
    west: bx * size + eps,
    north: (by + 1) * size - eps,
    east: (bx + 1) * size - eps,
  };
}
// Points along the route ahead of the rider ([[lat, lon], ...], one every
// stepM metres up to spanM): the stretch whose fuel stations are wanted soon.
export function routePointsAhead(
  coords,
  cumulative,
  index,
  along,
  spanM = 40000,
  stepM = 2500,
) {
  const out = [];
  let next = along;
  for (let i = Math.max(0, index); i < coords.length; i++) {
    if (cumulative[i] > along + spanM) break;
    if (cumulative[i] >= next) {
      out.push([coords[i][1], coords[i][0]]);
      next = cumulative[i] + stepM;
    }
  }
  return out;
}

// IndexedDB behind a tiny promise API: get(ids) -> Map, put(id, value),
// remove(ids), all() -> [{ id, fetched }]. Null when the browser has none.
export function openIdbBackend(
  name = "rideflow-fuel",
  idb = globalThis.indexedDB,
) {
  if (!idb) return Promise.resolve(null);
  return new Promise((resolve) => {
    let req;
    try {
      req = idb.open(name, 1);
    } catch {
      return resolve(null);
    }
    req.onupgradeneeded = () => req.result.createObjectStore("tiles");
    req.onerror = req.onblocked = () => resolve(null);
    req.onsuccess = () => {
      const db = req.result;
      const run = (mode, fn) =>
        new Promise((res, rej) => {
          const tx = db.transaction("tiles", mode),
            out = fn(tx.objectStore("tiles"));
          tx.oncomplete = () => res(out.value);
          tx.onerror = tx.onabort = () => rej(tx.error);
        });
      resolve({
        async get(ids) {
          const found = new Map(),
            box = { value: found };
          await run("readonly", (store) => {
            for (const id of ids) {
              const r = store.get(id);
              r.onsuccess = () => r.result && found.set(id, r.result);
            }
            return box;
          });
          return found;
        },
        put: (id, value) =>
          run("readwrite", (store) => (store.put(value, id), {})),
        remove: (ids) =>
          run("readwrite", (store) => {
            for (const id of ids) store.delete(id);
            return {};
          }),
        async all() {
          const rows = [],
            box = { value: rows };
          await run("readonly", (store) => {
            const r = store.openCursor();
            r.onsuccess = () => {
              const c = r.result;
              if (!c) return;
              rows.push({ id: c.key, fetched: c.value.fetched });
              c.continue();
            };
            return box;
          });
          return rows;
        },
      });
    };
  });
}

// The tile store: what is loaded stays in memory; storing is best effort (a
// phone without IndexedDB, or a full disk, just means asking again next time).
export function createFuelTileStore({
  backend = openIdbBackend(),
  now = Date.now,
  maxTiles = FUEL_MAX_TILES,
} = {}) {
  const memory = new Map(); // id -> { fetched, stations }
  let saves = 0,
    ready = Promise.resolve(backend).catch(() => null);

  return {
    // -> Map id -> { fetched, stations } for the tiles that are known
    async load(ids) {
      const missing = ids.filter((id) => !memory.has(id)),
        db = await ready;
      if (missing.length && db) {
        try {
          for (const [id, tile] of await db.get(missing)) memory.set(id, tile);
        } catch {}
      }
      const out = new Map();
      for (const id of ids) if (memory.has(id)) out.set(id, memory.get(id));
      return out;
    },
    async save(id, stations) {
      const tile = { fetched: now(), stations, v: FUEL_CACHE_VERSION };
      memory.set(id, tile);
      const db = await ready;
      if (!db) return;
      try {
        await db.put(id, tile);
        if (++saves % 200 === 0) {
          const all = await db.all();
          if (all.length > maxTiles) {
            const drop = all
              .sort((a, b) => a.fetched - b.fetched)
              .slice(0, all.length - maxTiles)
              .map((r) => r.id);
            await db.remove(drop);
            for (const d of drop) memory.delete(d);
          }
        }
      } catch {}
    },
    isFresh: (tile, ttl = FUEL_TILE_TTL_MS) =>
      !!tile && tile.v === FUEL_CACHE_VERSION && now() - tile.fetched <= ttl,
  };
}

// The rider and the road ahead when there is no route (free riding): points
// 6, 14 and 24 km along the heading, when the rider is really moving.
export function positionAhead(
  lat,
  lon,
  heading,
  speedMs,
  spans = [6000, 14000, 24000],
) {
  const points = [[lat, lon]];
  if (!Number.isFinite(heading) || !(Number(speedMs) >= 2)) return points;
  const rad = (heading * Math.PI) / 180;
  for (const d of spans)
    points.push([
      lat + (Math.cos(rad) * d) / 111320,
      lon + (Math.sin(rad) * d) / (111320 * Math.cos((lat * Math.PI) / 180)),
    ]);
  return points;
}
