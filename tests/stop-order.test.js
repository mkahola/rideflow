import test from "node:test";
import assert from "node:assert/strict";
import { dropIndex, moveStopTo } from "../js/stop-order.js";

const list = ["start", "a", "b", "c"];

test("moveStopTo: stops move after the start, the start never moves", () => {
  assert.deepEqual(moveStopTo(list, 3, 1), ["start", "c", "a", "b"]);
  assert.deepEqual(moveStopTo(list, 1, 3), ["start", "b", "c", "a"]);
  assert.equal(moveStopTo(list, 0, 2), null, "the start stays");
  assert.equal(moveStopTo(list, 2, 0), null, "nothing goes before the start");
  assert.equal(moveStopTo(list, 2, 2), null);
  assert.equal(moveStopTo(list, 1, 9), null);
  assert.deepEqual(list, ["start", "a", "b", "c"], "input is not changed");
});

test("dropIndex: from the pointer to a place after the start", () => {
  // rows without the dragged one: start, a, c at 20, 70, 120
  const mids = [20, 70, 120];
  assert.equal(dropIndex(mids, 0), 1, "above the start still lands after it");
  assert.equal(dropIndex(mids, 60), 1);
  assert.equal(dropIndex(mids, 100), 2);
  assert.equal(dropIndex(mids, 500), 3);
});

import {
  insertPosition,
  insertStopAt,
  legEnds,
  nearestIndex,
} from "../js/stop-order.js";

// A straight route west to east, one vertex per 0.01°.
const line = Array.from({ length: 31 }, (_, i) => [24 + i * 0.01, 60]);

test("nearestIndex finds the closest route vertex", () => {
  assert.equal(nearestIndex(line, 60.001, 24.1), 10);
  assert.equal(nearestIndex(line, 60, 23), 0);
  assert.equal(nearestIndex(line, 60, 25), 30);
  assert.equal(nearestIndex(line, 60, 24.0, 5), 5, "search can start later");
});

test("legEnds uses router segments, else nearest vertices in order", () => {
  const stops = [
    { lat: 60, lon: 24 },
    { lat: 60, lon: 24.1 },
    { lat: 60, lon: 24.3 },
  ];
  const seg = (end) => ({
    steps: [{ way_points: [0, 3] }, { way_points: [3, end] }],
  });
  assert.deepEqual(legEnds(line, stops, [seg(10), seg(30)]), [10, 30]);
  assert.deepEqual(legEnds(line, stops, null), [10, 30]);
  assert.deepEqual(
    legEnds(line, stops, [seg(10)]),
    [10, 30],
    "mismatch falls back",
  );
});

test("insertPosition: between the two stops of the grabbed leg", () => {
  const ends = [10, 20, 30];
  assert.equal(insertPosition(ends, 4), 1, "first leg -> after the start");
  assert.equal(insertPosition(ends, 10), 1);
  assert.equal(insertPosition(ends, 11), 2);
  assert.equal(insertPosition(ends, 25), 3, "last leg -> before the end");
  assert.equal(insertPosition(ends, 99), 3, "never after the destination");
  assert.equal(insertPosition([5], 0), 1);
});

test("insertStopAt never goes before the start and keeps the input", () => {
  const s = ["start", "a", "end"];
  assert.deepEqual(insertStopAt(s, 1, "x"), ["start", "x", "a", "end"]);
  assert.deepEqual(insertStopAt(s, 0, "x"), ["start", "x", "a", "end"]);
  assert.deepEqual(s, ["start", "a", "end"]);
});
