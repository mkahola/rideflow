import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../worker/ors-proxy.js";

const ORIGIN = "https://route.example.org";
const env = (extra = {}) => ({
  ALLOWED_ORIGINS: `${ORIGIN},http://localhost:8080`,
  ORS_API_KEY: "ors-secret",
  NLS_API_KEY: "nls-secret-key",
  ...extra,
});
const tileReq = (path, origin = ORIGIN) =>
  new Request(`https://proxy.example.workers.dev${path}`, {
    headers: origin ? { Origin: origin } : {},
  });

function stubFetch(handler) {
  const calls = [];
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input.url ?? input));
    calls.push({ url, init });
    return handler(url, init);
  };
  return calls;
}
const png = (status = 200) =>
  new Response(new Uint8Array([137, 80, 78, 71]), {
    status,
    headers: {
      "Content-Type": "image/png",
      "Set-Cookie": "session=leak",
      "X-Upstream-Secret": "leak",
    },
  });

test("tile: key is added server side, WMTS row/col order, only safe headers returned", async () => {
  const calls = stubFetch(() => png());
  const res = await worker.fetch(tileReq("/tiles/14/9302/4738.png"), env());
  assert.equal(res.status, 200);
  assert.equal(calls.length, 1);
  const u = calls[0].url;
  assert.equal(u.hostname, "avoin-karttakuva.maanmittauslaitos.fi");
  // {z}/{y}/{x}: the row (y) comes before the column (x).
  assert.equal(
    u.pathname,
    "/avoin/wmts/1.0.0/maastokartta/default/WGS84_Pseudo-Mercator/14/4738/9302.png",
  );
  assert.equal(u.searchParams.get("api-key"), "nls-secret-key");
  assert.equal(res.headers.get("Content-Type"), "image/png");
  assert.equal(res.headers.get("Access-Control-Allow-Origin"), ORIGIN);
  assert.match(res.headers.get("Cache-Control"), /max-age=86400/);
  assert.equal(res.headers.get("Set-Cookie"), null);
  assert.equal(res.headers.get("X-Upstream-Secret"), null);
  const everything = JSON.stringify([...res.headers.entries()]);
  assert.ok(!everything.includes("nls-secret-key"), "key never in response");
});

test("tile: layer can be changed with NLS_LAYER, and a bad value is rejected", async () => {
  const calls = stubFetch(() => png());
  await worker.fetch(
    tileReq("/tiles/10/1/1.png"),
    env({ NLS_LAYER: "taustakartta" }),
  );
  assert.match(calls[0].url.pathname, /\/taustakartta\/default\//);
  const bad = await worker.fetch(
    tileReq("/tiles/10/1/1.png"),
    env({ NLS_LAYER: "../x" }),
  );
  assert.equal(bad.status, 500);
  assert.equal(calls.length, 1, "no upstream call for a bad layer");
});

test("tile: unknown origin and missing Origin are refused", async () => {
  const calls = stubFetch(() => png());
  const evil = await worker.fetch(
    tileReq("/tiles/10/1/1.png", "https://evil.example"),
    env(),
  );
  assert.equal(evil.status, 403);
  const none = await worker.fetch(tileReq("/tiles/10/1/1.png", null), env());
  assert.equal(none.status, 403);
  assert.equal(calls.length, 0);
});

test("tile: invalid or out-of-range coordinates never reach the upstream", async () => {
  const calls = stubFetch(() => png());
  const notFound = [
    "/tiles/17/1/1.png", // beyond the open service's max zoom
    "/tiles/3/8/0.png", // x out of range for z=3
    "/tiles/3/0/8.png", // y out of range
    "/tiles/a/b/c.png", // not numbers
    "/tiles/10/1/1.jpg", // wrong extension
    "/tiles/10/1/1.png/extra", // extra path
    "/tiles/10/-1/1.png", // negative
  ];
  for (const p of notFound) {
    const res = await worker.fetch(tileReq(p), env());
    assert.equal(res.status, 404, p);
  }
  assert.equal(calls.length, 0, "nothing forwarded");
});

test("tile: a caller-supplied api-key query parameter is ignored", async () => {
  const calls = stubFetch(() => png());
  await worker.fetch(tileReq("/tiles/10/1/1.png?api-key=evil&x=1"), env());
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url.searchParams.get("api-key"), "nls-secret-key");
  assert.equal(calls[0].url.searchParams.get("x"), null);
});

test("tile: not configured -> 503 without calling upstream", async () => {
  const calls = stubFetch(() => png());
  const res = await worker.fetch(
    tileReq("/tiles/10/1/1.png"),
    env({ NLS_API_KEY: "" }),
  );
  assert.equal(res.status, 503);
  assert.equal(calls.length, 0);
});

test("tile: upstream errors are passed on but never cached", async () => {
  stubFetch(() => new Response("busy", { status: 503 }));
  const res = await worker.fetch(tileReq("/tiles/10/1/1.png"), env());
  assert.equal(res.status, 503);
  assert.equal(res.headers.get("Cache-Control"), "no-store");
});

test("tile requests skip the rate limiter, other routes use it", async () => {
  let limited = 0;
  const limiter = { limit: async () => (limited++, { success: false }) };
  stubFetch(() => png());
  const tile = await worker.fetch(
    tileReq("/tiles/10/1/1.png"),
    env({ RATE_LIMITER: limiter }),
  );
  assert.equal(tile.status, 200);
  assert.equal(limited, 0);
  const geo = await worker.fetch(
    tileReq("/geocode/search?text=x"),
    env({ RATE_LIMITER: limiter }),
  );
  assert.equal(geo.status, 429);
  assert.equal(limited, 1);
});

test("existing routes still work: unknown path 404, directions validated", async () => {
  stubFetch(() => new Response("{}", { status: 200 }));
  const nf = await worker.fetch(tileReq("/nope"), env());
  assert.equal(nf.status, 404);
  const bad = await worker.fetch(
    new Request("https://p.example/v2/directions/driving-car/geojson", {
      method: "POST",
      headers: { Origin: ORIGIN },
      body: JSON.stringify({ coordinates: [[1, 2]] }),
    }),
    env(),
  );
  assert.equal(bad.status, 400);
});
