import test from "node:test";
import assert from "node:assert/strict";
import { timedFetch } from "../js/net.js";

test("timedFetch gives up on a request that never answers", async () => {
  const real = globalThis.fetch;
  globalThis.fetch = (url, init) =>
    new Promise((_, reject) =>
      init.signal.addEventListener("abort", () => reject(init.signal.reason)),
    );
  const keepAlive = setInterval(() => {}, 10); // AbortSignal.timeout is unref'd
  try {
    await assert.rejects(timedFetch("https://x.test/", {}, 30));
  } finally {
    clearInterval(keepAlive);
    globalThis.fetch = real;
  }
});
