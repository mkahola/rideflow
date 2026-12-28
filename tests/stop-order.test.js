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
