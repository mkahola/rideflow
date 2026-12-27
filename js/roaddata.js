// Speed limits and speed cameras of Finland, precomputed once a month
// (scripts/build-road-data.mjs) and served as static files by the Worker from
// R2: /roaddata/manifest.json and /roaddata/cells/<id>.json.gz. The country is
// cut into cells of ROAD_LAT_STEP x ROAD_LON_STEP degrees (about 22 km square);
// a cell holds every way with a speed limit that touches it (geometry
// simplified, the season of the build month already resolved) and every
// camera inside it. A route or a ride needs a handful of cells instead of a
// hundred live Overpass requests. The manifest lists the cells that were built
// ("covered") and those of them that have any data. Anything that is not covered (abroad, no
// data, a stale or missing manifest, a failed download) answers null and the
// app asks the live lookups as before.
import { timedFetch } from "./net.js";

export const ROAD_LAT_STEP = 0.2,
  ROAD_LON_STEP = 0.4,
  ROAD_COORD_SCALE = 1e5;

export const roadCellId = (lat, lon) =>
  `${Math.floor(lat / ROAD_LAT_STEP)}_${Math.floor(lon / ROAD_LON_STEP)}`;
export function roadCellBounds(id) {
  const [iy, ix] = id.split("_").map(Number);
  return {
    south: iy * ROAD_LAT_STEP,
    north: (iy + 1) * ROAD_LAT_STEP,
    west: ix * ROAD_LON_STEP,
    east: (ix + 1) * ROAD_LON_STEP,
  };
}
// Ids of the cells touched by a box (a few degrees at most)
export function roadCellsForBox(south, west, north, east) {
  const ids = [];
  for (
    let iy = Math.floor(south / ROAD_LAT_STEP);
    iy <= Math.floor(north / ROAD_LAT_STEP);
    iy++
  )
    for (
      let ix = Math.floor(west / ROAD_LON_STEP);
      ix <= Math.floor(east / ROAD_LON_STEP);
      ix++
    )
      ids.push(`${iy}_${ix}`);
  return ids;
}

// File format of a cell (JSON, gzipped):
//   { v: 1, id, ways: [[osmId, kmh, lat0, lon0, dLat1, dLon1, ...], ...],
//     cameras: [[osmId, lat, lon, kmh | 0, direction | null], ...] }
// Coordinates are integers in 1e-5 degrees (about 1 m); a way stores its first
// point and then the step from each point to the next.
export function encodeCell(id, ways, cameras) {
  const q = (v) => Math.round(v * ROAD_COORD_SCALE);
  return {
    v: 1,
    id,
    ways: ways.map((w) => {
      const out = [w.id, w.limit];
      let pla = 0,
        plo = 0;
      for (const [la, lo] of w.g) {
        const a = q(la),
          o = q(lo);
        out.push(a - pla, o - plo);
        pla = a;
        plo = o;
      }
      return out;
    }),
    cameras: cameras.map((c) => [
      c.id,
      q(c.lat),
      q(c.lon),
      c.limit || 0,
      Number.isFinite(c.direction) ? c.direction : null,
    ]),
  };
}
// -> { ways: [{ id, s, g: [[lat, lon], ...] }], cameras: [{ id, lat, lon, limit, direction }] }
// (the shapes the live lookups give, so the rest of the app cannot tell)
export function decodeCell(data) {
  if (data?.v !== 1 || !Array.isArray(data.ways)) throw Error("bad cell");
  const f = (v) => v / ROAD_COORD_SCALE;
  return {
    ways: data.ways.map(([id, limit, ...d]) => {
      const g = [];
      let a = 0,
        o = 0;
      for (let i = 0; i + 1 < d.length; i += 2) {
        a += d[i];
        o += d[i + 1];
        g.push([f(a), f(o)]);
      }
      return { id, s: String(limit), g };
    }),
    cameras: (data.cameras || []).map(([id, la, lo, limit, direction]) => ({
      id,
      lat: f(la),
      lon: f(lo),
      limit,
      direction,
    })),
  };
}

const keyOf = (lat, lon, step) =>
  `${Math.floor(lat / step)}:${Math.floor(lon / step)}`;

// A set of grid squares (0.004 degrees, about 440 m) that the route or the
// circle touches, grown by one square: a quick test "is this near the route".
function nearSet(coords) {
  const STEP = 0.004,
    keys = new Set();
  const add = (lat, lon) => {
    const y = Math.floor(lat / STEP),
      x = Math.floor(lon / STEP);
    for (let dy = -1; dy <= 1; dy++)
      for (let dx = -1; dx <= 1; dx++) keys.add(`${y + dy}:${x + dx}`);
  };
  for (let i = 0; i < coords.length; i++) {
    const [lon, lat] = coords[i];
    add(lat, lon);
    const next = coords[i + 1];
    if (next) {
      // long straight pieces: a point every ~250 m
      const n = Math.floor(
        Math.max(Math.abs(next[1] - lat), Math.abs(next[0] - lon)) / 0.0025,
      );
      for (let k = 1; k <= n; k++)
        add(
          lat + ((next[1] - lat) * k) / (n + 1),
          lon + ((next[0] - lon) * k) / (n + 1),
        );
    }
  }
  return { keys, STEP };
}
function wayNear(way, { keys, STEP }) {
  const g = way.g;
  for (let i = 0; i < g.length; i++) {
    if (keys.has(keyOf(g[i][0], g[i][1], STEP))) return true;
    const next = g[i + 1];
    if (next) {
      const n = Math.floor(
        Math.max(Math.abs(next[0] - g[i][0]), Math.abs(next[1] - g[i][1])) /
          0.0025,
      );
      for (let k = 1; k <= n; k++)
        if (
          keys.has(
            keyOf(
              g[i][0] + ((next[0] - g[i][0]) * k) / (n + 1),
              g[i][1] + ((next[1] - g[i][1]) * k) / (n + 1),
              STEP,
            ),
          )
        )
          return true;
    }
  }
  return false;
}

export function createRoadData({
  base,
  fetchImpl = timedFetch,
  now = Date.now,
  maxAgeDays = 45, // older data than this (a missed monthly build) is not used
  keepCells = 48,
  retryMs = 5 * 60 * 1000,
} = {}) {
  let manifestPromise = null,
    manifestFailedAt = 0;
  const cache = new Map(); // id -> decoded cell (oldest first)
  const loading = new Map();

  function manifest() {
    if (manifestPromise) return manifestPromise;
    if (manifestFailedAt && now() - manifestFailedAt < retryMs)
      return Promise.resolve(null);
    manifestPromise = (async () => {
      try {
        const res = await fetchImpl(`${base}/manifest.json`);
        if (!res.ok) throw Error(`HTTP ${res.status}`);
        const m = await res.json();
        const age = (now() - Date.parse(m.generated)) / 86400000;
        if (m.v !== 1 || !m.cells || !m.covered || !(age <= maxAgeDays))
          throw Error("unusable manifest");
        m.coveredSet = new Set(m.covered);
        return m;
      } catch {
        manifestFailedAt = now();
        manifestPromise = null; // asked again after retryMs
        return null;
      }
    })();
    return manifestPromise;
  }

  async function cell(id) {
    if (cache.has(id)) {
      const hit = cache.get(id);
      cache.delete(id);
      cache.set(id, hit);
      return hit;
    }
    if (!loading.has(id))
      loading.set(
        id,
        (async () => {
          try {
            const res = await fetchImpl(`${base}/cells/${id}.json.gz`);
            if (!res.ok) throw Error(`HTTP ${res.status}`);
            const decoded = decodeCell(await res.json());
            cache.set(id, decoded);
            while (cache.size > keepCells)
              cache.delete(cache.keys().next().value);
            return decoded;
          } finally {
            loading.delete(id);
          }
        })(),
      );
    return loading.get(id);
  }

  // The decoded cells for a box. A cell that was built but has no entry has no
  // data (sea, wilderness) and counts as empty; one that was never built
  // (abroad) means null: not covered, ask live.
  async function cellsFor(south, west, north, east) {
    const m = await manifest();
    if (!m) return null;
    const all = roadCellsForBox(south, west, north, east);
    if (!all.every((id) => m.coveredSet.has(id))) return null;
    const ids = all.filter((id) => m.cells[id]);
    try {
      const out = [];
      for (let i = 0; i < ids.length; i += 4)
        out.push(...(await Promise.all(ids.slice(i, i + 4).map(cell))));
      return out;
    } catch {
      return null;
    }
  }

  const dedupe = (lists, pick) => {
    const seen = new Set(),
      out = [];
    for (const list of lists)
      for (const item of list[pick])
        if (!seen.has(item.id)) {
          seen.add(item.id);
          out.push(item);
        }
    return out;
  };

  return {
    manifest,
    // Ways and cameras near a route ([[lon, lat], ...]), or null
    async forRoute(coords) {
      if (!coords?.length) return null;
      let south = 90,
        north = -90,
        west = 180,
        east = -180;
      for (const [lon, lat] of coords) {
        south = Math.min(south, lat);
        north = Math.max(north, lat);
        west = Math.min(west, lon);
        east = Math.max(east, lon);
      }
      const cells = await cellsFor(south, west, north, east);
      if (!cells) return null;
      const near = nearSet(coords);
      return {
        ways: dedupe(cells, "ways").filter((w) => wayNear(w, near)),
        cameras: dedupe(cells, "cameras").filter((c) =>
          near.keys.has(keyOf(c.lat, c.lon, near.STEP)),
        ),
      };
    },
    // Ways within radiusM of a point, or null
    async waysAround(lat, lon, radiusM) {
      const dLat = radiusM / 111320,
        dLon = radiusM / (111320 * Math.cos((lat * Math.PI) / 180));
      const cells = await cellsFor(
        lat - dLat,
        lon - dLon,
        lat + dLat,
        lon + dLon,
      );
      if (!cells) return null;
      return dedupe(cells, "ways").filter((w) => {
        let s = 90,
          n = -90,
          e = -180,
          wv = 180;
        for (const [la, lo] of w.g) {
          s = Math.min(s, la);
          n = Math.max(n, la);
          wv = Math.min(wv, lo);
          e = Math.max(e, lo);
        }
        return (
          n >= lat - dLat &&
          s <= lat + dLat &&
          e >= lon - dLon &&
          wv <= lon + dLon
        );
      });
    },
    // Cameras within radiusM of a point, or null
    async camerasAround(lat, lon, radiusM) {
      const dLat = radiusM / 111320,
        dLon = radiusM / (111320 * Math.cos((lat * Math.PI) / 180));
      const cells = await cellsFor(
        lat - dLat,
        lon - dLon,
        lat + dLat,
        lon + dLon,
      );
      if (!cells) return null;
      return dedupe(cells, "cameras").filter(
        (c) => Math.abs(c.lat - lat) <= dLat && Math.abs(c.lon - lon) <= dLon,
      );
    },
  };
}
