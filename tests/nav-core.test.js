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
  haversine,
  navPrompt,
  normalizePromptLang,
  offsetCoordinate,
  routeStopsForReroute,
  sampleGpxPoints,
  snapToRoute,
  speechLocale,
  stepIcon,
  turnInstruction,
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
  assert.equal(distanceBand(20), "50m");
  assert.equal(distanceBand(0), "now");
  // Regression: used to say "In 200m meters".
  assert.equal(bandPhrase("200m"), "In 200 meters");
  assert.equal(bandPhrase("50m"), "In 50 meters");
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
    turnInstruction({ instruction: "Suntaa pohjoiseen", name: "Mannerheimintie" }, "fi"),
    "Suuntaa pohjoiseen tielle Mannerheimintie",
  );
  assert.equal(
    turnInstruction({ instruction: "Käänny jyrkästi vasemalle tielle", name: "Kehä I" }, "fi"),
    "Käänny jyrkästi vasemmalle tielle Kehä I",
  );
  assert.equal(
    turnInstruction({ instruction: "Käänny oikealle tielle Turuntie", name: "Turuntie" }, "fi"),
    "Käänny oikealle tielle Turuntie",
  );
  assert.equal(
    turnInstruction({ instruction: "Aja liikenneympyrään ja poistu liittymästä 2 tielle {wayname}", name: "-" }, "fi"),
    "Aja liikenneympyrään ja poistu liittymästä 2",
  );
  assert.equal(turnInstruction({}, "fi"), "Jatka");
  assert.equal(navPrompt("arrivedSpeech", "fi"), "Olet saapunut määränpäähäsi.");
  assert.equal(navPrompt("distanceToTurn", "fi", 150), "150 m seuraavaan käännökseen");
  assert.equal(navPrompt("distanceToTurn", "fi", 1500), "1.5 km seuraavaan käännökseen");
});
