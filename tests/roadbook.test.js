import { test } from "node:test";
import assert from "node:assert/strict";
import worker, { junctionBranches } from "../worker/ors-proxy.js";
import {
  buildRoadbook,
  createRoadbookTracker,
  entryLabel,
  kmText,
  roadbookHtml,
  sideRoads,
  tulipSvg,
  turnGeometry,
} from "../js/roadbook.js";
import {
  annotateStepEnds,
  buildCumulative,
  offsetCoordinate,
} from "../js/nav-core.js";

// North 1000 m, then east 1000 m, then north 1000 m: a right and a left turn.
function zigzag() {
  const coords = [[25, 60]];
  const walk = (bearing, metres) => {
    for (let i = 0; i < metres / 10; i++) {
      const [lat, lon] = offsetCoordinate(
        coords.at(-1)[1],
        coords.at(-1)[0],
        bearing,
        10,
      );
      coords.push([lon, lat]);
    }
  };
  walk(0, 1000);
  walk(90, 1000);
  walk(0, 1000);
  const cumulative = buildCumulative(coords),
    steps = [
      { type: 11, name: "-", instruction: "Head north", way_points: [0, 0] },
      { type: 1, name: "Itätie", way_points: [100, 200] },
      { type: 0, name: "Pohjantie", way_points: [200, 300] },
      { type: 10, name: "-", way_points: [300, 300] },
    ];
  annotateStepEnds(steps, cumulative);
  return { coords, cumulative, steps };
}

test("turnGeometry: angle and bearings of a right turn", () => {
  const { coords, cumulative } = zigzag();
  const g = turnGeometry(coords, cumulative, 1000);
  assert.ok(Math.abs(g.angle - 90) < 3, `angle ${g.angle}`);
  assert.ok(Math.abs(g.inBearing) < 3 || Math.abs(g.inBearing - 360) < 3);
  assert.ok(Math.abs(g.outBearing - 90) < 3);
});

test("buildRoadbook: start, turns with leg lengths, finish", () => {
  const { coords, cumulative, steps } = zigzag();
  const rb = buildRoadbook(steps, coords, cumulative);
  assert.deepEqual(
    rb.map((e) => e.kind),
    ["start", "turn", "turn", "finish"],
  );
  assert.ok(Math.abs(rb[1].legM - 1000) < 15);
  assert.ok(Math.abs(rb[2].legM - 1000) < 15);
  assert.ok(rb[1].angle > 60 && rb[2].angle < -60);
  assert.equal(entryLabel(rb[1], "en"), "Right");
  assert.equal(entryLabel(rb[2], "fi"), "Vasemmalle");
  assert.equal(entryLabel(rb[0], "fi"), "Lähtö");
  assert.equal(kmText(1234), "1.23");
});

test("buildRoadbook: one line per roundabout, with its exit", () => {
  const { coords, cumulative } = zigzag();
  const steps = [
    { type: 11, way_points: [0, 0] },
    { type: 7, exit_number: 2, name: "Kehä I", way_points: [100, 110] },
    { type: 8, way_points: [110, 150] },
    { type: 10, way_points: [300, 300] },
  ];
  annotateStepEnds(steps, cumulative);
  const rb = buildRoadbook(steps, coords, cumulative);
  assert.equal(rb.length, 3);
  assert.equal(entryLabel(rb[1], "en"), "Roundabout, 2nd exit");
  assert.equal(entryLabel(rb[1], "fi"), "Liikenneympyrä, 2. liittymä");
});

const fix = (along, extra = {}) => ({
  along,
  distance: 3,
  accuracy: 10,
  ...extra,
});
// GPS position `m` metres north of the start
const north = (m) => ({ lat: 60 + m / 111194.9, lon: 25 });

test("the first line moves on after each ridden turn; the trip meter does not reset", () => {
  const { coords, cumulative, steps } = zigzag();
  const rb = buildRoadbook(steps, coords, cumulative),
    t = createRoadbookTracker(rb);
  assert.equal(t.next, 1);
  let s = t.update(fix(400, north(0)));
  s = t.update(fix(400, north(400)));
  assert.equal(s.next, 1);
  assert.equal(Math.round(s.tripM), 400);
  t.update(fix(700, north(700)));
  s = t.update(fix(rb[1].meters + 5, north(1005)));
  assert.equal(s.next, 1, "not past it yet");
  s = t.update(fix(rb[1].meters + 20, north(1020)));
  assert.equal(s.next, 2);
  assert.equal(s.changed, true);
  assert.equal(Math.round(s.tripM), 1020, "continuous, not reset at the turn");
  t.update(fix(rb[1].meters + 300, north(1300)));
  s = t.update(fix(rb[1].meters + 520, north(1520)));
  assert.equal(Math.round(s.tripM), 1520);
  assert.equal(s.changed, false);
});

test("the trip meter ignores GPS jitter and bad fixes", () => {
  const { coords, cumulative, steps } = zigzag();
  const t = createRoadbookTracker(buildRoadbook(steps, coords, cumulative));
  t.update(fix(0, north(0)));
  for (let i = 0; i < 50; i++) t.update(fix(0, north(i % 2))); // 1 m wobble
  assert.equal(Math.round(t.tripM), 0);
  t.update(fix(100, { ...north(100), accuracy: 300 })); // useless fix
  assert.equal(Math.round(t.tripM), 0);
  t.update(fix(100, north(100)));
  assert.equal(Math.round(t.tripM), 100);
  t.update(fix(100, north(5000))); // a gap in the track is not riding
  assert.equal(Math.round(t.tripM), 100);
});

test("a missed turn sets the trip meter to the turn's kilometre post, and it counts on from there", () => {
  const { coords, cumulative, steps } = zigzag();
  const rb = buildRoadbook(steps, coords, cumulative),
    t = createRoadbookTracker(rb),
    post = rb[1].meters;
  t.update(fix(900, north(0)));
  // the odometer has drifted 37 m ahead of the roadbook by now
  t.update(fix(990, north(1037), { distance: 3 }));
  // straight on past the turn: off the route
  let s = t.update(
    fix(post + 2, { ...north(1060), distance: 70, offRoute: true }),
  );
  assert.equal(s.missed, true);
  assert.equal(s.tripM, post, "set to the kilometre post");
  assert.equal(s.next, 1, "the roadbook does not move on");
  s = t.update(
    fix(post + 2, { ...north(1160), distance: 160, offRoute: true }),
  );
  assert.equal(s.missed, false, "once per miss");
  assert.ok(Math.abs(s.tripM - (post + 100)) < 1, "counts on from there");
  assert.equal(s.next, 1);
  // back on the route past the turn: the roadbook moves on
  s = t.update(fix(post + 200, { ...north(1260), distance: 4 }));
  assert.equal(s.next, 2);
});

test("leaving the route far from a turn does not touch the trip meter", () => {
  const { coords, cumulative, steps } = zigzag();
  const t = createRoadbookTracker(buildRoadbook(steps, coords, cumulative));
  t.update(fix(200, north(0)));
  t.update(fix(200, north(200)));
  const s = t.update(fix(200, { ...north(230), distance: 80, offRoute: true }));
  assert.equal(s.missed, false);
  assert.equal(Math.round(s.tripM), 230);
});

test("the tracker never runs past the finish", () => {
  const { coords, cumulative, steps } = zigzag();
  const rb = buildRoadbook(steps, coords, cumulative),
    t = createRoadbookTracker(rb);
  const s = t.update(fix(99999));
  assert.equal(s.next, rb.length - 1);
  t.reset();
  assert.equal(t.next, 1);
  assert.equal(t.tripM, 0);
});

test("tulips: route arrow, side roads, roundabout, u-turn, flags", () => {
  const { coords, cumulative, steps } = zigzag();
  const rb = buildRoadbook(steps, coords, cumulative);
  const right = tulipSvg(rb[1], []);
  assert.match(right, /tl-route/);
  assert.doesNotMatch(right, /tl-side/);
  // Roads from the Worker: the road we came from (180) and the one we take (90)
  // are the route itself; 0 (straight on) and 270 are side roads.
  const side = sideRoads(rb[1], [180, 90, 0, 270]);
  assert.deepEqual(
    side.sort((a, b) => a - b),
    [0, 270],
  );
  assert.equal((tulipSvg(rb[1], side).match(/tl-side/g) || []).length, 2);
  assert.match(
    tulipSvg({ kind: "turn", roundabout: true, exit: 3, angle: 40 }),
    /<circle[^>]*tl-side/,
  );
  assert.match(
    tulipSvg({ kind: "turn", type: 9, angle: 175, inBearing: 0 }),
    /tl-head/,
  );
  assert.match(tulipSvg(rb[3]), /🏁/);
  // the neon marker follows the way out of each turn, not the start or finish
  for (const e of [
    rb[1],
    { kind: "turn", roundabout: true, exit: 3, angle: 40 },
    { kind: "turn", type: 9, angle: 175, inBearing: 0 },
  ])
    assert.equal((tulipSvg(e).match(/class="tl-mark"/g) || []).length, 1);
  assert.doesNotMatch(tulipSvg(rb[0]), /tl-mark/);
  assert.doesNotMatch(tulipSvg(rb[3]), /tl-mark/);
  const html = roadbookHtml(rb, 1, "en");
  assert.equal((html.match(/<li /g) || []).length, 4, "the whole roadbook");
  assert.match(html, /rb-next[^>]*data-i="1"/);
  assert.match(html, /rb-done[^>]*data-i="0"/);
  // kilometre posts, as they are: nothing counted down, no live distance
  assert.match(html, /<b>0\.00<\/b>/);
  assert.match(html, /<b>1\.00<\/b>/);
  assert.match(html, /<b>2\.00<\/b>/);
  assert.match(html, /<b>3\.00<\/b>/);
  assert.doesNotMatch(html, /data-ahead/);
  assert.doesNotMatch(roadbookHtml(rb, -1, "en"), /rb-done|rb-next/);
});

test("junctionBranches: roads that leave the junction, deduplicated", () => {
  const at = { lat: 60, lon: 25 },
    k = Math.cos((60 * Math.PI) / 180),
    pt = (dxM, dyM) => ({
      lat: 60 + dyM / 110540,
      lon: 25 + dxM / (k * 111320),
    });
  const ways = [
    { geometry: [pt(0, -40), pt(0, 0), pt(0, 40)] }, // north-south road
    { geometry: [pt(-40, 0), pt(0, 0), pt(40, 0)] }, // east-west road
    { geometry: [pt(0, 0), pt(30, 30)] }, // a branch going north-east
    { geometry: [pt(200, 200), pt(220, 200)] }, // far away
  ];
  const b = junctionBranches(ways, at).sort((x, y) => x - y);
  assert.deepEqual(b, [0, 45, 90, 180, 270]);
});

test("Worker /junctions asks Overpass once for all the points", async () => {
  const realFetch = globalThis.fetch,
    asked = [];
  globalThis.fetch = async (url, init) => {
    asked.push(String(url) + (init?.body || ""));
    return new Response(
      JSON.stringify({
        elements: [
          {
            geometry: [
              { lat: 59.9996, lon: 25 },
              { lat: 60, lon: 25 },
              { lat: 60.0004, lon: 25 },
            ],
          },
        ],
      }),
      { status: 200 },
    );
  };
  try {
    const res = await worker.fetch(
      new Request("https://w.example/junctions", {
        method: "POST",
        headers: { Origin: "https://route.planroute.fi" },
        body: JSON.stringify({ points: [[60, 25]] }),
      }),
      { ALLOWED_ORIGINS: "https://route.planroute.fi" },
    );
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body.junctions, [[0, 180]]);
    assert.equal(asked.length, 1);
  } finally {
    globalThis.fetch = realFetch;
  }
});
