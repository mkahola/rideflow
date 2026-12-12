import { test } from "node:test";
import assert from "node:assert/strict";
import { isIOS, isStandalone } from "../js/install.js";

test("isIOS recognises iPhone, iPad and iPadOS desktop mode", () => {
  assert.equal(
    isIOS({ userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0)" }),
    true,
  );
  assert.equal(isIOS({ userAgent: "Mozilla/5.0 (iPad; CPU OS 17_0)" }), true);
  assert.equal(
    isIOS({
      userAgent: "Mozilla/5.0 (Macintosh)",
      platform: "MacIntel",
      maxTouchPoints: 5,
    }),
    true,
  );
  assert.equal(
    isIOS({
      userAgent: "Mozilla/5.0 (Macintosh)",
      platform: "MacIntel",
      maxTouchPoints: 0,
    }),
    false,
  );
  assert.equal(isIOS({ userAgent: "Mozilla/5.0 (Linux; Android 14)" }), false);
});

test("isStandalone: installed app display modes", () => {
  const win = (modes, standalone) => ({
    navigator: { standalone },
    matchMedia: (q) => ({ matches: modes.some((m) => q.includes(m)) }),
  });
  assert.equal(isStandalone(win(["fullscreen"])), true);
  assert.equal(isStandalone(win(["standalone"])), true);
  assert.equal(isStandalone(win([], true)), true);
  assert.equal(isStandalone(win([])), false);
});
