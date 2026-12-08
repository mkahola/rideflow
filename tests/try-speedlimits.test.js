import { test } from "node:test";
import assert from "node:assert/strict";
import {
  chainRoad,
  limitsGeoJSON,
  limitsHtml,
  summarizeLimits,
} from "../scripts/lib/speedlimit-report.mjs";
import { run } from "../scripts/try-speedlimits.mjs";

// A synthetic "ring road": two carriageways along lat 60.30 from lon 24.60 to
// 25.10, each in three pieces (like OSM), plus an unrelated road.
const LAT = 60.3;
const lons = [24.6, 24.7, 24.8, 24.9, 25.0, 25.1];
function carriageway(offsetLat, idBase, east = true) {
  const pieces = [];
  for (let p = 0; p < 3; p++) {
    const idx = [p * 2, p * 2 + 1, p * 2 + 2];
    const ordered = east ? idx : [...idx].reverse();
    pieces.push({
      type: "way",
      tags: { highway: "trunk", ref: "50" },
      nodes: ordered.map((i) => idBase + i),
      geometry: ordered.map((i) => ({ lat: LAT + offsetLat, lon: lons[i] })),
    });
  }
  return pieces;
}
const ways50 = [
  ...carriageway(0.0001, 1000),
  ...carriageway(-0.0001, 2000, false),
];
// the two carriageways meet at the ends (a node shared between them)
const link = (a, b) => ({
  type: "way",
  tags: { highway: "trunk", ref: "50" },
  nodes: [a, b],
  geometry: [
    { lat: LAT + 0.0001, lon: lons[a === 1000 ? 0 : 5] },
    { lat: LAT - 0.0001, lon: lons[a === 1000 ? 0 : 5] },
  ],
});

test("chainRoad: follows one carriageway from west to east", () => {
  const coords = chainRoad(ways50);
  assert.ok(coords.length >= 6, `points ${coords.length}`);
  assert.equal(coords[0][0], 24.6);
  assert.equal(coords.at(-1)[0], 25.1);
  for (let i = 1; i < coords.length; i++)
    assert.ok(coords[i][0] > coords[i - 1][0], "moves east");
});

test("chainRoad: gives up cleanly when the ways do not connect", () => {
  const apart = [ways50[0], { ...ways50[2], nodes: [9001, 9002, 9003] }];
  assert.deepEqual(chainRoad(apart.slice(0, 1)).length, 3);
  assert.deepEqual(chainRoad([]), []);
});

test("summarizeLimits: runs, coverage, gaps", () => {
  const s = summarizeLimits(
    [
      [0, 80],
      [10000, 0],
      [10500, 100],
      [30000, 80],
    ],
    40000,
  );
  assert.deepEqual(
    s.runs.map((r) => r.kmh),
    [80, 0, 100, 80],
  );
  assert.equal(s.changes, 3);
  assert.ok(Math.abs(s.coverage - 0.9875) < 1e-9);
  assert.equal(s.gaps.length, 1);
  assert.equal(s.perLimit[80], 20000);
  assert.deepEqual(summarizeLimits([], 1000).runs, [
    { from: 0, to: 1000, kmh: 0 },
  ]);
});

test("limitsGeoJSON / limitsHtml: one feature per run, colours, safe embedding", () => {
  const coords = [
    [24.6, 60.3],
    [24.7, 60.3],
    [24.8, 60.3],
  ];
  const gj = limitsGeoJSON(coords, [
    [0, 80],
    [5500, 100],
  ]);
  assert.equal(gj.features.length, 2);
  assert.deepEqual(
    gj.features.map((f) => f.properties.speedLimit),
    [80, 100],
  );
  const html = limitsHtml(gj, "<b>x</b>");
  assert.ok(html.includes("L.geoJSON"));
  assert.ok(
    !html.includes("<b>x</b>") && html.includes("&lt;b&gt;x&lt;/b&gt;"),
    "title is escaped",
  );
});

// ---- the whole script against a fake network -------------------------------
function fakeNetwork({ workerFails = false } = {}) {
  const calls = { overpass: 0, worker: 0 };
  // tagged roads: 80 west of lon 24.85, 100 between, 80 after 25.0
  const speedWays = [
    {
      s: "80",
      g: [
        [LAT + 0.0001, 24.55],
        [LAT + 0.0001, 24.85],
      ],
    },
    {
      s: "100",
      g: [
        [LAT + 0.0001, 24.85],
        [LAT + 0.0001, 25.0],
      ],
    },
    {
      s: "80",
      g: [
        [LAT + 0.0001, 25.0],
        [LAT + 0.0001, 25.15],
      ],
    },
    {
      s: "30",
      g: [
        [LAT + 0.01, 24.7],
        [LAT + 0.01, 24.8],
      ],
    }, // far away: ignored
  ];
  // speed cameras: two on the road (one tagged 100), one on the other
  // carriageway 44 m away, one far off
  const cameraNodes = [
    {
      type: "node",
      id: 11,
      lat: LAT + 0.0001,
      lon: 24.7,
      tags: { highway: "speed_camera" },
    },
    {
      type: "node",
      id: 12,
      lat: LAT + 0.00015,
      lon: 24.95,
      tags: { highway: "speed_camera", maxspeed: "100" },
    },
    {
      type: "node",
      id: 13,
      lat: LAT + 0.0005,
      lon: 24.8,
      tags: { highway: "speed_camera" },
    },
    {
      type: "node",
      id: 14,
      lat: LAT + 0.02,
      lon: 24.9,
      tags: { highway: "speed_camera" },
    },
  ];
  const fetch = async (url, init) => {
    url = String(url);
    if (url.includes("/cameras")) {
      calls.cameras = (calls.cameras ?? 0) + 1;
      return new Response(
        JSON.stringify({
          cameras: cameraNodes.map((n) => ({
            id: n.id,
            lat: n.lat,
            lon: n.lon,
            maxspeed: n.tags.maxspeed ?? "",
          })),
        }),
        { status: 200 },
      );
    }
    if (url.includes("/maxspeed")) {
      calls.worker++;
      if (workerFails)
        return new Response(
          JSON.stringify({ error: { message: "Overpass failed. test" } }),
          { status: 502 },
        );
      return new Response(JSON.stringify({ ways: speedWays }), { status: 200 });
    }
    calls.overpass++;
    const q = decodeURIComponent(String(init.body));
    if (q.includes("speed_camera"))
      return new Response(JSON.stringify({ elements: cameraNodes }), {
        status: 200,
      });
    if (q.includes('"ref"~'))
      return new Response(JSON.stringify({ elements: ways50 }), {
        status: 200,
      });
    return new Response(
      JSON.stringify({
        elements: speedWays.map((w) => ({
          type: "way",
          tags: { maxspeed: w.s },
          geometry: w.g.map(([lat, lon]) => ({ lat, lon })),
        })),
      }),
      { status: 200 },
    );
  };
  return { fetch, calls };
}

async function runScript(args, net) {
  const out = [],
    files = {};
  const result = await run(args, {
    fetch: net.fetch,
    log: (s) => out.push(s),
    writeFile: async (f, c) => (files[f] = c),
    mkdir: async () => {},
    pauseMs: 0,
    sleep: async () => {},
  });
  return { result, text: out.join("\n"), files };
}

test("script: Kehä III through the Worker, reports changes and coverage", async () => {
  const net = fakeNetwork();
  const { result, text, files } = await runScript(["--out", "o"], net);
  assert.equal(result.ok, true);
  assert.ok(
    result.summary.coverage > 0.95,
    `coverage ${result.summary.coverage}`,
  );
  assert.deepEqual(
    [
      ...new Set(result.summary.runs.filter((r) => r.kmh).map((r) => r.kmh)),
    ].sort(),
    [100, 80].sort(),
  );
  assert.match(text, /Kehä III \(Kt 50\): 2\d\.\d km/);
  assert.match(text, /80 km\/h/);
  assert.match(text, /100 km\/h/);
  assert.ok(
    files["o/limits.html"] &&
      JSON.parse(files["o/limits.geojson"]).features.length >= 3,
  );
  assert.ok(net.calls.worker > 0);
});

test("script: --reverse and --direct", async () => {
  const net = fakeNetwork();
  const { result } = await runScript(
    ["--reverse", "--direct", "--out", "o"],
    net,
  );
  assert.equal(net.calls.worker, 0, "no Worker calls with --direct");
  assert.ok(result.summary.coverage > 0.95);
  assert.equal(result.summary.runs[0].kmh, 80);
  assert.equal(result.summary.runs.at(-1).kmh, 80);
});

test("script: falls back to Overpass when the Worker fails, and says so", async () => {
  const net = fakeNetwork({ workerFails: true });
  const { result, text } = await runScript(["--out", "o"], net);
  assert.ok(result.summary.coverage > 0.95);
  assert.match(
    text,
    /Worker: Overpass failed\. test \(asking Overpass directly\)/,
  );
});

test("script: --min-coverage makes a poor result fail", async () => {
  const net = fakeNetwork();
  net.fetch = async (url, init) => {
    if (
      String(url).includes("/maxspeed") ||
      !decodeURIComponent(String(init.body)).includes('"ref"~')
    )
      return new Response(JSON.stringify({ ways: [], elements: [] }), {
        status: 200,
      });
    return new Response(JSON.stringify({ elements: ways50 }), { status: 200 });
  };
  const { result, text } = await runScript(["--min-coverage", "0.8"], net);
  assert.equal(result.ok, false);
  assert.match(text, /coverage: 0 %/);
  assert.match(text, /FAIL/);
});

test("script: unknown options are rejected", async () => {
  await assert.rejects(
    () => runScript(["--nope"], fakeNetwork()),
    /Unknown option/,
  );
});

test("script: identifies itself to Overpass (it answers 406 to Node's default client)", async () => {
  const net = fakeNetwork(),
    seen = [];
  const inner = net.fetch;
  net.fetch = async (url, init) => {
    if (!String(url).includes("/maxspeed")) seen.push(init.headers);
    return inner(url, init);
  };
  await runScript(["--direct", "--out", "o"], net);
  assert.ok(seen.length > 1);
  for (const h of seen) {
    assert.match(h["User-Agent"], /^rideflow-try-speedlimits\//);
    assert.equal(h.Accept, "application/json");
  }
});

test("script: waits and tries again when every Overpass server is busy (429)", async () => {
  const net = fakeNetwork(),
    inner = net.fetch;
  let busyAnswers = 0;
  net.fetch = async (url, init) => {
    if (!String(url).includes("/maxspeed") && busyAnswers < 5) {
      busyAnswers++;
      return new Response("busy", { status: 429 });
    }
    return inner(url, init);
  };
  const { result, text } = await runScript(["--out", "o"], net);
  assert.equal(busyAnswers, 5);
  assert.match(text, /Overpass is busy .* trying again in 5 s/);
  assert.ok(result.summary.coverage > 0.95);
});

test("script: a 406 or other client error is reported, not retried forever", async () => {
  const net = fakeNetwork();
  let calls = 0;
  net.fetch = async () => (calls++, new Response("no", { status: 406 }));
  await assert.rejects(
    () => runScript(["--out", "o"], net),
    /Overpass failed\. overpass-api\.de answered 406 \| overpass\.kumi\.systems answered 406/,
  );
  assert.equal(calls, 5, "one round only");
});

test("script: speed cameras on Kehä III, warnings at 200, 100, 50 and 0 m", async () => {
  const net = fakeNetwork();
  const { result, text, files } = await runScript(
    ["--out", "o", "--speed", "100"],
    net,
  );
  assert.ok(net.calls.cameras > 0, "asked the Worker for cameras");
  // two cameras on the road; the other carriageway's and the far one are left out
  assert.deepEqual(
    result.cameras.map((c) => c.id),
    [11, 12],
  );
  assert.match(text, /Speed cameras on the route: 2 \(4 found near it\)/);
  assert.equal(result.warnings.length, 8);
  assert.deepEqual(
    result.warnings.map((w) => w.step),
    [200, 100, 50, 0, 200, 100, 50, 0],
  );
  // each warning comes at the right distance before its camera
  for (const w of result.warnings) {
    const before = w.cameraAlong - w.along;
    const want = w.step === 0 ? 15 : w.step;
    assert.ok(before <= want && before > want - 3, `${w.step}: ${before} m`);
  }
  assert.match(text, /"Speed camera in 200 meters"/);
  assert.match(text, /"Speed camera now, limit 100"/);
  assert.match(text, /camera limit 100  road limit 100/);
  assert.match(files["o/limits.html"], /Speed camera km/);
  assert.match(files["o/limits.html"], /"limit":100/);
});

test("script: --no-cameras skips them; a failing camera lookup does not fail the run", async () => {
  const net = fakeNetwork();
  const { result } = await runScript(["--out", "o", "--no-cameras"], net);
  assert.equal(net.calls.cameras, undefined);
  assert.deepEqual(result.cameras, []);
  const bad = fakeNetwork(),
    inner = bad.fetch;
  bad.fetch = async (url, init) =>
    String(url).includes("/cameras") ||
    decodeURIComponent(String(init?.body)).includes("speed_camera")
      ? new Response("busy", { status: 503 })
      : inner(url, init);
  const r2 = await runScript(["--out", "o"], bad);
  assert.equal(r2.result.ok, true);
  assert.ok(r2.result.cameraFailures > 0);
});
