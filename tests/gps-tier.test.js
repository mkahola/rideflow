import test from "node:test";
import assert from "node:assert/strict";
import { createGpsTier, PROBE_MS, STILL_AFTER_MS } from "../js/gps-tier.js";

// metres between two [lon, lat] points close to each other (flat earth is enough)
const dist = (a, b) =>
  Math.hypot((a[0] - b[0]) * 55000, (a[1] - b[1]) * 111000);
const fix = (speed, lon = 24.9, lat = 60.2, accuracy = 8) => ({
  speed,
  lon,
  lat,
  accuracy,
});

test("throttles after standing still for a while, not before", () => {
  const t = createGpsTier(dist);
  assert.equal(t.onFix(fix(0), 1000), null);
  assert.equal(t.onFix(fix(0.2), 1000 + STILL_AFTER_MS - 1), null);
  assert.equal(t.onFix(fix(0), 1000 + STILL_AFTER_MS), "throttle");
  assert.equal(t.throttled, true);
});

test("a wobble, slow walking or a missing speed never starts the throttle", () => {
  const t = createGpsTier(dist);
  t.onFix(fix(0), 0);
  t.onFix(fix(2), 3000); // between the bands: the clock starts over
  assert.equal(t.onFix(fix(0), 6000), null);
  assert.equal(t.onFix(fix(null), 20000), null, "no speed: not standing");
  assert.equal(t.throttled, false);
});

test("throttled: a speed of riding, or distance moved, lifts it (low-accuracy fixes have no speed)", () => {
  const still = () => {
    const t = createGpsTier(dist);
    t.onFix(fix(0), 0);
    assert.equal(t.onFix(fix(0), STILL_AFTER_MS), "throttle");
    return t;
  };
  let t = still();
  assert.equal(t.onFix(fix(4), 9000), "live");
  assert.equal(t.throttled, false);
  // no speed at all, but 120 m away from where it stood: riding
  t = still();
  assert.equal(t.onFix(fix(null, 24.9, 60.2, 20), 9000), null, "same spot");
  assert.equal(t.onFix(fix(null, 24.9, 60.2011, 20), 10000), "live");
  // a poor fix (accuracy 500 m) 120 m away proves nothing
  t = still();
  assert.equal(t.onFix(fix(null, 24.9, 60.2011, 500), 9000), null);
  // after going live it can throttle again from scratch
  t = still();
  t.onFix(fix(5), 9000);
  assert.equal(t.onFix(fix(0), 20000), null);
  assert.equal(t.onFix(fix(0), 20000 + STILL_AFTER_MS), "throttle");
});

test("the probe interval is a minute", () => {
  assert.equal(PROBE_MS, 60000);
});
