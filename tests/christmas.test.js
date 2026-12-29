import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ARROW_SVG,
  SANTA_SVG,
  cursorHtml,
  isChristmasTime,
} from "../js/christmas.js";

test("Christmas time is 24 and 25 December, local time", () => {
  const on = (m, d, h = 12) => isChristmasTime(new Date(2026, m, d, h));
  assert.equal(on(11, 23, 23), false, "23.12. 23:00");
  assert.equal(on(11, 24, 0), true, "24.12. from midnight");
  assert.equal(on(11, 24), true);
  assert.equal(on(11, 25, 23), true, "25.12. until midnight");
  assert.equal(on(11, 26, 0), false);
  assert.equal(on(10, 24), false, "24.11.");
  assert.equal(on(0, 24), false, "24.1.");
  assert.equal(isChristmasTime(new Date(2026, 5, 1), true), true, "?santa");
});

test("the cursor is Santa's sleigh at Christmas, the blue arrow otherwise", () => {
  assert.match(cursorHtml(true), /class="location-arrow santa"/);
  assert.ok(cursorHtml(true).includes(SANTA_SVG));
  assert.ok(cursorHtml(false).includes(ARROW_SVG));
  assert.doesNotMatch(cursorHtml(false), /santa/);
  // four reindeer, the first with a red nose
  assert.equal((SANTA_SVG.match(/class="deer"/g) || []).length, 4);
  assert.equal((SANTA_SVG.match(/#ff2a2a/g) || []).length, 1);
});
