import { test } from "node:test";
import assert from "node:assert/strict";
import worker, { pickTurnLanes } from "../worker/ors-proxy.js";
import {
  approachOnRoute,
  laneLabel,
  laneRowHtml,
  parseTurnLanes,
  recommendedLanes,
} from "../js/lanes.js";
import { buildCumulative } from "../js/nav-core.js";

test("parseTurnLanes: lanes, combined directions, empty lanes", () => {
  assert.deepEqual(parseTurnLanes("left|through|through;right"), [
    ["left"],
    ["through"],
    ["through", "right"],
  ]);
  assert.deepEqual(parseTurnLanes("left||right"), [
    ["left"],
    ["through"],
    ["right"],
  ]);
  assert.deepEqual(parseTurnLanes("none|slight_left;foo"), [
    ["through"],
    ["slight_left"],
  ]);
  assert.deepEqual(parseTurnLanes(null), []);
});

test("recommendedLanes: picks the lanes that serve the turn", () => {
  const lanes = parseTurnLanes("left|through|through;right|right");
  assert.deepEqual(recommendedLanes(lanes, 1), [2, 3]); // right turn
  assert.deepEqual(recommendedLanes(lanes, 0), [0]); // left turn
  assert.deepEqual(recommendedLanes(lanes, 5), [2, 3]); // slight right
  // roundabouts, one lane, all lanes fit, no lane fits: nothing to say
  assert.equal(recommendedLanes(lanes, 7), null);
  assert.equal(recommendedLanes(parseTurnLanes("right"), 1), null);
  assert.equal(recommendedLanes(parseTurnLanes("right|right"), 1), null);
  assert.equal(recommendedLanes(parseTurnLanes("through|through"), 1), null);
  assert.equal(recommendedLanes(parseTurnLanes("left|through"), 1), null);
  // slight turns fall back to through lanes
  assert.deepEqual(recommendedLanes(parseTurnLanes("left|through"), 13), [1]);
});

test("lane row html and label", () => {
  const lanes = parseTurnLanes("left|through;right");
  const html = laneRowHtml(lanes, [1]);
  assert.match(html, /<span class="lane">←<\/span>/);
  assert.match(html, /<span class="lane use">↑→<\/span>/);
  assert.equal(laneLabel(lanes, [1], "en"), "2 lanes, use lane 2");
  assert.equal(laneLabel(lanes, [1], "fi"), "Kaistat 2, käytä kaistaa 2");
});

test("approachOnRoute: a point before the turn and the heading there", () => {
  // due east along 60 N, turn 500 m from the start
  const coords = Array.from({ length: 11 }, (_, i) => [25 + i * 0.0009, 60]);
  const cum = buildCumulative(coords);
  const r = approachOnRoute(coords, cum, 500);
  assert.ok(Math.abs(r.bearing - 90) < 1, `bearing ${r.bearing}`);
  assert.ok(r.at[0] === 60 && r.at[1] > 25.008 && r.at[1] < 25.009);
  assert.equal(approachOnRoute([[25, 60]], [0], 100), null);
});

const way = (id, tags, geometry) => ({ type: "way", id, tags, geometry });
// a road running east along 60 N; we ride east, 10 m north of nothing
const east = [
  { lat: 60, lon: 25.0 },
  { lat: 60, lon: 25.002 },
];
const at = { lat: 60.00002, lon: 25.001 };

test("pickTurnLanes: direction of travel decides which tag applies", () => {
  const twoWay = way(
    1,
    {
      highway: "primary",
      "turn:lanes:forward": "left|right",
      "turn:lanes:backward": "through|through",
    },
    east,
  );
  assert.equal(pickTurnLanes([twoWay], at, 90), "left|right");
  assert.equal(pickTurnLanes([twoWay], at, 270), "through|through");
  const oneWay = way(
    2,
    { highway: "primary", oneway: "yes", "turn:lanes": "left|through" },
    east,
  );
  assert.equal(pickTurnLanes([oneWay], at, 90), "left|through");
  assert.equal(pickTurnLanes([oneWay], at, 270), null); // wrong way
  const reversed = way(
    3,
    { highway: "primary", oneway: "-1", "turn:lanes": "through|right" },
    east,
  );
  assert.equal(pickTurnLanes([reversed], at, 270), "through|right");
  // a crossing road and a far-away road are ignored; no tag: nothing
  const cross = way(4, { highway: "x", "turn:lanes:forward": "a|b" }, [
    { lat: 59.999, lon: 25.001 },
    { lat: 60.001, lon: 25.001 },
  ]);
  assert.equal(pickTurnLanes([cross], at, 90), null);
  assert.equal(pickTurnLanes([], at, 90), null);
  assert.equal(pickTurnLanes([twoWay], { lat: 60.01, lon: 25.001 }, 90), null);
});

test("Worker /lanes: asks Overpass and returns the lanes", async () => {
  let query = "";
  globalThis.fetch = async (url, init) => {
    query = String(init?.body ?? "");
    return new Response(
      JSON.stringify({
        elements: [
          way(
            1,
            { highway: "primary", "turn:lanes:forward": "left|right" },
            east,
          ),
        ],
      }),
      { status: 200 },
    );
  };
  const env = { ALLOWED_ORIGINS: "https://route.example.org" };
  const post = (body) =>
    worker.fetch(
      new Request("https://w.example/lanes", {
        method: "POST",
        headers: {
          Origin: "https://route.example.org",
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      }),
      env,
    );
  const res = await post({ points: [[60.00002, 25.001]], bearing: 90 });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { lanes: "left|right" });
  assert.match(decodeURIComponent(query), /turn:lanes/);
  assert.equal((await post({ points: [[60, 25]] })).status, 400);
});
