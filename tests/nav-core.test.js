import { test } from "node:test";
import assert from "node:assert/strict";
import {
  TURN_TYPES,
  annotateStepEnds,
  avoidFeatures,
  bandPhrase,
  bearingDegrees,
  buildCumulative,
  distanceBand,
  formatTime,
  getTurnArrow,
  inFinland,
  limitNearPoint,
  overpassCameraQuery,
  camerasFromOverpass,
  cameraApplies,
  idleCameraAlerts,
  parseCameraDirection,
  placeCamerasOnRoute,
  cameraAlerts,
  haversine,
  navPrompt,
  normalizePromptLang,
  offsetCoordinate,
  routeStopsForReroute,
  sampleGpxPoints,
  tidyGpxSteps,
  snapToRoute,
  speechLocale,
  stepIcon,
  turnInstruction,
  overpassFuelQuery,
  fuelBrand,
  fuelFromOverpass,
  paceNotes,
  paceNoteText,
  paceAlert,
  paceGrade,
  mergeTurnPaceNotes,
  streetViewUrl,
} from "../js/nav-core.js";

const near = (a, b, tol) =>
  assert.ok(Math.abs(a - b) <= tol, `${a} not within ${tol} of ${b}`);

// A straight 3 km east-west road at 60°N, roughly 1 km per 0.018° of longitude.
const road = [
  [24.0, 60.0],
  [24.018, 60.0],
  [24.036, 60.0],
  [24.054, 60.0],
];

test("haversine: one degree of latitude is about 111.2 km", () => {
  near(haversine([0, 0], [0, 1]), 111195, 50);
  assert.equal(haversine([24, 60], [24, 60]), 0);
});

test("bearingDegrees: cardinal directions", () => {
  near(bearingDegrees([0, 0], [0, 1]), 0, 0.01);
  near(bearingDegrees([0, 0], [1, 0]), 90, 0.01);
  near(bearingDegrees([0, 0], [0, -1]), 180, 0.01);
  near(bearingDegrees([0, 0], [-1, 0]), 270, 0.01);
});

test("offsetCoordinate: moving 1 km north then measuring back", () => {
  const [lat, lon] = offsetCoordinate(60, 24, 0, 1000);
  near(haversine([24, 60], [lon, lat]), 1000, 0.5);
  near(bearingDegrees([24, 60], [lon, lat]), 0, 0.01);
});

test("formatTime", () => {
  assert.equal(formatTime(0), "0m");
  assert.equal(formatTime(59 * 60), "59m");
  assert.equal(formatTime(3600), "1h 0m");
  assert.equal(formatTime(5400), "1h 30m");
});

test("turn icons: banner and step list agree, goal is 10 not 0", () => {
  assert.equal(getTurnArrow(0), "↰"); // left
  assert.equal(stepIcon(0), "↰"); // was 🏁 before the fix
  assert.equal(getTurnArrow(1), "↱");
  assert.equal(stepIcon(5), "↱");
  assert.equal(stepIcon(10), "🏁");
  assert.equal(getTurnArrow(10), "🏁");
  assert.equal(getTurnArrow(6), "↑");
  assert.equal(stepIcon(11), "➤");
  assert.equal(getTurnArrow(99), "↑");
  assert.equal(stepIcon(99), "·");
  for (const t of [0, 1, 2, 3, 4, 5, 12, 13])
    assert.equal(getTurnArrow(t), stepIcon(t));
});

test("turnInstruction adds the road name only when it helps", () => {
  assert.equal(turnInstruction({ instruction: "Turn left." }), "Turn left");
  assert.equal(
    turnInstruction({ instruction: "Turn left", name: "Main St" }),
    "Turn left onto Main St",
  );
  assert.equal(
    turnInstruction({ instruction: "Turn left onto Main St", name: "Main St" }),
    "Turn left onto Main St",
  );
  assert.equal(
    turnInstruction({ instruction: "Turn left onto", name: "Main St" }),
    "Turn left onto Main St",
  );
  assert.equal(
    turnInstruction({ instruction: "Head north on Elm", name: "Oak" }),
    "Head north on Elm",
  );
  assert.equal(turnInstruction({ instruction: "Arrive", name: "-" }), "Arrive");
  assert.equal(turnInstruction({}), "Continue");
});

test("buildCumulative is monotonic and starts at zero", () => {
  const c = buildCumulative(road);
  assert.equal(c.length, road.length);
  assert.equal(c[0], 0);
  for (let i = 1; i < c.length; i++) assert.ok(c[i] > c[i - 1]);
  near(c[3], haversine(road[0], road[3]), 1);
});

test("annotateStepEnds prefers way_points, falls back to summed distance", () => {
  const c = buildCumulative(road);
  const withWp = annotateStepEnds(
    [
      { distance: 99, way_points: [0, 1] },
      { distance: 99, way_points: [1, 3] },
    ],
    c,
  );
  assert.equal(withWp[0]._endMeters, c[1]);
  assert.equal(withWp[1]._endMeters, c[3]);
  // The maneuver of step 1 happens where step 1 starts (= where step 0 ends).
  assert.equal(withWp[0]._startMeters, 0);
  assert.equal(withWp[1]._startMeters, c[1]);

  const without = annotateStepEnds([{ distance: 1.5 }, { distance: 0.5 }], c);
  assert.equal(without[0]._endMeters, 1500);
  assert.equal(without[1]._endMeters, 2000);
  assert.equal(without[0]._startMeters, 0);
  assert.equal(without[1]._startMeters, 1500);
});

test("snapToRoute: point beside the road snaps onto it", () => {
  const c = buildCumulative(road);
  // ~11 m north of the road, above the first vertex of segment 1.
  const snap = snapToRoute(road, c, 60.0001, 24.018);
  assert.equal(snap.index === 0 || snap.index === 1, true);
  near(snap.distance, 11.1, 0.5);
  near(snap.along, c[1], 1);
  near(snap.coordinate[1], 60.0, 1e-6);
});

test("snapToRoute: end of the road clamps to the last vertex", () => {
  const c = buildCumulative(road);
  const snap = snapToRoute(road, c, 60.0, 24.1);
  near(snap.along, c[3], 0.5);
});

test("snapToRoute: expectedAlong resolves a road that doubles back", () => {
  // Out and back along the same line: the position is ambiguous by distance.
  const out = [
    [24.0, 60.0],
    [24.02, 60.0],
    [24.0, 60.0],
  ];
  const c = buildCumulative(out);
  const there = snapToRoute(out, c, 60.0, 24.01, c[2] * 0.9);
  assert.equal(there.index, 1); // on the way back
  const early = snapToRoute(out, c, 60.0, 24.01, c[2] * 0.1);
  assert.equal(early.index, 0); // on the way out
});

test("distanceBand and bandPhrase produce sane speech", () => {
  assert.equal(distanceBand(500), "far");
  assert.equal(distanceBand(150), "200m");
  assert.equal(distanceBand(80), "100m");
  assert.equal(distanceBand(60), "100m");
  assert.equal(distanceBand(20), "now", "no separate 50 m prompt any more");
  assert.equal(distanceBand(0), "now");
  // Regression: used to say "In 200m meters".
  assert.equal(bandPhrase("200m"), "In 200 meters");
  assert.equal(bandPhrase("now"), "Now");
});

test("TURN_TYPES excludes straight, depart and goal", () => {
  for (const t of [6, 10, 11]) assert.ok(!TURN_TYPES.includes(t));
  for (const t of [0, 1, 9, 12, 13]) assert.ok(TURN_TYPES.includes(t));
});

test("sampleGpxPoints keeps both ends and respects the cap", () => {
  const pts = Array.from({ length: 5000 }, (_, i) => ({ lat: i, lon: i }));
  const s = sampleGpxPoints(pts, 48);
  assert.ok(s.length <= 48);
  assert.equal(s[0], pts[0]);
  assert.equal(s[s.length - 1], pts[pts.length - 1]); // old code could drop this
  const few = Array.from({ length: 5 }, (_, i) => ({ lat: i, lon: i }));
  assert.deepEqual(sampleGpxPoints(few), few);
});

test("routeStopsForReroute drops passed waypoints, keeps the destination", () => {
  const c = buildCumulative(road);
  const mk = (lon) => ({ name: String(lon), lat: 60.0, lon });
  const stops = [mk(24.0), mk(24.018), mk(24.036), mk(24.054)];
  // Rider is 2 km along (past the first waypoint, before the second).
  const kept = routeStopsForReroute(stops, road, c, 1500);
  assert.deepEqual(
    kept.map((s) => s.lon),
    [24.036, 24.054],
  );
  // Rider is past everything but the destination is still kept.
  const late = routeStopsForReroute(stops, road, c, c[3]);
  assert.deepEqual(
    late.map((s) => s.lon),
    [24.054],
  );
});

test("avoidFeatures maps toggles to ORS names", () => {
  assert.deepEqual(avoidFeatures({}), []);
  assert.deepEqual(
    avoidFeatures({ highways: true, tollways: true, ferries: true }),
    ["highways", "tollways", "ferries"],
  );
  assert.deepEqual(avoidFeatures({ ferries: true }), ["ferries"]);
});

test("Finnish localization: turnInstruction, bandPhrase, speechLocale, and prompts", () => {
  assert.equal(normalizePromptLang("fi"), "fi");
  assert.equal(normalizePromptLang("other"), "en");
  assert.equal(speechLocale("fi"), "fi-FI");
  assert.equal(speechLocale("en"), "en-US");

  assert.equal(bandPhrase("200m", "fi"), "200 metrin päässä");
  assert.equal(bandPhrase("50m", "fi"), "50 metrin päässä");
  assert.equal(bandPhrase("now", "fi"), "Nyt");

  assert.equal(
    turnInstruction(
      { instruction: "Suuntaa pohjoiseen", name: "Mannerheimintie" },
      "fi",
    ),
    "Suuntaa pohjoiseen tielle Mannerheimintie",
  );
  assert.equal(
    turnInstruction(
      { instruction: "Käänny jyrkästi vasemalle tielle", name: "Kehä I" },
      "fi",
    ),
    "Käänny jyrkästi vasemmalle tielle Kehä I",
  );
  assert.equal(
    turnInstruction(
      { instruction: "Käänny oikealle tielle Turuntie", name: "Turuntie" },
      "fi",
    ),
    "Käänny oikealle tielle Turuntie",
  );
  assert.equal(
    turnInstruction(
      {
        instruction: "Aja liikenneympyrään ja poistu liittymästä 2 tielle",
        name: "Kauklahdenväylä",
      },
      "fi",
    ),
    "Aja liikenneympyrään ja poistu liittymästä 2 tielle Kauklahdenväylä",
  );
  assert.equal(turnInstruction({}, "fi"), "Jatka");
  assert.equal(
    navPrompt("arrivedSpeech", "fi"),
    "Olet saapunut määränpäähäsi.",
  );
  assert.equal(
    navPrompt("distanceToTurn", "fi", 150),
    "150 m seuraavaan käännökseen",
  );
  assert.equal(
    navPrompt("distanceToTurn", "fi", 1500),
    "1.5 km seuraavaan käännökseen",
  );
});

import {
  estimateTileBytes,
  lonLatToTile,
  tileSizeMeters,
  tilesForCorridor,
} from "../js/nav-core.js";

test("lonLatToTile: known tiles", () => {
  // Zoom 0 is a single tile; Helsinki at z10 is a well-known tile.
  assert.deepEqual(lonLatToTile(24.94, 60.17, 0), [0, 0]);
  assert.deepEqual(lonLatToTile(24.94, 60.17, 10), [582, 296]);
  assert.deepEqual(lonLatToTile(-180, 85, 3), [0, 0]);
  assert.deepEqual(lonLatToTile(179.9, -84, 3), [7, 7]);
});

test("tileSizeMeters shrinks with latitude and zoom", () => {
  near(tileSizeMeters(0, 0), 40075017, 100);
  near(tileSizeMeters(16, 0), 611.5, 1);
  near(tileSizeMeters(16, 60), 305.7, 1);
});

test("tilesForCorridor: covers every point of the route within the buffer", () => {
  const route = [
    [24.0, 60.0],
    [24.2, 60.0],
    [24.2, 60.1],
  ];
  const { tiles, tooMany } = tilesForCorridor(route, {
    zooms: [12, 14],
    bufferM: 1000,
  });
  assert.equal(tooMany, false);
  const set = new Set(tiles.map(([z, x, y]) => `${z}/${x}/${y}`));
  // Dense check along the line, including points 900 m to either side.
  for (const z of [12, 14]) {
    for (let f = 0; f <= 1; f += 0.01) {
      const lon = 24.0 + 0.2 * f;
      for (const dLat of [-0.008, 0, 0.008]) {
        const [x, y] = lonLatToTile(lon, 60.0 + dLat, z);
        assert.ok(set.has(`${z}/${x}/${y}`), `missing ${z}/${x}/${y}`);
      }
    }
  }
  assert.ok(!set.has("14/0/0"), "no far-away tiles");
});

test("tilesForCorridor: lowest zoom first, no duplicates, wider buffer needs more tiles", () => {
  const route = [
    [24.0, 60.0],
    [24.1, 60.05],
  ];
  const narrow = tilesForCorridor(route, { zooms: [16, 12, 14], bufferM: 500 });
  const wide = tilesForCorridor(route, { zooms: [16, 12, 14], bufferM: 3000 });
  assert.deepEqual(
    narrow.tiles
      .map((t) => t[0])
      .filter((z, i, a) => i === 0 || z !== a[i - 1]),
    [12, 14, 16],
  );
  assert.equal(
    new Set(narrow.tiles.map((t) => t.join("/"))).size,
    narrow.count,
  );
  assert.ok(wide.count > narrow.count * 2);
});

test("tilesForCorridor: a single point and a cap", () => {
  const one = tilesForCorridor([[24.0, 60.0]], { zooms: [10], bufferM: 10 });
  assert.equal(one.count >= 1 && one.count <= 4, true);
  const capped = tilesForCorridor(
    [
      [24.0, 60.0],
      [26.0, 61.0],
    ],
    { zooms: [16], bufferM: 2000, maxTiles: 500 },
  );
  assert.equal(capped.tooMany, true);
  assert.ok(capped.count <= 500 + 400, "stops soon after the cap");
});

test("tilesForCorridor: realistic 100 km route stays a sensible size", () => {
  const route = [
    [24.0, 60.0],
    [24.0, 60.9],
  ]; // ~100 km north-south
  const { count, tooMany } = tilesForCorridor(route, {
    zooms: [10, 11, 12, 13, 14, 15, 16],
    bufferM: 2000,
  });
  assert.equal(tooMany, false);
  assert.ok(count > 2000 && count < 12000, `count ${count}`);
  assert.ok(estimateTileBytes(count) < 400e6);
});

// ---- speed limits ----
import {
  matchSpeedLimits,
  parseMaxspeed,
  speedLimitAt,
  speedQueryChunks,
} from "../js/nav-core.js";

test("parseMaxspeed: numbers and Finnish defaults, nothing else", () => {
  assert.equal(parseMaxspeed("50"), 50);
  assert.equal(parseMaxspeed(" 80 "), 80);
  assert.equal(parseMaxspeed("100 km/h"), 100);
  assert.equal(parseMaxspeed("FI:urban"), 50);
  assert.equal(parseMaxspeed("FI:rural"), 80);
  assert.equal(parseMaxspeed("FI:30"), 30, "zone:maxspeed style");
  for (const bad of [
    "none",
    "signals",
    "30 mph",
    "walk",
    "",
    null,
    undefined,
    "7",
    "999",
  ])
    assert.equal(parseMaxspeed(bad), null, String(bad));
});

// A straight 3 km route going north from (24.9, 60.20).
const routeN = Array.from({ length: 31 }, (_, i) => [24.9, 60.2 + i * 0.0009]);
const cumN = buildCumulative(routeN);
const wayN = (s, from, to, lon = 24.9) => ({
  s,
  g: [
    [60.2 + from, lon],
    [60.2 + to, lon],
  ],
});

test("matchSpeedLimits: follows the limit along the route", () => {
  const ways = [wayN("50", -0.001, 0.012), wayN("80", 0.012, 0.03)];
  const limits = matchSpeedLimits(routeN, cumN, ways);
  assert.equal(speedLimitAt(limits, 100), 50);
  assert.equal(speedLimitAt(limits, 2500), 80);
  // switch happens near 0.012 deg = 1334 m
  assert.equal(speedLimitAt(limits, 1200), 50);
  assert.equal(speedLimitAt(limits, 1500), 80);
});

test("matchSpeedLimits: ignores parallel roads far away and crossing roads", () => {
  const ways = [
    wayN("50", -0.001, 0.03),
    wayN("30", -0.001, 0.03, 24.9007), // ~38 m east, parallel
    {
      s: "120",
      g: [
        [60.21, 24.89],
        [60.21, 24.91],
      ],
    }, // crossing east-west
  ];
  const limits = matchSpeedLimits(routeN, cumN, ways);
  for (const m of [50, 800, 1112, 1500, 2900])
    assert.equal(speedLimitAt(limits, m), 50, `at ${m}`);
});

test("matchSpeedLimits: picks the closer of two overlapping roads", () => {
  const ways = [
    wayN("80", -0.001, 0.03, 24.9001),
    wayN("50", -0.001, 0.03, 24.90005),
  ];
  assert.equal(speedLimitAt(matchSpeedLimits(routeN, cumN, ways), 500), 50);
});

test("speedLimitAt: unknown stretches keep the old limit briefly, then give up", () => {
  const limits = [
    [0, 50],
    [1000, 0],
    [2000, 80],
  ];
  assert.equal(speedLimitAt(limits, 1100), 50, "short gap holds");
  assert.equal(speedLimitAt(limits, 1600), null, "long gap shows nothing");
  assert.equal(speedLimitAt(limits, 2100), 80);
  assert.equal(speedLimitAt([], 5), null);
  assert.equal(speedLimitAt(null, 5), null);
  assert.equal(speedLimitAt([[500, 50]], 100), null, "before the first entry");
});

test("speedQueryChunks: covers the route in overlapping chunks", () => {
  const long = Array.from({ length: 201 }, (_, i) => [24.9, 60.0 + i * 0.001]);
  const chunks = speedQueryChunks(long, buildCumulative(long), {
    chunkM: 5000,
    stepM: 250,
  });
  assert.ok(
    chunks.length >= 4 && chunks.length <= 6,
    `chunks ${chunks.length}`,
  );
  assert.deepEqual(chunks[0].at(-1), chunks[1][0], "chunks share an end point");
  assert.ok(chunks.every((c) => c.length >= 2 && c.length <= 40));
  assert.deepEqual(chunks.at(-1).at(-1), [60.2, 24.9]);
  assert.deepEqual(speedQueryChunks([[24, 60]], [0]), []);
});

import { overpassSpeedQuery, waysFromOverpass } from "../js/nav-core.js";
test("overpassSpeedQuery / waysFromOverpass", () => {
  const q = overpassSpeedQuery([
    [60.2, 24.9],
    [60.21, 24.9],
  ]);
  assert.ok(q.includes("way(around:25,60.20000,24.90000,60.21000,24.90000)"));
  assert.ok(q.includes('["highway"][~"^(zone:)?maxspeed$"~"."]'));
  const ways = waysFromOverpass({
    elements: [
      {
        type: "way",
        tags: { maxspeed: "50" },
        geometry: [
          { lat: 60.2000001, lon: 24.9 },
          { lat: 60.201, lon: 24.9 },
        ],
      },
      {
        type: "way",
        tags: { "zone:maxspeed": "FI:30" },
        geometry: [{ lat: 60.2, lon: 24.9 }],
      },
      { type: "way", tags: { highway: "x" }, geometry: [] },
      { type: "node", tags: { maxspeed: "50" } },
    ],
  });
  assert.deepEqual(
    ways.map((w) => w.s),
    ["50", "FI:30"],
  );
  assert.deepEqual(ways[0].g[0], [60.2, 24.9]);
  assert.deepEqual(waysFromOverpass(null), []);
});

test("inFinland: Finnish places yes, neighbouring countries no", () => {
  for (const [name, lat, lon] of [
    ["Helsinki", 60.17, 24.94],
    ["Kehä III Espoo", 60.2, 24.7],
    ["Tampere", 61.5, 23.76],
    ["Oulu", 65.01, 25.47],
    ["Rovaniemi", 66.5, 25.72],
    ["Utsjoki", 69.9, 27.0],
    ["Mariehamn", 60.1, 19.94],
    ["Joensuu", 62.6, 29.76],
  ])
    assert.equal(inFinland(lat, lon), true, name);
  for (const [name, lat, lon] of [
    ["Stockholm", 59.33, 18.07],
    ["Haparanda-Luleå", 65.58, 22.15],
    ["Tallinn", 59.44, 24.75],
    ["Narva", 59.38, 28.2],
    ["Vyborg", 60.71, 28.75],
    ["St Petersburg", 59.93, 30.33],
    ["Tromsø", 69.65, 18.96],
    ["Murmansk", 68.97, 33.07],
  ])
    assert.equal(inFinland(lat, lon), false, name);
});

test("all three maps stay in daylight colours in night mode", async () => {
  const { readFileSync } = await import("node:fs");
  const css = readFileSync(new URL("../css/app.css", import.meta.url), "utf8");
  const app = readFileSync(new URL("../js/app.js", import.meta.url), "utf8");
  assert.doesNotMatch(css, /\.dark[^{]*\.leaflet-tile/, "no night filter");
  assert.doesNotMatch(css, /\.dark #map3d/);
  assert.match(app, /view3d\.setNight\(false\)/);
  assert.doesNotMatch(app, /view3d\.setNight\(on\)/);
});

test("limitNearPoint: limit of the road under the rider, heading separates crossing roads", () => {
  const ways = [
    {
      s: "80",
      g: [
        [60.0, 24.0],
        [60.0, 24.01],
      ],
    }, // runs east-west
    {
      s: "40",
      g: [
        [59.9995, 24.005],
        [60.0005, 24.005],
      ],
    }, // crosses it, north-south
  ];
  // 10 m south of the 80 road, nowhere near the crossing road
  assert.equal(limitNearPoint(ways, 59.99991, 24.002), 80);
  // at the crossing without a heading the nearer road wins
  assert.ok([40, 80].includes(limitNearPoint(ways, 60.00001, 24.005)));
  // at the crossing, heading east: the 80 road; heading north: the 40 road
  assert.equal(limitNearPoint(ways, 60.00001, 24.00501, 90), 80);
  assert.equal(limitNearPoint(ways, 60.00001, 24.00501, 0), 40);
  // too far from any road, or nothing known
  assert.equal(limitNearPoint(ways, 60.002, 24.002), 0);
  assert.equal(limitNearPoint([], 60, 24), 0);
  assert.equal(
    limitNearPoint(
      [
        {
          s: "walk",
          g: [
            [60, 24],
            [60, 24.01],
          ],
        },
      ],
      60,
      24.001,
    ),
    0,
  );
});

// ---- speed cameras ----
const camRoute = () => {
  // 3 km straight east along 60.2 N
  const coords = Array.from({ length: 31 }, (_, i) => [
    24.9 + i * 0.0054,
    60.2,
  ]);
  return { coords, cumulative: buildCumulative(coords) };
};

test("camerasFromOverpass: nodes with position and optional limit, no duplicates", () => {
  const out = camerasFromOverpass({
    elements: [
      {
        type: "node",
        id: 1,
        lat: 60.2,
        lon: 24.95,
        tags: { highway: "speed_camera", maxspeed: "80" },
      },
      { type: "node", id: 1, lat: 60.2, lon: 24.95, tags: {} },
      {
        type: "node",
        id: 2,
        lat: 60.2,
        lon: 25.0,
        tags: { highway: "speed_camera" },
      },
      { type: "way", id: 3, tags: {} },
    ],
  });
  assert.deepEqual(out, [
    { id: 1, lat: 60.2, lon: 24.95, limit: 80, direction: null },
    { id: 2, lat: 60.2, lon: 25, limit: 0, direction: null },
  ]);
  assert.match(
    overpassCameraQuery([
      [60.2, 24.9],
      [60.2, 25],
    ]),
    /speed_camera.*enforcement/,
  );
});

test("placeCamerasOnRoute: along the route, other carriageway and far ones left out", () => {
  const { coords, cumulative } = camRoute();
  const placed = placeCamerasOnRoute(coords, cumulative, [
    { id: 1, lat: 60.20005, lon: 24.95, limit: 80 }, // ~5 m off the road
    { id: 2, lat: 60.2002, lon: 24.9, limit: 0 }, // 22 m: still ours
    { id: 3, lat: 60.2004, lon: 24.97, limit: 0 }, // 44 m: other carriageway
    { id: 4, lat: 60.2, lon: 24.95002, limit: 80 }, // same spot as 1
  ]);
  assert.deepEqual(
    placed.map((c) => c.id),
    [2, 1],
  );
  assert.ok(
    Math.abs(placed[1].along - cumulative.at(-1) * ((24.95 - 24.9) / 0.162)) <
      5,
  );
});

test("cameraAlerts: 200 m and now, once each, box until passed", () => {
  const cams = [{ id: 7, along: 1000, limit: 80 }];
  const fired = new Map(),
    log = [];
  let boxAt = [];
  for (let along = 700; along <= 1100; along += 5) {
    const { events, active } = cameraAlerts(cams, along, fired);
    for (const e of events) log.push([e.step, Math.round(e.remaining)]);
    if (active) boxAt.push(along);
  }
  assert.deepEqual(
    log.map((l) => l[0]),
    [200, 0],
  );
  assert.deepEqual(
    log.map((l) => l[1]),
    [200, 15],
  );
  assert.equal(boxAt[0], 800, "box appears 200 m before");
  assert.equal(boxAt.at(-1), 1020, "box stays until 20 m after");
});

test("cameraAlerts: a jump over steps announces only the smallest passed one", () => {
  const cams = [{ id: 1, along: 1000 }];
  const fired = new Map();
  assert.equal(cameraAlerts(cams, 600, fired).events.length, 0);
  const r = cameraAlerts(cams, 920, fired); // 80 m ahead: the 200 m step passed
  assert.deepEqual(
    r.events.map((e) => e.step),
    [200],
  );
  assert.equal(cameraAlerts(cams, 930, fired).events.length, 0, "no repeat");
  assert.deepEqual(
    cameraAlerts(cams, 990, fired).events.map((e) => e.step),
    [0],
  );
});

test("cameraAlerts: two cameras after each other, passed ones are quiet", () => {
  const cams = [
    { id: 1, along: 500 },
    { id: 2, along: 900 },
  ];
  const fired = new Map(),
    steps = [];
  for (let a = 0; a <= 1000; a += 10)
    for (const e of cameraAlerts(cams, a, fired).events)
      steps.push(`${e.camera.id}:${e.step}`);
  assert.deepEqual(steps, ["1:200", "1:0", "2:200", "2:0"]);
  assert.equal(cameraAlerts(cams, 1000, fired).active, null);
});

test("camera prompts in English and Finnish", async () => {
  const { navPrompt } = await import("../js/nav-core.js");
  assert.equal(
    navPrompt("cameraSpeech", "en", 200, 80),
    "Speed camera in 200 meters, limit 80",
  );
  assert.equal(navPrompt("cameraSpeech", "en", 0, 0), "Speed camera now");
  assert.equal(
    navPrompt("cameraSpeech", "fi", 100, 0),
    "Nopeusvalvontakamera 100 metrin päässä",
  );
  assert.equal(
    navPrompt("cameraBox", "en", 143, 80),
    "Speed camera · 140 m · limit 80",
  );
});

test("gpxFileName: always ends in .gpx, strips unsafe characters", async () => {
  const { gpxFileName } = await import("../js/nav-core.js");
  assert.equal(gpxFileName("Sunday ride"), "Sunday ride.gpx");
  assert.equal(gpxFileName("trip.GPX"), "trip.gpx");
  assert.equal(gpxFileName("a/b:c*?.gpx"), "abc.gpx");
  assert.equal(gpxFileName("   "), "kafferacer-route.gpx");
  assert.equal(
    gpxFileName("x.gpx.gpx"),
    "x.gpx.gpx".replace(/\.gpx\.gpx$/, ".gpx.gpx"),
  );
});

test("buildGPX: waypoints as route, road geometry as track, escaped names", async () => {
  const { buildGPX } = await import("../js/nav-core.js");
  const gpx = buildGPX({
    name: "A & B",
    stops: [
      { lat: 60.1, lon: 24.9, name: "Start <here>" },
      { lat: NaN, lon: 24.9, name: "skipped" },
      { lat: 60.2, lon: 25, name: "End" },
    ],
    coords: [
      [24.9, 60.1],
      [25, 60.2],
    ],
    time: new Date("2026-12-09T12:00:00Z"),
  });
  assert.match(gpx, /^<\?xml version="1.0" encoding="UTF-8"\?>/);
  assert.match(gpx, /<name>A &amp; B<\/name>/);
  assert.match(
    gpx,
    /<rtept lat="60.100000" lon="24.900000"><name>Start &lt;here&gt;<\/name>/,
  );
  assert.equal((gpx.match(/<rtept /g) || []).length, 2);
  assert.equal((gpx.match(/<trkpt /g) || []).length, 2);
  assert.match(gpx, /<trkpt lat="60.200000" lon="25.000000"><\/trkpt>/);
  assert.match(gpx, /2026-12-09T12:00:00.000Z/);
});

test("parseCameraDirection: degrees and compass letters, nothing else", () => {
  assert.equal(parseCameraDirection("90"), 90);
  assert.equal(parseCameraDirection("360"), 0);
  assert.equal(parseCameraDirection("ne"), 45);
  assert.equal(parseCameraDirection("SSW"), 202.5);
  assert.equal(parseCameraDirection("forward"), null);
  assert.equal(parseCameraDirection(undefined), null);
  assert.equal(parseCameraDirection("400"), null);
});

test("cameraApplies: only cameras the rider drives towards, on the right lane", () => {
  // a camera facing south (180) watches traffic heading north (0)
  assert.equal(cameraApplies({ direction: 180 }, 0), true);
  assert.equal(cameraApplies({ direction: 180 }, 40), true);
  assert.equal(cameraApplies({ direction: 180 }, 180), false, "driving away");
  assert.equal(cameraApplies({ direction: 180 }, 100), false);
  assert.equal(cameraApplies({ direction: 180 }, 60), false, "at an angle");
  assert.equal(cameraApplies({ direction: 180 }, 340), true, "20 degrees off");
  assert.equal(cameraApplies({ direction: 180 }, 90), false, "a crossing road");
  assert.equal(
    cameraApplies({ right: 30 }, 0),
    false,
    "another road to the right",
  );
  // no direction tag: it must not be on the other (left) side of the road
  assert.equal(cameraApplies({ right: 4 }, 0), true, "right lane");
  assert.equal(cameraApplies({ right: -1.5 }, 0), true, "within the slack");
  assert.equal(cameraApplies({ right: -9 }, 0), false, "other carriageway");
  assert.equal(cameraApplies({}, 0), true, "nothing known: warn");
});

test("placeCamerasOnRoute: which side of the route a camera is and whether to warn", () => {
  // route runs north along lon 24.9
  const coords = [
    [24.9, 60.2],
    [24.9, 60.21],
  ];
  const cum = buildCumulative(coords);
  const dLon = (m) => m / (111320 * Math.cos((60.205 * Math.PI) / 180));
  const placed = placeCamerasOnRoute(coords, cum, [
    { id: 1, lat: 60.205, lon: 24.9 + dLon(6), limit: 0, direction: null }, // east = right
    { id: 2, lat: 60.206, lon: 24.9 - dLon(6), limit: 0, direction: null }, // west = left
    { id: 3, lat: 60.207, lon: 24.9 + dLon(2), limit: 0, direction: 180 }, // faces the rider
    { id: 4, lat: 60.208, lon: 24.9 + dLon(2), limit: 0, direction: 0 }, // faces away
  ]);
  const by = Object.fromEntries(placed.map((c) => [c.id, c]));
  assert.ok(by[1].right > 5 && by[1].right < 7);
  assert.ok(by[2].right < -5 && by[2].right > -7);
  assert.equal(by[1].warn, true);
  assert.equal(by[2].warn, false);
  assert.equal(by[3].warn, true);
  assert.equal(by[4].warn, false);
});

test("idleCameraAlerts: warns for cameras ahead that face the rider, in steps", () => {
  const here = [24.9, 60.2];
  const north = (m) => 60.2 + m / 111320;
  const cams = [
    { id: 1, lat: north(150), lon: 24.9, direction: 180 },
    { id: 2, lat: north(150), lon: 24.9, direction: 0 }, // faces away
    { id: 3, lat: 60.2 - 100 / 111320, lon: 24.9, direction: 0 }, // behind
  ];
  const fired = new Map();
  let r = idleCameraAlerts(cams.slice(0, 1), here, 0, fired);
  assert.equal(r.events[0].step, 200);
  assert.equal(r.active.camera.id, 1);
  r = idleCameraAlerts(cams, here, 0, fired);
  assert.equal(r.events.length, 0, "already announced; others do not apply");
  r = idleCameraAlerts(cams, [24.9, north(60)], 0, fired);
  assert.equal(r.events.length, 0, "no step between 200 m and now");
  r = idleCameraAlerts(cams, [24.9, north(140)], 0, fired);
  assert.equal(r.events[0].step, 0);
  assert.deepEqual(idleCameraAlerts(cams, here, null, new Map()), {
    events: [],
    active: null,
  });
});

test("etaDate / formatClock: travel time scaled by the distance still to go", async () => {
  const { etaDate, formatClock } = await import("../js/nav-core.js");
  const now = new Date(2026, 11, 10, 9, 30, 0);
  // 100 km route that takes 2 h: 25 km left is 30 min
  assert.equal(formatClock(etaDate(now, 25000, 100000, 7200)), "10:00");
  assert.equal(formatClock(etaDate(now, 100000, 100000, 7200)), "11:30");
  assert.equal(formatClock(etaDate(now, 0, 100000, 7200)), "09:30", "arrived");
  assert.equal(etaDate(now, 5000, 0, 7200), null, "no route length");
  assert.equal(etaDate(now, 5000, 100000, 0), null, "no travel time");
  assert.equal(formatClock(new Date(2026, 0, 1, 7, 5)), "07:05");
});

test("fuel stations: query, brand logos, Overpass parsing", () => {
  const q = overpassFuelQuery({ south: 60, west: 24, north: 60.5, east: 25 });
  assert.match(q, /\(60,24,60.5,25\)/);
  for (const tag of ["octane_95", "octane_98", "diesel"])
    assert.ok(q.includes(`["fuel:${tag}"="yes"]`));
  // a known chain's stations with incomplete tags (ABC with a restaurant, an
  // St1 without the 98 tag): kept unless they say no to 95 and 98
  for (const chain of ["abc", "seo", "neste", "st[ ._-]?1", "teboil", "gulf"])
    assert.ok(q.includes(chain), chain);
  assert.match(
    q,
    /\[~"\^\(name\|brand\|operator\)\$"~"[^"]*st\[ \._-\]\?1[^"]*",i\]\["fuel:octane_95"!="no"\]/,
  );
  assert.match(q, /",i\]\["fuel:octane_98"!="no"\]/);
  assert.equal(fuelBrand({ name: "SEO Vantaa" }), "seo");
  assert.equal(fuelBrand({ brand: "Neste" }), "neste");
  assert.equal(fuelBrand({ name: "Neste Express" }), "neste");
  assert.equal(fuelBrand({ operator: "St1 Finland Oy" }), "st1");
  assert.equal(fuelBrand({ name: "St.1" }), "st1");
  assert.equal(fuelBrand({ name: "ABC Lahti" }), "abc");
  assert.equal(fuelBrand({ name: "Teboil" }), "teboil");
  assert.equal(fuelBrand({ name: "Gulf Lahti" }), "gulf");
  assert.equal(fuelBrand({ brand: "Gulf" }), "gulf");
  assert.equal(fuelBrand({ name: "Gulfstream" }), "other");
  assert.equal(fuelBrand({ brand: "Shell" }), "other");
  assert.equal(fuelBrand({ name: "Abcdef" }), "other");
  assert.equal(fuelBrand({}), "other");
  const list = fuelFromOverpass({
    elements: [
      { type: "node", id: 1, lat: 60.1, lon: 24.9, tags: { brand: "ABC" } },
      { type: "way", id: 2, center: { lat: 61, lon: 25 }, tags: { name: "X" } },
      { type: "way", id: 3, tags: {} },
    ],
  });
  assert.deepEqual(
    list.map((f) => [f.id, f.brand, f.lat]),
    [
      ["node/1", "abc", 60.1],
      ["way/2", "other", 61],
    ],
  );
});

test("rally pace notes: corners, grades, chaining, calling", () => {
  let lat = 60,
    lon = 24,
    hd = 0;
  const c = [[lon, lat]];
  const go = (m) => {
    const steps = Math.max(1, Math.round(m / 10));
    for (let i = 0; i < steps; i++) {
      [lat, lon] = offsetCoordinate(lat, lon, hd, m / steps);
      c.push([lon, lat]);
    }
  };
  const arc = (r, deg, sign) => {
    for (let i = 0; i < deg / 5; i++) {
      hd += sign * 5;
      go((r * 5 * Math.PI) / 180);
    }
  };
  go(300);
  arc(40, 90, 1);
  go(40);
  arc(12, 170, -1);
  go(200);
  arc(150, 60, 1);
  go(100);
  const notes = paceNotes(c, buildCumulative(c));
  assert.equal(notes.length, 2);
  assert.deepEqual(
    notes[0].parts.map((p) => [p.dir, p.grade]),
    [
      ["right", 2],
      ["left", 0],
    ],
  );
  assert.ok(Math.abs(notes[0].at - 280) <= 20);
  assert.equal(paceNoteText(notes[0], 183), "200, right 2, into left hairpin");
  assert.equal(
    paceNoteText(notes[0], 80, "fi"),
    "Oikee nopee, heti vasen serpo 80",
  );
  assert.equal(paceGrade(500), 6);
  // Straight road: nothing to call.
  assert.deepEqual(
    paceNotes(c.slice(0, 25), buildCumulative(c.slice(0, 25))),
    [],
  );
  // Called once, within the lead distance, never when too close or at a turn.
  const fired = new Set();
  assert.equal(paceAlert(notes, 0, 15, fired), null);
  const hit = paceAlert(notes, notes[0].at - 100, 15, fired);
  assert.equal(Math.round(hit.distance), 100);
  assert.equal(paceAlert(notes, notes[0].at - 90, 15, fired), null);
  const f2 = new Set();
  assert.equal(paceAlert(notes, notes[0].at - 10, 15, f2), null);
  const f3 = new Set();
  assert.equal(
    paceAlert(notes, notes[0].at - 100, 15, f3, [notes[0].at]),
    null,
  );
});

test("sampleGpxPoints: 49 points are not thinned to 26", () => {
  const pts = Array.from({ length: 49 }, (_, i) => ({
    lat: 60 + i * 1e-3,
    lon: 24,
  }));
  assert.equal(sampleGpxPoints(pts, 48).length, 48);
  assert.equal(sampleGpxPoints(pts.slice(0, 48), 48).length, 48);
});

test("sampleGpxPoints keeps named points and the corners of the track", () => {
  // An L-shaped track of 200 points with two named points.
  const pts = [];
  for (let i = 0; i < 100; i++) pts.push({ lat: 60, lon: 24 + i * 1e-3 });
  for (let i = 1; i <= 100; i++) pts.push({ lat: 60 + i * 1e-3, lon: 24.099 });
  pts[30].name = "lasihytti";
  pts[150].name = "K-Supermarket Lasihytti";
  const s = sampleGpxPoints(pts, 20);
  assert.equal(s.length, 20);
  assert.ok(s.some((p) => p.name === "lasihytti"));
  assert.ok(s.some((p) => p.name === "K-Supermarket Lasihytti"));
  assert.equal(s[0], pts[0]);
  assert.equal(s.at(-1), pts.at(-1));
  assert.ok(s.includes(pts[99]), "the corner is kept");
});

test("tidyGpxSteps drops repeated departures and arrivals between points", () => {
  const steps = [
    {
      type: 11,
      distance: 0.1,
      duration: 10,
      way_points: [0, 1],
      instruction: "Head north",
    },
    {
      type: 1,
      distance: 0.2,
      duration: 20,
      way_points: [1, 3],
      instruction: "Turn right",
    },
    {
      type: 10,
      distance: 0,
      duration: 0,
      way_points: [3, 3],
      instruction: "Arrive",
    },
    {
      type: 11,
      distance: 0.3,
      duration: 30,
      way_points: [3, 5],
      instruction: "Head east",
    },
    {
      type: 10,
      distance: 0,
      duration: 0,
      way_points: [5, 5],
      instruction: "Arrive",
    },
  ];
  const out = tidyGpxSteps(steps);
  assert.deepEqual(
    out.map((s) => s.type),
    [11, 1, 10],
  );
  assert.equal(out[1].distance, 0.2 + 0.3);
  assert.deepEqual(out[1].way_points, [1, 5]);
  assert.equal(out[2].instruction, "Arrive");
  assert.equal(steps[1].distance, 0.2, "input is not modified");
});

test("pace notes: a straight longer than 1000 m is called in Finnish only", () => {
  const c = [[60, 24]];
  let lat = 60,
    lon = 24,
    h = 0;
  const mPerLat = 111320,
    mPerLon = 111320 * Math.cos((60 * Math.PI) / 180);
  const go = (m) => {
    for (let i = 0; i < m / 10; i++) {
      lat += (10 * Math.cos((h * Math.PI) / 180)) / mPerLat;
      lon += (10 * Math.sin((h * Math.PI) / 180)) / mPerLon;
      c.push([lat, lon]);
    }
  };
  const turn = () => {
    for (let i = 0; i < 6; i++) {
      h += 15;
      go(10);
    }
  };
  go(300);
  turn();
  go(1500);
  turn();
  go(400);
  const notes = paceNotes(c, buildCumulative(c));
  const st = notes.filter((n) => n.kind === "straight");
  assert.equal(st.length, 1);
  assert.ok(st[0].length > 1000);
  assert.equal(paceNoteText(st[0], 0, "fi"), "Kutosta pyytää ja puita!");
  assert.equal(paceNoteText(st[0], 0, "en"), "");
  // Read as the straight opens, once, and not when long past.
  const fired = new Set();
  const hit = paceAlert(notes, st[0].at + 5, 25, fired);
  assert.equal(hit.note.kind, "straight");
  assert.equal(paceAlert(notes, st[0].at + 10, 25, fired), null);
  assert.equal(paceAlert(notes, st[0].at + 900, 25, new Set()), null);
  // ...but only at 80 km/h or more.
  const kmh = (v) => v / 3.6;
  const slow = new Set();
  assert.equal(paceAlert(notes, st[0].at + 5, kmh(79), slow), null, "79 km/h");
  assert.equal(paceAlert(notes, st[0].at + 5, null, slow), null, "no speed");
  assert.equal(slow.has(st[0].at), false, "stays open while too slow");
  // speeding up within the first 250 m of the straight still calls it
  assert.equal(
    paceAlert(notes, st[0].at + 150, kmh(95), slow).note.kind,
    "straight",
  );
  assert.equal(slow.has(st[0].at), true);
  // 80 km/h exactly is enough
  assert.equal(
    paceAlert(notes, st[0].at, kmh(80) + 1e-9, new Set()).note.kind,
    "straight",
  );
  // too late: fast only after 250 m into the straight -> silent, and done
  const late = new Set();
  assert.equal(paceAlert(notes, st[0].at + 100, kmh(60), late), null);
  assert.equal(paceAlert(notes, st[0].at + 300, kmh(120), late), null);
  assert.equal(late.has(st[0].at), true);
});

test("streetViewUrl opens Google Street View at the waypoint", () => {
  assert.equal(
    streetViewUrl(60.1699, 24.9384),
    "https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=60.169900,24.938400",
  );
});

test("rally notes: every kind of turn and roundabout maneuver is called", () => {
  // A dead straight 1 km route, so the geometry gives no bend notes of its own
  // and every call comes from the maneuver.
  const coords = Array.from({ length: 101 }, (_, i) => [24, 60 + i * 0.00009]),
    cum = buildCumulative(coords);
  const call = (type) => {
    const notes = mergeTurnPaceNotes(
      [],
      [{ type, _startMeters: 500 }],
      coords,
      cum,
    );
    return notes.map((n) => paceNoteText(n, 100, "en"));
  };
  assert.deepEqual(call(0), ["100, left 2"]);
  assert.deepEqual(call(1), ["100, right 2"]);
  assert.deepEqual(call(2), ["100, left 1"], "sharp left");
  assert.deepEqual(call(3), ["100, right 1"], "sharp right");
  assert.deepEqual(call(4), ["100, left 4"], "slight left");
  assert.deepEqual(call(5), ["100, right 4"], "slight right");
  assert.deepEqual(call(12), ["100, left 5"], "keep left");
  assert.deepEqual(call(13), ["100, right 5"], "keep right");
  assert.deepEqual(
    call(7),
    ["100, roundabout ahead"],
    "a roundabout taken straight through is called too",
  );
  const fi = mergeTurnPaceNotes(
    [],
    [{ type: 7, _startMeters: 500 }],
    coords,
    cum,
  );
  assert.equal(paceNoteText(fi[0], 100, "fi"), "Liikenneympyrä suoraan 100");
  assert.deepEqual(call(6), [], "straight on and arrival are not bends");
  assert.deepEqual(call(10), []);
});

test("formatKmLeft: full km from 10 km up, 100 m resolution below", async () => {
  const { formatKmLeft } = await import("../js/nav-core.js");
  assert.equal(formatKmLeft(0), "0.0");
  assert.equal(formatKmLeft(-5), "0.0");
  assert.equal(formatKmLeft(940), "0.9");
  assert.equal(formatKmLeft(9940), "9.9");
  assert.equal(formatKmLeft(9949), "9.9");
  assert.equal(formatKmLeft(9950), "10", "rounds up to a whole 10, not 10.0");
  assert.equal(formatKmLeft(10000), "10");
  assert.equal(formatKmLeft(10400), "10");
  assert.equal(formatKmLeft(10600), "11");
  assert.equal(formatKmLeft(99500), "100");
  assert.equal(formatKmLeft(234567), "235");
});

test("Finnish ORS text: 'Suntaa' typo and unfilled {way_name} never reach the rider", async () => {
  const { turnInstruction, cleanInstruction } =
    await import("../js/nav-core.js");
  const t = (instruction, name = "") =>
    turnInstruction({ instruction, name }, "fi");
  assert.equal(t("Suntaa pohjoiseen"), "Suuntaa pohjoiseen");
  assert.equal(t("suntaa itään"), "suuntaa itään");
  assert.equal(t("Suuntaa itään"), "Suuntaa itään");
  assert.equal(
    t("Käänny oikealle tielle {way_name}", "Turuntie"),
    "Käänny oikealle tielle Turuntie",
  );
  assert.equal(t("Käänny oikealle tielle {way_name}"), "Käänny oikealle");
  assert.equal(t("Käänny oikealle tielle {way_name}", "-"), "Käänny oikealle");
  assert.equal(
    t("Aja liikenneympyrään ja poistu liittymästä 2 tielle {way_name}"),
    "Aja liikenneympyrään ja poistu liittymästä 2",
  );
  assert.equal(
    t("Aja liikenneympyrään ja poistu {exit_number}. liittymästä"),
    "Aja liikenneympyrään ja poistu liittymästä",
  );
  assert.doesNotMatch(
    cleanInstruction({ instruction: "Turn onto {way_name}" }, "en"),
    /[{}]/,
  );
  assert.equal(
    cleanInstruction({ instruction: "Suntaa länteen" }, "fi"),
    "Suuntaa länteen",
  );
});

// ---- Imported GPX track guidance ---------------------------------------------
import { readFileSync } from "node:fs";
import {
  routeFromGpxTrack,
  mergeGpxTurns,
  annotateStepEnds as annotateSteps,
  buildCumulative as cumulativeOf,
} from "../js/nav-core.js";

const trackSteps = (pts, lang = "en") => {
  const route = routeFromGpxTrack(pts, lang);
  const f = route.features[0];
  const steps = f.properties.segments[0].steps;
  annotateSteps(steps, cumulativeOf(f.geometry.coordinates));
  return { route, f, steps };
};
// Track points `gap` metres apart (about), heading east, then `turns` of
// [degrees, legs] where every leg is `gap` metres long.
const synthTrack = (legs, gap = 40) => {
  const pts = [{ lat: 62, lon: 25 }];
  let heading = 90;
  const kLat = 111320,
    kLon = 111320 * Math.cos((62 * Math.PI) / 180);
  for (const [turn, n] of legs) {
    heading += turn;
    for (let i = 0; i < n; i++) {
      const p = pts.at(-1);
      pts.push({
        lat: p.lat + (gap * Math.cos((heading * Math.PI) / 180)) / kLat,
        lon: p.lon + (gap * Math.sin((heading * Math.PI) / 180)) / kLon,
      });
    }
  }
  return pts;
};
const bends = (steps) => steps.filter((s) => s.type < 6);

test("GPX track guidance: the track-only fallback route is marked as such", () => {
  const route = routeFromGpxTrack(
    synthTrack([
      [0, 40],
      [90, 40],
    ]),
  );
  assert.equal(route.features[0].properties.track, true);
});

test("GPX track guidance: the recorded track is the route, one step per bend", () => {
  const pts = synthTrack([
    [0, 40],
    [90, 40], // a right-angle bend
    [0, 40],
    [-90, 40], // and back
    [0, 40],
  ]);
  const { f, steps } = trackSteps(pts);
  assert.equal(f.geometry.coordinates.length, pts.length, "all points kept");
  assert.equal(steps[0].type, 11);
  assert.equal(steps.at(-1).type, 10);
  const b = bends(steps);
  assert.equal(b.length, 2, "two bends");
  assert.deepEqual(
    b.map((s) => s.type),
    [1, 0],
    "right then left",
  );
  const km = steps.reduce((a, s) => a + s.distance, 0);
  assert.ok(Math.abs(km - f.properties.summary.distance) < 1e-6);
});

test("GPX track guidance: a straight track and a lazy curve give no bend prompts", () => {
  assert.equal(bends(trackSteps(synthTrack([[0, 100]])).steps).length, 0);
  // 3 degrees per 40 m point: a long gentle curve is not a bend
  const curve = synthTrack(Array.from({ length: 60 }, () => [3, 1]));
  assert.equal(bends(trackSteps(curve).steps).length, 0);
});

test("GPX track guidance: kinks of one bend are merged, nothing starts at the same spot", () => {
  const sparse = synthTrack(
    [
      [0, 10],
      [35, 1], // one 90 degree bend made of three kinks
      [30, 1],
      [30, 1],
      [0, 10],
    ],
    150,
  );
  const { steps } = trackSteps(sparse);
  assert.equal(bends(steps).length, 1, "one prompt");
  assert.equal(bends(steps)[0].type, 1);
  // a chicane (left then right) cancels out
  const chicane = synthTrack(
    [
      [0, 10],
      [-50, 1],
      [50, 1],
      [0, 10],
    ],
    150,
  );
  assert.equal(bends(trackSteps(chicane).steps).length, 0);
  // merging works on turns directly
  const merged = mergeGpxTurns([
    { index: 5, along: 500, signed: 30, change: 30 },
    { index: 6, along: 560, signed: 30, change: 30 },
    { index: 6, along: 560, signed: 5, change: 5 },
    { index: 40, along: 4000, signed: -70, change: 70 },
  ]);
  assert.deepEqual(
    merged.map((t) => [t.index, Math.round(t.signed)]),
    [
      [5, 65],
      [40, -70],
    ],
  );
});

test("GPX track guidance: a real gravel track gets bend prompts at sane spacing", () => {
  const coords = JSON.parse(
    readFileSync(new URL("./fixtures/tet-start.json", import.meta.url), "utf8"),
  );
  const pts = coords.map(([lon, lat]) => ({ lon, lat }));
  const { f, steps } = trackSteps(pts, "fi");
  const km = f.properties.summary.distance;
  const starts = steps.map((s) => s._startMeters);
  for (let i = 1; i < starts.length; i++)
    assert.ok(starts[i] >= starts[i - 1], "steps in track order");
  const between = steps
    .slice(1, -1)
    .map((s, i) => s._startMeters - steps[i]._startMeters);
  assert.ok(
    Math.min(...between.slice(1)) >= 10,
    "no two prompts at the same spot",
  );
  assert.ok(
    bends(steps).length / km < 1.5,
    `${bends(steps).length} bends in ${km.toFixed(0)} km is too many`,
  );
  assert.equal(steps[0].instruction, "Aloita reittiä pitkin");
  assert.ok(steps.every((s) => !/[{}]/.test(s.instruction)));
});

test("Finnish rally words follow vauhtimurot.blogspot.com/p/rallinuotit.html", () => {
  const note = (grade, mods = [], dir = "right") => ({
    kind: "turn",
    parts: [{ dir, grade, mods }],
  });
  const say = (n) => paceNoteText(n, 100, "fi");
  // Täys, Helppo, Eri, Koo, Nopee, Hidas, Serpo: gentlest to tightest
  assert.deepEqual(
    [9, 8, 7, 6, 5, 4, 3, 2, 1, 0].map((g) =>
      say(note(g)).replace(/^Oikee | 100$/g, ""),
    ),
    [
      "täys",
      "täys miinus",
      "helppo plus",
      "helppo",
      "helppo miinus",
      "eri",
      "koo",
      "nopee",
      "hidas",
      "serpo",
    ],
  );
  assert.equal(say(note(2, ["tightens"])), "Oikee nopee kirraa 100");
  assert.equal(say(note(2, ["opens"], "left")), "Vasen nopee aukee 100");
  assert.equal(say(note(2, ["long"], "left")), "Pitkä vasen nopee 100");
});

test("Finnish straight prompt: only on straights over 1 km, only at 80 km/h or more", () => {
  const route = (straightM) => {
    const c = [[24, 60]];
    let lat = 60,
      lon = 24,
      h = 0;
    const mPerLat = 111320,
      mPerLon = 111320 * Math.cos((60 * Math.PI) / 180);
    const go = (m) => {
      for (let i = 0; i < m / 10; i++) {
        lat += (10 * Math.cos((h * Math.PI) / 180)) / mPerLat;
        lon += (10 * Math.sin((h * Math.PI) / 180)) / mPerLon;
        c.push([lon, lat]);
      }
    };
    const turn = () => {
      for (let i = 0; i < 6; i++) {
        h += 15;
        go(10);
      }
    };
    go(300);
    turn();
    go(straightM);
    turn();
    go(400);
    return c;
  };
  const straights = (m) => {
    const c = route(m);
    return paceNotes(c, buildCumulative(c), "fi").filter(
      (n) => n.kind === "straight",
    );
  };
  assert.equal(straights(900).length, 0, "900 m is not called");
  assert.equal(straights(1100).length, 1, "over 1 km is");
  const [st] = straights(1100);
  for (const [kmh, expected] of [
    [40, false],
    [79.9, false],
    [80, true],
    [110, true],
  ]) {
    const hit = paceAlert([st], st.at + 10, kmh / 3.6 + 1e-9, new Set());
    assert.equal(!!hit, expected, `${kmh} km/h`);
    if (hit)
      assert.equal(paceNoteText(hit.note, 0, "fi"), "Kutosta pyytää ja puita!");
  }
  assert.equal(paceNoteText(st, 0, "en"), "");
});

test("rankPlaces: the city named exactly as typed comes before nearby streets and venues", async () => {
  const { rankPlaces } = await import("../js/nav-core.js");
  const f = (name, layer, extra = {}) => ({
    properties: { name, layer, ...extra },
  });
  const results = [
    f("Helsinginkatu", "street", { locality: "Pori" }),
    f("Helsinki", "venue", { locality: "Tampere" }),
    f("Helsinki", "locality", { region: "Uusimaa" }),
    f("Helsinki-Vantaa Airport", "venue", { locality: "Vantaa" }),
    f("Kamppi", "neighbourhood", { locality: "Helsinki" }),
  ];
  const ranked = rankPlaces(results, " helsinki ");
  assert.deepEqual(
    ranked.map((r) => `${r.properties.name}/${r.properties.layer}`),
    [
      "Helsinki/locality",
      "Helsinki/venue",
      "Kamppi/neighbourhood", // lies in Helsinki
      "Helsinginkatu/street",
      "Helsinki-Vantaa Airport/venue",
    ],
  );
  // nothing to prefer: the original order stays
  const other = [f("Aurakatu", "street"), f("Aurajoki", "water")];
  assert.deepEqual(rankPlaces(other, "aura"), other);
  assert.deepEqual(rankPlaces([], "x"), []);
  assert.deepEqual(rankPlaces(undefined, "x"), []);
  // "Ää" style names compare in canonical form
  const ae = [f("Hämeenlinna", "locality")];
  assert.equal(rankPlaces(ae, "Ha\u0308meenlinna")[0], ae[0]);
});

test("rankPlaces: the place named like the city, in the city, beats the city's own centre point", async () => {
  const { rankPlaces } = await import("../js/nav-core.js");
  // The real answer for "Helsinki" (layer, name, lat, lon), as the service sends it.
  const rows = [
    ["locality", "Helsinki", 60.20787, 24.99935],
    ["locality", "Teekkarikylä", 60.18959, 24.83502],
    ["venue", "Stockmann Helsinki", 60.167758, 24.942733],
    ["venue", "Helsinki", 60.171779, 24.941355], // the railway station, Asemaaukio
    ["venue", "World Trade Center Helsinki", 60.16894, 24.94408],
    ["venue", "Casino Helsinki", 60.171823, 24.945464],
  ];
  const features = rows.map(([layer, name, lat, lon]) => ({
    properties: { layer, name },
    geometry: { coordinates: [lon, lat] },
  }));
  const ranked = rankPlaces(features, "Helsinki");
  assert.deepEqual(ranked[0].geometry.coordinates, [24.941355, 60.171779]);
  assert.equal(ranked[1].properties.layer, "locality", "the city is second");
  assert.equal(ranked[1].properties.name, "Helsinki");
  assert.equal(ranked.length, rows.length);
  // a venue with the same name far from the city does not take over
  const far = [
    ...features,
    {
      properties: { layer: "venue", name: "Helsinki" },
      geometry: { coordinates: [23.76, 61.5] },
    },
  ];
  const r2 = rankPlaces(far, "Helsinki");
  assert.deepEqual(r2[0].geometry.coordinates, [24.941355, 60.171779]);
  assert.ok(
    r2.findIndex((x) => x.geometry.coordinates[1] === 61.5) >
      r2.findIndex(
        (x) =>
          x.properties.layer === "locality" && x.properties.name === "Helsinki",
      ),
    "the far venue comes after the city",
  );
});

test("dedupePlaces: one suggestion per place, the best ranked one stays", async () => {
  const { dedupePlaces } = await import("../js/nav-core.js");
  const p = (label, lat, lon) => ({
    name: label.split(",")[0],
    label,
    lat,
    lon,
  });
  const list = [
    p("Helsinki, Suomi", 60.171779, 24.941355), // the station
    p("Helsinki, Suomi", 60.20787, 24.99935), // the city's own point, 4.5 km away
    p("Kamppi, Helsinki, Suomi", 60.1685, 24.9317),
    p("Kamppi, Helsinki, Suomi", 60.1689, 24.9322),
    p("Tampere, Suomi", 61.4978, 23.761),
    p("tampere, suomi", 61.4981, 23.7737),
    p("Tampere,  Suomi.", 61.55, 23.9), // same text, 12 km off, odd spacing
    p("Lasihytti, Nokia, Suomi", 61.47, 23.5),
    p("Lasihytti, Nokia, Suomi", 62.9, 27.7), // same name, 200 km away: a different place
  ];
  const out = dedupePlaces(list);
  assert.deepEqual(
    out.map((x) => [x.label, x.lat]),
    [
      ["Helsinki, Suomi", 60.171779],
      ["Kamppi, Helsinki, Suomi", 60.1685],
      ["Tampere, Suomi", 61.4978],
      ["Lasihytti, Nokia, Suomi", 61.47],
      ["Lasihytti, Nokia, Suomi", 62.9],
    ],
  );
  assert.deepEqual(dedupePlaces([]), []);
  assert.deepEqual(dedupePlaces(undefined), []);
});

test("Finnish rally: a corner that tightens hard is 'kirraa pirusti', a milder one 'kirraa'", () => {
  const note = (mods) => ({
    kind: "turn",
    parts: [{ dir: "right", grade: 2, mods }],
  });
  assert.equal(
    paceNoteText(note(["tightensHard"]), 100, "fi"),
    "Oikee nopee kirraa pirusti 100",
  );
  assert.equal(
    paceNoteText(note(["tightens"]), 100, "fi"),
    "Oikee nopee kirraa 100",
  );
  assert.equal(
    paceNoteText(note(["long", "tightensHard"]), 100, "fi"),
    "Pitkä oikee nopee kirraa pirusti 100",
  );
  // English has one word for both
  assert.equal(
    paceNoteText(note(["tightensHard"]), 100),
    "100, right 2 tightens",
  );
  assert.equal(paceNoteText(note(["tightens"]), 100), "100, right 2 tightens");
});

test("pace notes: the corner's radius at its end decides 'tightens' or 'tightens hard'", () => {
  // Heading turns by `rates[i]` degrees per 10 m step: a bigger rate = a smaller radius.
  const modsFor = (rates) => {
    const c = [[24, 60]];
    let lat = 60,
      lon = 24,
      h = 0;
    const mPerLat = 111320,
      mPerLon = 111320 * Math.cos((60 * Math.PI) / 180);
    const go = (steps, rate) => {
      for (let i = 0; i < steps; i++) {
        h += typeof rate === "function" ? rate(i) : rate;
        lat += (10 * Math.cos((h * Math.PI) / 180)) / mPerLat;
        lon += (10 * Math.sin((h * Math.PI) / 180)) / mPerLon;
        c.push([lon, lat]);
      }
    };
    go(40, 0);
    go(rates.length, (i) => rates[i]);
    go(60, 0);
    return paceNotes(c, buildCumulative(c), "fi").flatMap((n) =>
      n.parts.flatMap((p) => p.mods),
    );
  };
  const ramp = (from, to, n) =>
    Array.from({ length: n }, (_, i) => from + ((to - from) * i) / (n - 1));
  const hard = modsFor(ramp(3, 22, 12)); // the radius ends up at under half
  const mild = modsFor(ramp(5, 16, 12)); // tightens, but not by half
  const steady = modsFor(Array(12).fill(8));
  assert.ok(hard.includes("tightensHard"), `hard: ${hard}`);
  assert.ok(!hard.includes("tightens"));
  assert.ok(mild.includes("tightens"), `mild: ${mild}`);
  assert.ok(!mild.includes("tightensHard"));
  assert.ok(!steady.some((m) => m.startsWith("tightens")), `steady: ${steady}`);
});

test("Finnish rally: the bend first, then the distance; English keeps the distance first", () => {
  const turn = (parts) => ({ kind: "turn", parts });
  const left = { dir: "left", grade: 9, mods: [] };
  assert.equal(
    paceNoteText(turn([{ ...left, grade: 8 }]), 100, "fi"),
    "Vasen täys miinus 100",
  );
  assert.equal(paceNoteText(turn([left]), 100, "fi"), "Vasen täys 100");
  assert.equal(paceNoteText(turn([left]), 80, "fi"), "Vasen täys 80");
  assert.equal(
    paceNoteText(turn([left]), 183, "fi"),
    "Vasen täys 200",
    "rounded to 50 m",
  );
  assert.equal(
    paceNoteText(
      turn([
        { dir: "left", grade: 2, mods: [] },
        { dir: "right", grade: 0, mods: [] },
      ]),
      150,
      "fi",
    ),
    "Vasen nopee, heti oikee serpo 150",
  );
  assert.equal(
    paceNoteText(turn([{ dir: "left", grade: 2, mods: [] }]), 100, "en"),
    "100, left 2",
  );
});

test("Finnish rally bend words by radius: serpo ... täys, in steps of the radius", async () => {
  const { paceGradeFi, paceGrade } = await import("../js/nav-core.js");
  const word = (r, angle = 60) =>
    paceNoteText(
      {
        kind: "turn",
        parts: [
          {
            dir: "left",
            grade: paceGrade(r, angle),
            fi: paceGradeFi(r, angle),
            mods: [],
          },
        ],
      },
      100,
      "fi",
    ).replace(/^Vasen | 100$/g, "");
  assert.deepEqual(
    [
      [10, 150], // hairpin
      [10],
      [20],
      [40],
      [60],
      [100],
      [115],
      [135],
      [160],
      [180],
      [240],
    ].map(([r, a]) => word(r, a)),
    [
      "serpo",
      "serpo",
      "hidas",
      "nopee",
      "koo",
      "eri",
      "helppo miinus",
      "helppo",
      "helppo plus",
      "täys miinus",
      "täys",
    ],
  );
  // the numeric (English) scale is unchanged
  assert.deepEqual(
    [115, 135, 160, 180, 240].map((r) => paceGrade(r)),
    [5, 5, 5, 6, 6],
  );
});

test("Finnish rally: bends from a route carry the fine grade", () => {
  // a long gentle bend, radius about 190 m
  const c = [[24, 60]];
  let lat = 60,
    lon = 24,
    h = 0;
  const a = 111320,
    b = 111320 * Math.cos((60 * Math.PI) / 180);
  const go = (n, r) => {
    for (let i = 0; i < n; i++) {
      h += r;
      lat += (10 * Math.cos((h * Math.PI) / 180)) / a;
      lon += (10 * Math.sin((h * Math.PI) / 180)) / b;
      c.push([lon, lat]);
    }
  };
  go(40, 0);
  go(30, 3); // 3 degrees per 10 m = radius 191 m
  go(60, 0);
  const notes = paceNotes(c, buildCumulative(c), "fi");
  assert.equal(notes.length, 1);
  assert.equal(notes[0].parts[0].fi, 8);
  assert.match(
    paceNoteText(notes[0], 100, "fi"),
    /^Pitkän pitkä oikee täys miinus/,
  );
});

test("Finnish rally: bend length grades pitkä, pitkän pitkä, pirun pitkä", () => {
  const say = (mods, lang) =>
    paceNoteText({ parts: [{ dir: "right", grade: 2, mods }] }, 100, lang);
  assert.equal(say(["long"], "fi"), "Pitkä oikee nopee 100");
  assert.equal(say(["longer"], "fi"), "Pitkän pitkä oikee nopee 100");
  assert.equal(say(["longest"], "fi"), "Pirun pitkä oikee nopee 100");
  assert.equal(
    say(["longest", "tightens"], "fi"),
    "Pirun pitkä oikee nopee kirraa 100",
  );
  assert.equal(say(["longer"], "en"), "100, right 2 long");
});

test("paceNotes grades the length of a bend", () => {
  const lens = [150, 300, 450].map((m) => {
    const c = [[25, 60]];
    let h = 0,
      lat = 60,
      lon = 25;
    const a = 111320,
      b = 111320 * Math.cos((60 * Math.PI) / 180);
    const go = (n, r) => {
      for (let i = 0; i < n; i++) {
        h += r;
        lat += (10 * Math.cos((h * Math.PI) / 180)) / a;
        lon += (10 * Math.sin((h * Math.PI) / 180)) / b;
        c.push([lon, lat]);
      }
    };
    go(40, 0);
    go(m / 10, 3);
    go(60, 0);
    return paceNotes(c, buildCumulative(c), "fi")[0]?.parts[0].mods;
  });
  assert.deepEqual(lens, [["long"], ["longer"], ["longest"]]);
});

test("limitSignSrc: a picture for the limits that have one, else null", async () => {
  const { limitSignSrc, LIMIT_SIGNS } = await import("../js/nav-core.js");
  assert.equal(limitSignSrc(80), "./assets/speed-limit/80.svg");
  assert.equal(limitSignSrc("120"), "./assets/speed-limit/120.svg");
  for (const n of [15, 90, 110, 0, null, undefined, "x"])
    assert.equal(limitSignSrc(n), null);
  const fs = await import("node:fs");
  for (const n of LIMIT_SIGNS)
    assert.ok(fs.existsSync(`assets/speed-limit/${n}.svg`));
});

test("overpassSpeedQuery accepts a wider radius for free riding", () => {
  const q = overpassSpeedQuery([[60.1, 24.9]], 3000, 1500);
  assert.match(q, /around:1500,60\.10000,24\.90000/);
});

import { nextChunkIndex } from "../js/nav-core.js";
test("nextChunkIndex: the part under the rider, then ahead, then behind", () => {
  // 8 km parts: the rider at 20 km is in part 2
  assert.equal(nextChunkIndex([0, 1, 2, 3, 5], 20000), 2);
  assert.equal(nextChunkIndex([0, 1, 3, 5], 20000), 3);
  assert.equal(nextChunkIndex([0, 1], 20000), 1); // nothing ahead: nearest behind
  assert.equal(nextChunkIndex([4, 2, 7], 0), 2);
  assert.equal(nextChunkIndex([], 0), null);
});

import { loadRouteParts } from "../js/nav-core.js";
const noWait = () => Promise.resolve();
test("loadRouteParts: several parts in flight, nearest ahead first", async () => {
  let inFlight = 0,
    peak = 0;
  const order = [];
  const failed = await loadRouteParts({
    count: 8,
    along: () => 3 * 8000, // the rider is in part 3
    concurrency: 3,
    wait: noWait,
    work: async (i) => {
      order.push(i);
      peak = Math.max(peak, ++inFlight);
      await new Promise((r) => setImmediate(r));
      inFlight--;
    },
  });
  assert.equal(failed, 0);
  assert.equal(peak, 3);
  assert.deepEqual(order.slice(0, 3), [3, 4, 5]); // ahead first, then 6, 7, behind
  assert.deepEqual([...order].sort(), [0, 1, 2, 3, 4, 5, 6, 7]);
});

test("loadRouteParts: a failed part is asked again in a later round", async () => {
  const tries = new Map();
  const failed = await loadRouteParts({
    count: 4,
    wait: noWait,
    work: async (i) => {
      tries.set(i, (tries.get(i) ?? 0) + 1);
      if (i === 2 && tries.get(i) < 3) throw Error("busy");
    },
  });
  assert.equal(failed, 0);
  assert.equal(tries.get(2), 3);
  const never = await loadRouteParts({
    count: 3,
    wait: noWait,
    rounds: 2,
    work: async (i) => {
      if (i === 1) throw Error("down");
    },
  });
  assert.equal(never, 1);
});

test("loadRouteParts: stops with null when the route changed", async () => {
  let calls = 0,
    current = true;
  const r = await loadRouteParts({
    count: 20,
    wait: noWait,
    isCurrent: () => current,
    work: async () => {
      if (++calls === 4) current = false;
    },
  });
  assert.equal(r, null);
  assert.ok(calls < 10);
});

test("addressesOnStreet: the numbered addresses of the street, in number order", async () => {
  const { addressesOnStreet } = await import("../js/nav-core.js");
  const addr = (street, housenumber, locality, lon = 24.7) => ({
    geometry: { coordinates: [lon, 60.2] },
    properties: { layer: "address", street, housenumber, locality },
  });
  const street = {
    geometry: { coordinates: [24.7, 60.2] },
    properties: { layer: "street", name: "Pestuukuja", locality: "Espoo" },
  };
  const found = addressesOnStreet(
    [
      addr("Pestuukuja", "10", "Espoo"),
      addr("Pestuukuja", "2", "Espoo"),
      addr("Pestuukuja", "2b", "Espoo"),
      addr("Pestuukuja", "2", "Espoo"), // twice
      addr("Pestuukuja", "4", "Vantaa"), // another town's street
      addr("Pestuutie", "6", "Espoo"), // another street
      addr("pestuukuja", "1", "Espoo"),
      {
        geometry: { coordinates: [24.7, 60.2] },
        properties: { street: "Pestuukuja" },
      },
    ],
    street,
  );
  assert.deepEqual(
    found.map((f) => f.properties.housenumber),
    ["1", "2", "2b", "10"],
  );
  assert.deepEqual(addressesOnStreet([], street), []);
  assert.deepEqual(addressesOnStreet([addr("X", "1")], null), []);
});

test("sampleGpxPoints: points sit close together on turns, far apart on straights", () => {
  const mLat = 111320,
    mLon = 111320 * Math.cos((60 * Math.PI) / 180),
    pts = [];
  let x = 0,
    y = 0;
  const go = (dx, dy, steps) => {
    for (let i = 0; i < steps; i++) {
      x += dx;
      y += dy;
      pts.push({ lat: 60 + y / mLat, lon: 24 + x / mLon });
    }
  };
  pts.push({ lat: 60, lon: 24 });
  go(50, 0, 400); // 20 km straight east
  const winding = pts.length;
  for (let k = 0; k < 8; k++) {
    go(0, 25, 12); // 300 m north
    go(25, 0, 12); // 300 m east
    go(0, -25, 12); // 300 m south
    go(25, 0, 12); // 300 m east
  }
  const windingEnd = pts.length;
  go(50, 0, 400); // 20 km straight east
  const s = sampleGpxPoints(pts, 30);
  assert.ok(s.length <= 30);
  assert.equal(s[0], pts[0]);
  assert.equal(s.at(-1), pts.at(-1));
  const idx = s.map((p) => pts.indexOf(p));
  const inBends = idx.filter((i) => i >= winding - 3 && i <= windingEnd + 3);
  assert.ok(inBends.length >= 12, `bends got ${inBends.length} points`);
  // The two straights (about 20 km each) get only a few points between them.
  const onStraights = s.length - inBends.length;
  assert.ok(onStraights <= 18, `${onStraights} points on straights`);
});

// ---- Paced road snapping of an imported track -----------------------------------
import {
  chunkTrack as chunkPasses,
  routeTrackPasses,
  trackRoutePoints,
} from "../js/nav-core.js";

const passPts = (n) =>
  Array.from({ length: n }, (_, i) => ({ lat: 62, lon: 25 + i * 1e-3 }));
const passRouter = (pts) => ({
  features: [
    {
      properties: {
        summary: { distance: 0.1 * (pts.length - 1), duration: 5 },
        segments: [
          {
            steps: [
              { type: 11, way_points: [0, pts.length - 1], distance: 1 },
              { type: 10, way_points: [pts.length - 1, pts.length - 1] },
            ],
          },
        ],
      },
      geometry: {
        type: "LineString",
        coordinates: pts.map((p) => [p.lon, p.lat]),
      },
    },
  ],
});

test("three passes of 50 points cover 148 points", () => {
  assert.equal(trackRoutePoints(), 148);
  const pieces = chunkPasses(passPts(148), 50);
  assert.deepEqual(
    pieces.map((p) => p.length),
    [50, 50, 50],
  );
});

test("routeTrackPasses: one request per pass, paused in between, one route out", async () => {
  const log = [];
  const route = await routeTrackPasses(
    passPts(148),
    async (p) => (log.push(["req", p.length]), passRouter(p)),
    { gapMs: 12000, wait: async (ms) => log.push(["wait", ms]) },
  );
  assert.deepEqual(log, [
    ["req", 50],
    ["wait", 12000],
    ["req", 50],
    ["wait", 12000],
    ["req", 50],
  ]);
  const f = route.features[0];
  assert.equal(f.geometry.coordinates.length, 148);
  const steps = f.properties.segments[0].steps;
  assert.ok(steps.every((s) => s.way_points[1] < 148));
});

test("routeTrackPasses: a short track is a single pass without pause", async () => {
  const log = [];
  await routeTrackPasses(
    passPts(30),
    async (p) => (log.push("req"), passRouter(p)),
    {
      wait: async () => log.push("wait"),
    },
  );
  assert.deepEqual(log, ["req"]);
});

test("routeTrackPasses: finished passes are reused and need no pause", async () => {
  const cache = new Map();
  let calls = 0;
  const req = async (p) => (calls++, passRouter(p));
  const opts = { cache, wait: async () => {} };
  await routeTrackPasses(passPts(148), req, opts);
  await routeTrackPasses(passPts(148), req, {
    cache,
    wait: async () => assert.fail("no pause for cached passes"),
  });
  assert.equal(calls, 3);
});

test("routeTrackPasses: a busy router is waited out once, other errors stop", async () => {
  let n = 0;
  const waits = [];
  const route = await routeTrackPasses(
    passPts(40),
    async (p) => {
      if (n++ === 0) throw Error("Routing request failed (HTTP 429).");
      return passRouter(p);
    },
    { wait: async (ms) => waits.push(ms) },
  );
  assert.ok(route.features);
  assert.deepEqual(waits, [20000]);
  await assert.rejects(
    routeTrackPasses(passPts(40), async () => {
      throw Error("Could not find routable point");
    }),
    /routable/,
  );
});

test("routeTrackPasses: stops when a newer build took over", async () => {
  let calls = 0,
    stale = false;
  await assert.rejects(
    routeTrackPasses(
      passPts(148),
      async (p) => {
        calls++;
        stale = true;
        return passRouter(p);
      },
      { isStale: () => stale, wait: async () => {} },
    ),
    /Superseded/,
  );
  assert.equal(calls, 1);
});
