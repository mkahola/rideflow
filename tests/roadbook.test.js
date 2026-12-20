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

test("the tracker moves the first line on after each ridden turn and resets the trip", () => {
  const { coords, cumulative, steps } = zigzag();
  const rb = buildRoadbook(steps, coords, cumulative),
    t = createRoadbookTracker(rb),
    ok = (along) => t.update({ along, distance: 3, accuracy: 10 });
  assert.equal(t.next, 1);
  let s = ok(400);
  assert.equal(s.next, 1);
  assert.equal(Math.round(s.tripM), 400);
  assert.ok(Math.abs(s.aheadM - (rb[1].meters - 400)) < 1);
  s = ok(rb[1].meters + 5); // not past it yet
  assert.equal(s.next, 1);
  s = ok(rb[1].meters + 20);
  assert.equal(s.next, 2);
  assert.equal(s.changed, true);
  assert.ok(Math.abs(s.tripM - 20) < 0.01); // reset at the turn
  s = ok(rb[1].meters + 520);
  assert.equal(Math.round(s.tripM), 520);
  assert.equal(s.changed, false);
});

test("a missed turn changes neither the roadbook nor the trip meter", () => {
  const { coords, cumulative, steps } = zigzag();
  const rb = buildRoadbook(steps, coords, cumulative),
    t = createRoadbookTracker(rb);
  t.update({ along: 900, distance: 3 });
  const before = t.tripM;
  // Straight on past the turn: far from the route, flagged off route.
  for (const along of [1000, 1030, 1100]) {
    const s = t.update({ along, distance: 90, accuracy: 10, offRoute: true });
    assert.equal(s.frozen, true);
    assert.equal(s.next, 1);
    assert.equal(s.tripM, before);
  }
  // Far from the route without the off-route flag yet: still frozen.
  const s = t.update({ along: 1200, distance: 80, accuracy: 10 });
  assert.equal(s.frozen, true);
  assert.equal(s.next, 1);
  assert.equal(s.tripM, before);
  // Back on the route: it carries on.
  const back = t.update({ along: 1100, distance: 4, accuracy: 10 });
  assert.equal(back.frozen, false);
  assert.equal(back.next, 2);
});

test("the tracker never runs past the finish", () => {
  const { coords, cumulative, steps } = zigzag();
  const rb = buildRoadbook(steps, coords, cumulative),
    t = createRoadbookTracker(rb);
  const s = t.update({ along: 99999, distance: 1 });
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
  const html = roadbookHtml(rb, 1, "en", 430);
  assert.match(html, /rb-next/);
  assert.match(html, /data-ahead>430 m</);
  assert.equal((html.match(/<li /g) || []).length, 3);
  assert.doesNotMatch(roadbookHtml(rb, 2, "en", 10), /Itätie/);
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
