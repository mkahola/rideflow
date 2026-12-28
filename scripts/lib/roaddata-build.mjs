// Builds the static road data (see js/roaddata.js) from OpenStreetMap through
// Overpass, one cell at a time. Used by scripts/build-road-data.mjs.
import {
  copyFile,
  mkdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { gzipSync } from "node:zlib";
import {
  camerasFromOverpass,
  inFinland,
  parseMaxspeed,
} from "../../js/nav-core.js";
import { createOverpassClient } from "./overpass-client.mjs";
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
// Ways and cameras of a cell in one request (the ways first, the cameras
// after them; the elements come back in that order).
export const cellQuery = (b) =>
  `[out:json][timeout:180][maxsize:1073741824];(way["highway"]["maxspeed"](${boxText(b)});way["highway"]["zone:maxspeed"](${boxText(b)});way["highway"]["maxspeed:conditional"](${boxText(b)}););out tags geom;(node["highway"="speed_camera"](${boxText(b)});node["enforcement"="maxspeed"](${boxText(b)}););out;`;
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

// A cell that is too big for one answer (and only then: a busy server is waited
// for, not answered with four times as many questions) is asked as quarters.
async function askBox(client, makeQuery, box, depth = 0) {
  try {
    return await client.ask(makeQuery(box));
  } catch (err) {
    if (!err.tooBig || depth >= 2) throw err;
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
        ...(await askBox(client, makeQuery, q, depth + 1)).elements,
      );
    return merged;
  }
}

// Writes <out>/cells/<id>.json.gz and <out>/manifest.json. Cells that fail are
// asked again after the others (a busy server is often free later); the build
// throws when some still fail: a half-built country must not replace a good one.
export async function buildRoadData({
  out,
  date = new Date(),
  endpoints,
  fetchImpl = fetch,
  cells = finlandCells(),
  delayMs = 3000, // least gap between two Overpass requests
  maxAttempts = 12,
  extraPasses = 3, // rounds over the failed cells
  passWaitMs = 120000,
  maxConsecutiveFailures = 6, // Overpass is struggling: let it rest
  restMs = 15 * 60 * 1000, // how long it rests
  maxRests = 4, // rests in a row without one good answer: it is down, stop
  part = null, // { index, count }: only this share of the cells, no manifest
  sleepImpl = sleep,
  log = () => {},
}) {
  if (part) cells = shardCells(cells, part.index, part.count);
  const month = date.getUTCMonth(),
    client = createOverpassClient({
      endpoints,
      fetchImpl,
      gapMs: delayMs,
      maxAttempts,
      sleep: sleepImpl,
      log,
    });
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
  async function buildCell(id) {
    const box = roadCellBounds(id);
    // ways and cameras in one request: half the load on the servers
    const data = await askBox(client, cellQuery, box);
    const { ways, cameras: all } = cellData(data, data, month);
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
    return `${ways.length} ways, ${cameras.length} cameras`;
  }
  let todo = cells,
    errors = new Map();
  for (let pass = 0; todo.length && pass <= extraPasses; pass++) {
    if (pass) {
      log(`Pass ${pass + 1}: ${todo.length} cells to try again`);
      await sleepImpl(passWaitMs);
    }
    const failed = [];
    let inARow = 0,
      rests = 0;
    for (const [n, id] of todo.entries()) {
      try {
        log(`${n + 1}/${todo.length} ${id}: ${await buildCell(id)}`);
        errors.delete(id);
        inARow = rests = 0;
      } catch (err) {
        failed.push(id);
        errors.set(id, err.message);
        log(`${n + 1}/${todo.length} ${id} FAILED ${err.message}`);
        if (++inARow >= maxConsecutiveFailures) {
          // Not this cell: the servers. Leave them alone for a while instead of
          // hammering on (and instead of giving the whole share up at once).
          if (++rests > maxRests)
            throw Error(
              `Overpass did not answer in ${rests} rests of ${Math.round(restMs / 60000)} min (last: ${err.message}). Run it again later.`,
            );
          log(
            `${inARow} cells in a row failed: resting ${Math.round(restMs / 60000)} min (${rests}/${maxRests})`,
          );
          await sleepImpl(restMs);
          inARow = 0;
        }
      }
    }
    todo = failed;
  }
  if (todo.length)
    throw Error(
      `${todo.length} cells failed:\n${todo
        .slice(0, 20)
        .map((id) => `${id}: ${errors.get(id)}`)
        .join("\n")}`,
    );
  manifest.covered.sort();
  if (part) {
    // one share of the country: the merge step makes the manifest from all shares
    await writeFile(
      path.join(out, "part.json"),
      JSON.stringify({ ...manifest, part }),
    );
    return manifest;
  }
  // the manifest goes in last (and is the file the app reads first)
  await writeFile(path.join(out, "manifest.tmp"), JSON.stringify(manifest));
  await rename(path.join(out, "manifest.tmp"), path.join(out, "manifest.json"));
  return manifest;
}

// Cell number `index` of `count` shares: every count-th cell, so the shares are
// about equally heavy (a share of neighbours would put all of Helsinki in one).
export function shardCells(cells, index, count) {
  if (!(count >= 1) || !(index >= 0 && index < count))
    throw Error(`bad part ${index}/${count}`);
  return cells.filter((_, i) => i % count === index);
}

// Puts the shares (folders with part.json and cells/) together into the folder
// the upload takes: all cells and one manifest. Throws unless every share is
// there exactly once and together they cover every expected cell.
export async function mergeRoadData({
  inputs,
  out,
  expected = finlandCells(),
}) {
  const parts = [];
  for (const dir of inputs)
    parts.push({
      dir,
      ...JSON.parse(await readFile(path.join(dir, "part.json"), "utf8")),
    });
  if (!parts.length) throw Error("no parts to merge");
  const count = parts[0].part.count;
  const seen = new Set(parts.map((p) => p.part.index));
  const missing = Array.from({ length: count }, (_, i) => i).filter(
    (i) => !seen.has(i),
  );
  if (
    parts.some((p) => p.part.count !== count) ||
    seen.size !== parts.length ||
    missing.length
  )
    throw Error(
      `parts missing or doubled (have ${[...seen].sort((a, b) => a - b)} of ${count}; missing ${missing})`,
    );
  const covered = parts.flatMap((p) => p.covered).sort();
  const lost = expected.filter((id) => !covered.includes(id));
  if (lost.length)
    throw Error(`${lost.length} cells are in no part: ${lost.slice(0, 10)}`);
  await rm(out, { recursive: true, force: true });
  await mkdir(path.join(out, "cells"), { recursive: true });
  const manifest = {
    v: 1,
    generated: parts.map((p) => p.generated).sort()[0], // the oldest share decides the age
    month: parts.map((p) => p.month).sort()[0],
    grid: parts[0].grid,
    covered,
    cells: {},
  };
  for (const p of parts)
    for (const [id, meta] of Object.entries(p.cells)) {
      await copyFile(
        path.join(p.dir, "cells", `${id}.json.gz`),
        path.join(out, "cells", `${id}.json.gz`),
      );
      manifest.cells[id] = meta;
    }
  await writeFile(path.join(out, "manifest.tmp"), JSON.stringify(manifest));
  await rename(path.join(out, "manifest.tmp"), path.join(out, "manifest.json"));
  return manifest;
}

export async function readManifest(out) {
  return JSON.parse(await readFile(path.join(out, "manifest.json"), "utf8"));
}
