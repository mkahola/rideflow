// Builds the static road data (see js/roaddata.js) from OpenStreetMap through
// Overpass, one cell at a time. Used by scripts/build-road-data.mjs.
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { gzipSync } from "node:zlib";
import {
  camerasFromOverpass,
  inFinland,
  parseMaxspeed,
} from "../../js/nav-core.js";
import {
  ROAD_LAT_STEP,
  ROAD_LON_STEP,
  encodeCell,
  roadCellBounds,
} from "../../js/roaddata.js";

const MONTHS = [
  "jan",
  "feb",
  "mar",
  "apr",
  "may",
  "jun",
  "jul",
  "aug",
  "sep",
  "oct",
  "nov",
  "dec",
];

// The limit that applies in `month` (0-11): a maxspeed:conditional clause that
// names months ("100 @ (Dec-Feb)", "80 @ (Nov 1-Mar 31)", "100 @ (Dec)") wins
// over maxspeed. Clauses about time of day, weather or vehicles are ignored.
// Returns km/h or null.
export function resolveLimit(tags = {}, month = 0) {
  const base = parseMaxspeed(tags.maxspeed ?? tags["zone:maxspeed"]);
  for (const clause of String(tags["maxspeed:conditional"] ?? "").split(";")) {
    const m = /^\s*([^@]+?)\s*@\s*\(?\s*([^)]*?)\s*\)?\s*$/.exec(clause);
    if (!m) continue;
    const value = parseMaxspeed(m[1]);
    const range =
      /^([a-z]{3})[a-z]*\.?(?:\s+\d{1,2})?(?:\s*-\s*([a-z]{3})[a-z]*\.?(?:\s+\d{1,2})?)?$/i.exec(
        m[2],
      );
    if (!value || !range) continue;
    const from = MONTHS.indexOf(range[1].toLowerCase()),
      to = range[2] ? MONTHS.indexOf(range[2].toLowerCase()) : from;
    if (from < 0 || to < 0) continue;
    const inside =
      from <= to ? month >= from && month <= to : month >= from || month <= to;
    if (inside) return value;
  }
  return base;
}

// Douglas-Peucker on [lat, lon] points, tolerance in metres.
export function simplifyLine(points, tolM = 2) {
  if (points.length < 3) return points;
  const kx = 111320 * Math.cos((points[0][0] * Math.PI) / 180),
    ky = 111320;
  const keep = new Uint8Array(points.length);
  keep[0] = keep[points.length - 1] = 1;
  const stack = [[0, points.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    let worst = 0,
      at = -1;
    const ax = points[a][1] * kx,
      ay = points[a][0] * ky,
      vx = points[b][1] * kx - ax,
      vy = points[b][0] * ky - ay,
      len2 = vx * vx + vy * vy;
    for (let i = a + 1; i < b; i++) {
      const px = points[i][1] * kx - ax,
        py = points[i][0] * ky - ay;
      const t = len2 ? Math.max(0, Math.min(1, (px * vx + py * vy) / len2)) : 0;
      const d = Math.hypot(px - t * vx, py - t * vy);
      if (d > worst) {
        worst = d;
        at = i;
      }
    }
    if (at >= 0 && worst > tolM) {
      keep[at] = 1;
      stack.push([a, at], [at, b]);
    }
  }
  return points.filter((_, i) => keep[i]);
}

// Overpass elements of one cell -> { ways: [{ id, limit, g }], cameras }
export function cellData(wayData, cameraData, month) {
  const ways = [],
    seen = new Set();
  for (const e of wayData?.elements || []) {
    if (e.type !== "way" || seen.has(e.id) || !Array.isArray(e.geometry))
      continue;
    seen.add(e.id);
    const limit = resolveLimit(e.tags, month);
    if (!limit) continue;
    const g = simplifyLine(
      e.geometry
        .filter((n) => n && Number.isFinite(n.lat) && Number.isFinite(n.lon))
        .map((n) => [n.lat, n.lon]),
    );
    if (g.length >= 2) ways.push({ id: e.id, limit, g });
  }
  return { ways, cameras: camerasFromOverpass(cameraData) };
}

const boxText = (b) => [b.south, b.west, b.north, b.east].join(",");
export const waysQuery = (b) =>
  `[out:json][timeout:180][maxsize:1073741824];(way["highway"]["maxspeed"](${boxText(b)});way["highway"]["zone:maxspeed"](${boxText(b)});way["highway"]["maxspeed:conditional"](${boxText(b)}););out tags geom;`;
export const camerasQuery = (b) =>
  `[out:json][timeout:60];(node["highway"="speed_camera"](${boxText(b)});node["enforcement"="maxspeed"](${boxText(b)}););out;`;

// The cells to build: those that reach Finland (or a margin around it).
export function finlandCells() {
  const ids = [];
  for (let iy = Math.floor(59.5 / ROAD_LAT_STEP); iy <= 351; iy++)
    for (let ix = Math.floor(18.5 / ROAD_LON_STEP); ix <= 80; ix++) {
      const b = roadCellBounds(`${iy}_${ix}`);
      let touches = false;
      for (let a = -1; a <= 7 && !touches; a++)
        for (let o = -1; o <= 7 && !touches; o++)
          touches = inFinland(
            b.south + ((b.north - b.south) * a) / 6,
            b.west + ((b.east - b.west) * o) / 6,
          );
      if (touches) ids.push(`${iy}_${ix}`);
    }
  return ids;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Keep a cooldown per public Overpass instance when it asks us to slow down.
const endpointCooldownUntil = new Map();
function retryAfterMs(response) {
  const value = response.headers.get("retry-after");
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : null;
}

// One Overpass question, over the servers in turn, a few rounds.
async function ask(
  query,
  { endpoints, fetchImpl, retries = 6, waitMs = 50000 },
) {
  let last = "";
  for (let round = 0; round < retries; round++) {
    if (round) await sleep(waitMs * round);
    for (const endpoint of endpoints) {
      const remaining = (endpointCooldownUntil.get(endpoint) ?? 0) - Date.now();
      if (remaining > 0) await sleep(remaining);
      try {
        const res = await fetchImpl(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: `data=${encodeURIComponent(query)}`,
        });
        if (!res.ok) {
          const error = Error(`HTTP ${res.status}`);
          error.status = res.status;
          if (res.status === 429 || res.status === 503) {
            retryableServerError = true;
            const serverDelay = retryAfterMs(res),
              fallbackDelay = Math.min(60_000, waitMs * 2 ** (round + 1));
            endpointCooldownUntil.set(
              endpoint,
              Date.now() + (serverDelay ?? fallbackDelay),
            );
          }
          throw error;
        }

        const data = JSON.parse(await res.text());
        if (data.remark && !(data.elements || []).length)
          throw Error(String(data.remark).slice(0, 80));
        return data;
      } catch (err) {
        if (err.status === 429 || err.status === 503)
          retryableServerError = true;
         last = `${new URL(endpoint).host}: ${err.message}`;
      }
    }
  }
  const error = Error(last);
  error.retryableServerError = retryableServerError;
  throw error;
}

// A cell that is too big for one answer is asked as its four quarters.
async function askBox(makeQuery, box, options, depth = 0) {
  try {
    return await ask(makeQuery(box), options);
  } catch (err) {
    if (depth >= 2) throw err;
    const midLat = (box.south + box.north) / 2,
      midLon = (box.west + box.east) / 2,
      merged = { elements: [] };
    for (const q of [
      { ...box, north: midLat, east: midLon },
      { ...box, north: midLat, west: midLon },
      { ...box, south: midLat, east: midLon },
      { ...box, south: midLat, west: midLon },
    ])
      merged.elements.push(
        ...(await askBox(makeQuery, q, options, depth + 1)).elements,
      );
    return merged;
  }
}

// Writes <out>/cells/<id>.json.gz and <out>/manifest.json. Throws when any
// cell could not be built: a half-built country must not replace a good one.
export async function buildRoadData({
  out,
  date = new Date(),
  endpoints,
  fetchImpl = fetch,
  cells = finlandCells(),
  delayMs = 1000,
  log = () => {},
  retries = 6,
  waitMs = 50000,
}) {
  const month = date.getUTCMonth(),
    options = { endpoints, fetchImpl, retries, waitMs };
  const dir = path.join(out, "cells");
  await rm(out, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  const manifest = {
    v: 1,
    generated: date.toISOString(),
    month: date.toISOString().slice(0, 7),
    grid: { lat: ROAD_LAT_STEP, lon: ROAD_LON_STEP },
    covered: [],
    cells: {},
  };
  const failed = [];
  for (const [n, id] of cells.entries()) {
    const box = roadCellBounds(id);
    try {
      const wayData = await askBox(waysQuery, box, options);
      await sleep(delayMs);
      const cameraData = await askBox(camerasQuery, box, options);
      const { ways, cameras: all } = cellData(wayData, cameraData, month);
      // a camera belongs to the one cell it stands in
      const cameras = all.filter(
        (c) =>
          c.lat >= box.south &&
          c.lat < box.north &&
          c.lon >= box.west &&
          c.lon < box.east,
      );
      manifest.covered.push(id);
      if (ways.length || cameras.length) {
        const bytes = gzipSync(JSON.stringify(encodeCell(id, ways, cameras)), {
          level: 9,
        });
        await writeFile(path.join(dir, `${id}.json.gz`), bytes);
        manifest.cells[id] = {
          ways: ways.length,
          cameras: cameras.length,
          bytes: bytes.length,
        };
      }
      log(
        `${n + 1}/${cells.length} ${id}: ${ways.length} ways, ${cameras.length} cameras`,
      );
    } catch (err) {
      failed.push(`${id}: ${err.message}`);
      log(`${n + 1}/${cells.length} ${id} FAILED ${err.message}`);
    }
    await sleep(delayMs);
  }
  if (failed.length)
    throw Error(
      `${failed.length} cells failed:\n${failed.slice(0, 20).join("\n")}`,
    );
  // the manifest goes in last (and is the file the app reads first)
  await writeFile(path.join(out, "manifest.tmp"), JSON.stringify(manifest));
  await rename(path.join(out, "manifest.tmp"), path.join(out, "manifest.json"));
  return manifest;
}

export async function readManifest(out) {
  return JSON.parse(await readFile(path.join(out, "manifest.json"), "utf8"));
}
