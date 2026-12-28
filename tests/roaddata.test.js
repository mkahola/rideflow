import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import {
  createRoadData,
  decodeCell,
  encodeCell,
  roadCellBounds,
  roadCellId,
  roadCellsForBox,
} from "../js/roaddata.js";
import {
  buildRoadData,
  cellData,
  mergeRoadData,
  resolveLimit,
  shardCells,
  simplifyLine,
} from "../scripts/lib/roaddata-build.mjs";
import { buildCumulative, matchSpeedLimits } from "../js/nav-core.js";

test("cells: id and bounds agree, a box lists every cell it touches", () => {
  const id = roadCellId(60.17, 24.94); // Helsinki
  assert.equal(id, "300_62");
  const b = roadCellBounds(id);
  assert.ok(b.south <= 60.17 && 60.17 < b.north);
  assert.ok(b.west <= 24.94 && 24.94 < b.east);
  assert.deepEqual(roadCellsForBox(60.1, 24.7, 60.3, 25.3), [
    "300_61",
    "300_62",
    "300_63",
    "301_61",
    "301_62",
    "301_63",
  ]);
});

test("cell file: encode and decode give the ways and cameras back (to 1 m)", () => {
  const ways = [
    {
      id: 11,
      limit: 80,
      g: [
        [60.2, 24.9],
        [60.20123, 24.90456],
        [60.2, 24.91],
      ],
    },
  ];
  const cameras = [{ id: 5, lat: 60.2, lon: 24.9, limit: 80, direction: 45 }];
  const out = decodeCell(
    JSON.parse(JSON.stringify(encodeCell("300_62", ways, cameras))),
  );
  assert.deepEqual(out.ways, [{ id: 11, s: "80", g: ways[0].g }]);
  assert.deepEqual(out.cameras, cameras);
  assert.throws(() => decodeCell({ v: 2 }));
});

test("resolveLimit: the season of the build month decides", () => {
  const tags = { maxspeed: "120", "maxspeed:conditional": "100 @ (Dec-Feb)" };
  assert.equal(resolveLimit(tags, 11), 100); // December
  assert.equal(resolveLimit(tags, 1), 100); // February
  assert.equal(resolveLimit(tags, 6), 120); // July
  const winter = {
    maxspeed: "100",
    "maxspeed:conditional": "80 @ (Nov 1-Mar 31); 60 @ (wet)",
  };
  assert.equal(resolveLimit(winter, 0), 80);
  assert.equal(resolveLimit(winter, 9), 100);
  assert.equal(resolveLimit({ "zone:maxspeed": "FI:30" }, 3), 30);
  assert.equal(resolveLimit({ highway: "residential" }, 3), null);
  assert.equal(
    resolveLimit({ "maxspeed:conditional": "80 @ (Oct-Mar)" }, 11),
    80,
  );
  assert.equal(
    resolveLimit({ "maxspeed:conditional": "80 @ (Oct-Mar)" }, 6),
    null,
  );
});

test("simplifyLine drops points within 2 m of the line and keeps the corner", () => {
  const line = [
    [60, 24],
    [60.0000005, 24.001], // 0.05 m off the straight line
    [60, 24.002],
    [60.001, 24.002], // a corner
  ];
  const out = simplifyLine(line);
  assert.deepEqual(out, [line[0], line[2], line[3]]);
});

// A fake Overpass: a road in cell 300_62 and a camera 1 km north of it
function fakeOverpass({ failFirstBig = false } = {}) {
  let calls = 0;
  const road = {
    type: "way",
    id: 11,
    tags: {
      highway: "primary",
      maxspeed: "80",
      "maxspeed:conditional": "100 @ (Dec-Feb)",
    },
    geometry: [
      { lat: 60.1, lon: 24.9 },
      { lat: 60.1, lon: 24.95 },
      { lat: 60.1, lon: 25.0 },
    ],
  };
  const camera = {
    type: "node",
    id: 5,
    lat: 60.11,
    lon: 24.91,
    tags: { highway: "speed_camera", maxspeed: "80" },
  };
  const fetchImpl = async (url, init) => {
    calls++;
    const q = decodeURIComponent(String(init.body));
    const m = /\(([\d.]+),([\d.]+),([\d.]+),([\d.]+)\)/.exec(q);
    const [s, w, n, e] = m.slice(1).map(Number);
    if (failFirstBig && n - s > 0.15)
      return new Response(
        JSON.stringify({
          elements: [],
          remark: "runtime error: Query timed out",
        }),
      );
    const inside = (lat, lon) => lat >= s && lat <= n && lon >= w && lon <= e;
    const elements = [];
    if (road.geometry.some((g) => inside(g.lat, g.lon))) elements.push(road);
    if (inside(camera.lat, camera.lon)) elements.push(camera);
    return new Response(JSON.stringify({ elements }));
  };
  return { fetchImpl, calls: () => calls };
}
const noSleep = () => Promise.resolve();
const ENDPOINTS = ["https://overpass.test/api/interpreter"];

test("build: writes gzipped cells and a manifest; the season is resolved", async () => {
  const out = await mkdtemp(path.join(tmpdir(), "rd-"));
  const fake = fakeOverpass();
  const manifest = await buildRoadData({
    out,
    date: new Date("2027-01-01T03:00:00Z"),
    endpoints: ENDPOINTS,
    fetchImpl: fake.fetchImpl,
    cells: ["300_62", "300_63", "301_62"],
    delayMs: 0,
    sleepImpl: noSleep,
  });
  assert.equal(manifest.month, "2027-01");
  assert.deepEqual(manifest.covered, ["300_62", "300_63", "301_62"]);
  assert.deepEqual(Object.keys(manifest.cells), ["300_62"]); // the other two have nothing
  const cell = decodeCell(
    JSON.parse(
      gunzipSync(await readFile(path.join(out, "cells", "300_62.json.gz"))),
    ),
  );
  assert.equal(cell.ways[0].s, "100"); // January: the winter limit
  assert.equal(cell.cameras[0].limit, 80);
  assert.equal(
    JSON.parse(await readFile(path.join(out, "manifest.json"), "utf8")).v,
    1,
  );
});

test("build: a cell too big for one answer is asked as quarters", async () => {
  const out = await mkdtemp(path.join(tmpdir(), "rd-"));
  const fake = fakeOverpass({ failFirstBig: true });
  const manifest = await buildRoadData({
    out,
    date: new Date("2027-07-01T03:00:00Z"),
    endpoints: ENDPOINTS,
    fetchImpl: fake.fetchImpl,
    cells: ["300_62"],
    delayMs: 0,
    sleepImpl: noSleep,
    extraPasses: 0,
    maxAttempts: 2,
  });
  assert.equal(manifest.cells["300_62"].ways, 1);
  const cell = decodeCell(
    JSON.parse(
      gunzipSync(await readFile(path.join(out, "cells", "300_62.json.gz"))),
    ),
  );
  assert.equal(cell.ways[0].s, "80"); // July
  assert.equal(cell.ways.length, 1); // seen in several quarters, kept once
});

test("build: any failed cell fails the build and leaves no manifest", async () => {
  const out = await mkdtemp(path.join(tmpdir(), "rd-"));
  await assert.rejects(
    buildRoadData({
      out,
      endpoints: ENDPOINTS,
      fetchImpl: async () => new Response("no", { status: 429 }),
      cells: ["300_62"],
      delayMs: 0,
      sleepImpl: noSleep,
      extraPasses: 0,
      maxAttempts: 2,
    }),
    /1 cells failed/,
  );
  await assert.rejects(readFile(path.join(out, "manifest.json")));
});

test("build: shares are interleaved, make part.json, and merge into one manifest", async () => {
  const cells = ["300_62", "300_63", "301_62", "301_63"];
  assert.deepEqual(shardCells(cells, 0, 2), ["300_62", "301_62"]);
  assert.deepEqual(shardCells(cells, 1, 2), ["300_63", "301_63"]);
  assert.throws(() => shardCells(cells, 2, 2));
  const dirs = [];
  for (const index of [0, 1]) {
    const out = await mkdtemp(path.join(tmpdir(), "rd-"));
    dirs.push(out);
    await buildRoadData({
      out,
      date: new Date("2027-01-01T03:00:00Z"),
      endpoints: ENDPOINTS,
      fetchImpl: fakeOverpass().fetchImpl,
      cells,
      part: { index, count: 2 },
      delayMs: 0,
      sleepImpl: noSleep,
    });
    await assert.rejects(readFile(path.join(out, "manifest.json")));
  }
  const out = await mkdtemp(path.join(tmpdir(), "rd-"));
  const m = await mergeRoadData({ inputs: dirs, out, expected: cells });
  assert.deepEqual(m.covered, cells);
  assert.deepEqual(Object.keys(m.cells), ["300_62"]);
  assert.ok(await readFile(path.join(out, "cells", "300_62.json.gz")));
  assert.equal(
    JSON.parse(await readFile(path.join(out, "manifest.json"), "utf8")).v,
    1,
  );
  // a missing share, a doubled share and an incomplete cover are all refused
  await assert.rejects(
    mergeRoadData({ inputs: [dirs[0]], out, expected: cells }),
    /missing/,
  );
  await assert.rejects(
    mergeRoadData({ inputs: [dirs[0], dirs[0]], out, expected: cells }),
    /missing or doubled/,
  );
  await assert.rejects(
    mergeRoadData({ inputs: dirs, out, expected: [...cells, "9_9"] }),
    /no part/,
  );
});

test("build: rests when Overpass struggles, finishes when it recovers, gives up when it is down", async () => {
  const cells = Array.from({ length: 12 }, (_, i) => `300_${i}`);
  const naps = [];
  const sleepImpl = async (ms) => void naps.push(ms);
  // down for the first 14 requests, then fine
  let calls = 0;
  const good = fakeOverpass().fetchImpl;
  const m = await buildRoadData({
    out: await mkdtemp(path.join(tmpdir(), "rd-")),
    endpoints: ENDPOINTS,
    fetchImpl: (...a) =>
      ++calls <= 14 ? new Response("down", { status: 504 }) : good(...a),
    cells,
    delayMs: 0,
    sleepImpl,
    maxAttempts: 1,
    maxConsecutiveFailures: 3,
    restMs: 777,
    extraPasses: 2,
  });
  assert.equal(m.covered.length, 12);
  assert.ok(naps.includes(777), "it rested");
  // always down: stops after maxRests rests, not after all the cells
  const out = await mkdtemp(path.join(tmpdir(), "rd-"));
  calls = 0;
  await assert.rejects(
    buildRoadData({
      out,
      endpoints: ENDPOINTS,
      fetchImpl: async () => (calls++, new Response("down", { status: 504 })),
      cells: Array.from({ length: 80 }, (_, i) => `300_${i}`),
      delayMs: 0,
      sleepImpl,
      maxAttempts: 1,
      maxConsecutiveFailures: 3,
      maxRests: 2,
    }),
    /did not answer in 3 rests/,
  );
  assert.ok(calls < 30);
});

// The Worker's side: serve a built folder
async function serve(out, { generated } = {}) {
  const manifest = JSON.parse(
    await readFile(path.join(out, "manifest.json"), "utf8"),
  );
  if (generated) manifest.generated = generated;
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    const name =
      String(url).split("/roaddata/")[1] ?? String(url).split("/rd/")[1];
    if (name === "manifest.json") return new Response(JSON.stringify(manifest));
    try {
      const raw = gunzipSync(await readFile(path.join(out, name)));
      return new Response(raw);
    } catch {
      return new Response("missing", { status: 404 });
    }
  };
  return { fetchImpl, calls };
}

test("road data: a route gets the ways near it and the cameras on it", async () => {
  const out = await mkdtemp(path.join(tmpdir(), "rd-"));
  const fake = fakeOverpass();
  await buildRoadData({
    out,
    date: new Date("2027-07-01T03:00:00Z"),
    endpoints: ENDPOINTS,
    fetchImpl: fake.fetchImpl,
    cells: ["300_62", "300_63"],
    delayMs: 0,
    sleepImpl: noSleep,
  });
  const { fetchImpl } = await serve(out);
  const data = createRoadData({ base: "https://w/roaddata", fetchImpl });
  const route = [
    [24.9, 60.1],
    [24.95, 60.1],
    [25.0, 60.1],
  ];
  const r = await data.forRoute(route);
  assert.equal(r.ways.length, 1);
  assert.equal(r.cameras.length, 0); // the camera is 1 km north of the road
  const limits = matchSpeedLimits(route, buildCumulative(route), r.ways);
  assert.equal(limits[0][1], 80);
  // a route far from the road gets none of its ways
  const far = await data.forRoute([
    [24.9, 60.19],
    [25.0, 60.19],
  ]);
  assert.equal(far.ways.length, 0);
  // around a point
  const around = await data.waysAround(60.1, 24.93, 1500);
  assert.equal(around.length, 1);
  assert.equal((await data.waysAround(60.17, 24.93, 1500)).length, 0);
  const cams = await data.camerasAround(60.1, 24.91, 3000);
  assert.equal(cams.length, 1);
  assert.equal(cams[0].limit, 80);
});

test("road data: abroad, a stale manifest and a failed download all answer null", async () => {
  const out = await mkdtemp(path.join(tmpdir(), "rd-"));
  await buildRoadData({
    out,
    date: new Date("2027-07-01T03:00:00Z"),
    endpoints: ENDPOINTS,
    fetchImpl: fakeOverpass().fetchImpl,
    cells: ["300_62"],
    delayMs: 0,
    sleepImpl: noSleep,
  });
  const fresh = await serve(out);
  const data = createRoadData({
    base: "https://w/rd",
    fetchImpl: fresh.fetchImpl,
    now: () => Date.parse("2027-07-10T00:00:00Z"),
  });
  // Tallinn is not in a built cell
  assert.equal(await data.waysAround(59.44, 24.75, 1500), null);
  assert.ok(await data.waysAround(60.1, 24.93, 1500));
  // two months old: a missed build, do not trust it
  const stale = createRoadData({
    base: "https://w/rd",
    fetchImpl: fresh.fetchImpl,
    now: () => Date.parse("2027-09-15T00:00:00Z"),
  });
  assert.equal(
    await stale.forRoute([
      [24.9, 60.1],
      [24.95, 60.1],
    ]),
    null,
  );
  // a cell that cannot be downloaded
  const served = await serve(out);
  const broken = createRoadData({
    base: "https://w/rd",
    fetchImpl: async (url) =>
      String(url).includes("cells/")
        ? new Response("x", { status: 500 })
        : served.fetchImpl(url),
    now: () => Date.parse("2027-07-10T00:00:00Z"),
  });
  assert.equal(await broken.waysAround(60.1, 24.93, 1500), null);
  // no manifest at all (the Worker has no road data): asked again only after a while
  let t = 1000,
    asked = 0;
  const none = createRoadData({
    base: "https://w/rd",
    fetchImpl: async () => (asked++, new Response("no", { status: 404 })),
    now: () => t,
  });
  assert.equal(await none.waysAround(60.1, 24.93, 1500), null);
  assert.equal(await none.waysAround(60.1, 24.93, 1500), null);
  assert.equal(asked, 1);
  t += 6 * 60 * 1000;
  await none.waysAround(60.1, 24.93, 1500);
  assert.equal(asked, 2);
});

test("cellData skips ways without a limit and with fewer than two points", () => {
  const { ways } = cellData(
    {
      elements: [
        {
          type: "way",
          id: 1,
          tags: { highway: "x" },
          geometry: [
            { lat: 1, lon: 1 },
            { lat: 1, lon: 2 },
          ],
        },
        {
          type: "way",
          id: 2,
          tags: { maxspeed: "50" },
          geometry: [{ lat: 1, lon: 1 }],
        },
        {
          type: "way",
          id: 3,
          tags: { maxspeed: "50" },
          geometry: [
            { lat: 1, lon: 1 },
            { lat: 1, lon: 1.001 },
          ],
        },
      ],
    },
    { elements: [] },
    0,
  );
  assert.deepEqual(
    ways.map((w) => w.id),
    [3],
  );
});
