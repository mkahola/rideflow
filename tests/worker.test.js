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

test("tile: upstream errors are explained, never cached, and never leak the key", async () => {
  stubFetch(
    () => new Response("denied api-key=SECRETKEY here", { status: 403 }),
  );
  const res = await worker.fetch(tileReq("/tiles/10/1/1.png"), env());
  assert.equal(res.status, 502);
  assert.equal(res.headers.get("Cache-Control"), "no-store");
  const body = await res.text();
  assert.match(body, /NLS answered 403 for layer \\"maastokartta\\"/);
  assert.ok(!body.includes("SECRETKEY"));
  assert.equal(res.headers.get("Access-Control-Allow-Origin"), ORIGIN);
});

test("tile: an unreachable NLS service gives a readable 502, not a crash", async () => {
  stubFetch(() => {
    throw new TypeError("connection refused");
  });
  const res = await worker.fetch(tileReq("/tiles/10/1/1.png"), env());
  assert.equal(res.status, 502);
  assert.match(await res.text(), /Could not reach the NLS tile service/);
});

test("tile: a bad NLS_LAYER value names the problem", async () => {
  stubFetch(() => png());
  const res = await worker.fetch(
    tileReq("/tiles/10/1/1.png"),
    env({ NLS_LAYER: '"maastokartta"' }),
  );
  assert.equal(res.status, 500);
  assert.match(await res.text(), /NLS_LAYER/);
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

test("routing and place search use the HeiGIT hosts (the old ORS host answers 410)", async () => {
  const urls = [];
  stubFetch((u) => (urls.push(String(u)), new Response("{}", { status: 200 })));
  await worker.fetch(tileReq("/geocode/search?text=Lasihytti&size=3"), env());
  await worker.fetch(tileReq("/geocode/autocomplete?text=Pest"), env());
  await worker.fetch(
    new Request("https://w.example/v2/directions/driving-car/geojson", {
      method: "POST",
      headers: { Origin: ORIGIN },
      body: JSON.stringify({
        coordinates: [
          [24, 60],
          [24.1, 60.1],
        ],
      }),
    }),
    env(),
  );
  assert.match(urls[0], /^https:\/\/api\.heigit\.org\/pelias\/v1\/search\?/);
  assert.match(urls[0], /text=Lasihytti/);
  assert.match(
    urls[1],
    /^https:\/\/api\.heigit\.org\/pelias\/v1\/autocomplete\?/,
  );
  assert.equal(
    urls[2],
    "https://api.heigit.org/openrouteservice/v2/directions/driving-car/geojson",
  );
  assert.ok(urls.every((u) => !u.includes("api.openrouteservice.org")));
});

const speedReq = (body, origin = ORIGIN) =>
  new Request("https://w.example/maxspeed", {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
const overpassJson = (elements) =>
  new Response(JSON.stringify({ elements }), { status: 200 });

test("maxspeed: queries Overpass around the points and returns compact ways", async () => {
  let seen;
  stubFetch((u, init) => {
    seen = { u: String(u), body: String(init.body) };
    return overpassJson([
      {
        type: "way",
        tags: { highway: "residential", maxspeed: "30" },
        geometry: [
          { lat: 60.2000001, lon: 24.9 },
          { lat: 60.201, lon: 24.9 },
        ],
      },
      { type: "way", tags: { highway: "x" }, geometry: [] },
      { type: "node", tags: { maxspeed: "50" } },
    ]);
  });
  const res = await worker.fetch(
    speedReq({
      points: [
        [60.2, 24.9],
        [60.21, 24.9],
      ],
    }),
    env(),
  );
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    ways: [
      {
        s: "30",
        g: [
          [60.2, 24.9],
          [60.201, 24.9],
        ],
      },
    ],
  });
  assert.equal(seen.u, "https://overpass-api.de/api/interpreter");
  assert.ok(
    decodeURIComponent(seen.body).includes(
      "around:25,60.20000,24.90000,60.21000,24.90000",
    ),
  );
});

test("maxspeed: validates input and origin, reports Overpass failures", async () => {
  stubFetch(() => overpassJson([]));
  for (const bad of [
    {},
    { points: [] },
    {
      points: [
        [100, 24],
        [60, 24],
      ],
    },
    {
      points: [
        ["a", 1],
        [2, 3],
      ],
    },
    { points: Array(61).fill([60, 24]) },
  ]) {
    assert.equal((await worker.fetch(speedReq(bad), env())).status, 400);
  }
  assert.equal(
    (
      await worker.fetch(
        speedReq(
          {
            points: [
              [60, 24],
              [60.1, 24],
            ],
          },
          "https://evil.example",
        ),
        env(),
      )
    ).status,
    403,
  );
  stubFetch(() => new Response("busy", { status: 429 }));
  const res = await worker.fetch(
    speedReq({
      points: [
        [60, 24],
        [60.1, 24],
      ],
    }),
    env(),
  );
  assert.equal(res.status, 502);
  assert.match(await res.text(), /Overpass failed\. .* answered 429/);
});

test("maxspeed: falls back to another Overpass server and reads zone:maxspeed", async () => {
  const hosts = [];
  stubFetch((u) => {
    hosts.push(new URL(String(u)).host);
    if (hosts.length === 1)
      return new Response("rate_limited", { status: 429 });
    return overpassJson([
      {
        type: "way",
        tags: { highway: "residential", "zone:maxspeed": "FI:30" },
        geometry: [
          { lat: 60.2, lon: 24.9 },
          { lat: 60.201, lon: 24.9 },
        ],
      },
    ]);
  });
  const res = await worker.fetch(
    speedReq({
      points: [
        [60.2, 24.9],
        [60.21, 24.9],
      ],
    }),
    env(),
  );
  assert.equal(res.status, 200);
  assert.equal((await res.json()).ways[0].s, "FI:30");
  assert.deepEqual(hosts, ["overpass-api.de", "overpass.kumi.systems"]);
});

test("maxspeed: when every Overpass server fails the error says which and why", async () => {
  stubFetch(() => new Response("too busy", { status: 504 }));
  const res = await worker.fetch(
    speedReq({
      points: [
        [60.2, 24.9],
        [60.21, 24.9],
      ],
    }),
    env(),
  );
  assert.equal(res.status, 502);
  assert.match(
    await res.text(),
    /Overpass failed\. maps\.mail\.ru answered 504: too busy/,
  );
});

test("maxspeed: a 200 answer that is not JSON, or only a remark, moves on to the next server", async () => {
  const hosts = [];
  stubFetch((u) => {
    hosts.push(new URL(String(u)).host);
    if (hosts.length === 1)
      return new Response("<html><body>Too many requests</body></html>", {
        status: 200,
      });
    if (hosts.length === 2)
      return new Response(
        JSON.stringify({
          remark: "runtime error: Query timed out",
          elements: [],
        }),
        { status: 200 },
      );
    return overpassJson([
      {
        type: "way",
        tags: { maxspeed: "60" },
        geometry: [
          { lat: 60.2, lon: 24.9 },
          { lat: 60.201, lon: 24.9 },
        ],
      },
    ]);
  });
  const res = await worker.fetch(
    speedReq({
      points: [
        [60.2, 24.9],
        [60.21, 24.9],
      ],
    }),
    env(),
  );
  assert.equal(res.status, 200);
  assert.equal((await res.json()).ways[0].s, "60");
  assert.equal(hosts.length, 3);
});

test("maxspeed: when all servers send garbage the message shows what they sent", async () => {
  stubFetch(
    () =>
      new Response("<html><body>Please slow down</body></html>", {
        status: 200,
      }),
  );
  const res = await worker.fetch(
    speedReq({
      points: [
        [60.2, 24.9],
        [60.21, 24.9],
      ],
    }),
    env(),
  );
  assert.equal(res.status, 502);
  assert.match(await res.text(), /sent invalid data: Please slow down/);
});

const camReq = (body) =>
  new Request("https://w.example/cameras", {
    method: "POST",
    headers: { Origin: ORIGIN, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

test("cameras: asks Overpass for speed cameras near the points; one point is enough", async () => {
  let seen;
  stubFetch((u, init) => {
    seen = decodeURIComponent(String(init.body));
    return overpassJson([
      {
        type: "node",
        id: 5,
        lat: 60.2000001,
        lon: 24.9,
        tags: { highway: "speed_camera", maxspeed: "80", direction: "NE" },
      },
      { type: "node", id: 5, lat: 60.2, lon: 24.9, tags: {} },
      {
        type: "node",
        id: 6,
        lat: 60.21,
        lon: 24.91,
        tags: { enforcement: "maxspeed" },
      },
      { type: "way", id: 9, tags: {} },
    ]);
  });
  const res = await worker.fetch(camReq({ points: [[60.2, 24.9]] }), env());
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    radius: 40,
    cameras: [
      { id: 5, lat: 60.2, lon: 24.9, maxspeed: "80", direction: 45 },
      { id: 6, lat: 60.21, lon: 24.91, maxspeed: "", direction: null },
    ],
  });
  assert.match(
    seen,
    /node\["highway"="speed_camera"\]\(around:40,60\.20000,24\.90000\)/,
  );
  assert.match(seen, /node\["enforcement"="maxspeed"\]/);
});

test("cameras: a wider search radius is honoured (and echoed), capped at 5 km", async () => {
  const seen = [];
  stubFetch((u, init) => {
    seen.push(decodeURIComponent(String(init.body)));
    return overpassJson([
      {
        type: "node",
        id: 7,
        lat: 60.2,
        lon: 24.9,
        tags: { highway: "speed_camera", "camera:direction": "275" },
      },
    ]);
  });
  const a = await worker.fetch(
    camReq({ points: [[60.2, 24.9]], radius: 3000 }),
    env(),
  );
  const body = await a.json();
  assert.equal(body.radius, 3000);
  assert.equal(body.cameras[0].direction, 275);
  assert.match(seen[0], /around:3000,/);
  const b = await worker.fetch(
    camReq({ points: [[60.2, 24.9]], radius: 99999 }),
    env(),
  );
  assert.equal((await b.json()).radius, 5000);
});

test("cameras: bad input is 400, Overpass trouble is 502 with the reason", async () => {
  stubFetch(() => overpassJson([]));
  assert.equal((await worker.fetch(camReq({ points: [] }), env())).status, 400);
  stubFetch(() => new Response("busy", { status: 429 }));
  const res = await worker.fetch(camReq({ points: [[60, 24]] }), env());
  assert.equal(res.status, 502);
  assert.match(
    (await res.json()).error.message,
    /Overpass failed\. .* answered 429/,
  );
});
