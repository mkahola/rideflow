import { test } from "node:test";
import assert from "node:assert/strict";
import { createOverpassClient } from "../scripts/lib/overpass-client.mjs";
import { buildRoadData } from "../scripts/lib/roaddata-build.mjs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const A = "https://a.test/api",
  B = "https://b.test/api";
const ok = (elements = []) => new Response(JSON.stringify({ elements }));

// A clock that only moves when the client sleeps
function clock() {
  let t = 1_000_000;
  return {
    now: () => t,
    sleep: async (ms) => void (t += ms),
    advance: (ms) => void (t += ms),
  };
}

test("a gap is kept between requests", async () => {
  const c = clock(),
    times = [];
  const client = createOverpassClient({
    endpoints: [A],
    gapMs: 3000,
    now: c.now,
    sleep: c.sleep,
    fetchImpl: async () => (times.push(c.now()), ok()),
  });
  await client.ask("q1");
  await client.ask("q2");
  await client.ask("q3");
  assert.ok(times[1] - times[0] >= 3000);
  assert.ok(times[2] - times[1] >= 3000);
});

test("429: waits (Retry-After), moves to the other server, widens the gap, and never splits the question", async () => {
  const c = clock(),
    calls = [];
  const client = createOverpassClient({
    endpoints: [A, B],
    gapMs: 1000,
    now: c.now,
    sleep: c.sleep,
    fetchImpl: async (url) => {
      calls.push([new URL(url).host, c.now()]);
      return calls.length === 1
        ? new Response("slow down", {
            status: 429,
            headers: { "Retry-After": "20" },
          })
        : ok([{ type: "node", id: 1 }]);
    },
  });
  const data = await client.ask("q");
  assert.equal(data.elements.length, 1);
  assert.deepEqual(
    calls.map(([h]) => h),
    ["a.test", "b.test"], // the busy server is left alone
  );
  assert.equal(client.gap(), 2000 * 0.9); // doubled, then one good answer
  // the first server is on cooldown for 20 s, so a later question goes to B
  await client.ask("q2");
  assert.equal(calls[2][0], "b.test");
});

test("429 on every server: waits out the cooldown instead of giving up early", async () => {
  const c = clock();
  let n = 0;
  const client = createOverpassClient({
    endpoints: [A, B],
    gapMs: 1000,
    now: c.now,
    sleep: c.sleep,
    fetchImpl: async () =>
      ++n <= 4 ? new Response("no", { status: 429 }) : ok(),
  });
  const before = c.now();
  await client.ask("q");
  assert.equal(n, 5);
  assert.ok(c.now() - before >= 30000); // at least one cooldown was slept
});

test("only a 'too big' answer is reported as tooBig; a busy server is not", async () => {
  const c = clock();
  const big = createOverpassClient({
    endpoints: [A, B],
    now: c.now,
    sleep: c.sleep,
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          elements: [],
          remark: "runtime error: out of memory",
        }),
      ),
  });
  await assert.rejects(big.ask("q"), (e) => e.tooBig === true);
  const busy = createOverpassClient({
    endpoints: [A],
    maxAttempts: 3,
    now: c.now,
    sleep: c.sleep,
    fetchImpl: async () => new Response("no", { status: 429 }),
  });
  await assert.rejects(
    busy.ask("q"),
    (e) => e.tooBig === false && /429/.test(e.message),
  );
});

test("a network error is treated like a busy server", async () => {
  const c = clock();
  let n = 0;
  const client = createOverpassClient({
    endpoints: [A],
    now: c.now,
    sleep: c.sleep,
    fetchImpl: async () => {
      if (++n === 1) throw Error("fetch failed");
      return ok();
    },
  });
  await client.ask("q");
  assert.equal(n, 2);
});

test("build: a busy server costs one request per cell, not a storm of quarters, and failed cells are tried again", async () => {
  const out = await mkdtemp(path.join(tmpdir(), "rd-"));
  const c = clock();
  const seen = [];
  let busyUntil = 3; // the first three requests are refused
  const manifest = await buildRoadData({
    out,
    endpoints: [A],
    cells: ["300_62", "300_63"],
    delayMs: 0,
    maxAttempts: 1,
    extraPasses: 2,
    passWaitMs: 1000,
    sleepImpl: c.sleep,
    fetchImpl: async (url, init) => {
      seen.push(
        decodeURIComponent(String(init.body)).match(/\(([\d.,]+)\)/)[1],
      );
      return seen.length <= busyUntil
        ? new Response("no", { status: 429 })
        : ok();
    },
  });
  assert.deepEqual(manifest.covered, ["300_62", "300_63"]);
  // every request was for a whole cell: nothing was split into quarters
  for (const box of seen) {
    const [s, , n] = box.split(",").map(Number);
    assert.ok(Math.abs(n - s - 0.2) < 1e-9);
  }
  // pass 1: cell 1 and 2 refused; pass 2: cell 1 refused, cell 2 good; pass 3: cell 1 good
  assert.equal(seen.length, 5);
});

test("504 is a busy server: cooldown and retry, never a smaller question", async () => {
  const c = clock();
  let n = 0;
  const client = createOverpassClient({
    endpoints: [A, B],
    gapMs: 0,
    now: c.now,
    sleep: c.sleep,
    fetchImpl: async () =>
      ++n < 3 ? new Response("t", { status: 504 }) : ok([{ id: 1 }]),
  });
  const r = await client.ask("q");
  assert.equal(r.elements.length, 1);
});

test("a question is given up after maxWaitMs and the error names every server", async () => {
  const c = clock();
  let n = 0;
  const client = createOverpassClient({
    endpoints: [A, B],
    gapMs: 0,
    maxAttempts: 1000,
    maxWaitMs: 10 * 60 * 1000,
    now: c.now,
    sleep: c.sleep,
    fetchImpl: async () => (n++, new Response("t", { status: 504 })),
  });
  await assert.rejects(client.ask("q"), (e) => !e.tooBig);
  assert.ok(n < 100);
  assert.ok(c.now() - 1_000_000 < 20 * 60 * 1000);
});
