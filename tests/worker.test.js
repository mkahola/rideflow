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
    radius: 25,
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

test("maxspeed: a wide radius is passed on, capped and echoed", async () => {
  let body = "";
  globalThis.fetch = async (u, init) => {
    body = decodeURIComponent(init.body);
    return new Response(JSON.stringify({ elements: [] }));
  };
  const res = await worker.fetch(
    speedReq({ points: [[60.2, 24.9]], radius: 99999 }),
    env(),
  );
  assert.equal((await res.json()).radius, 3000);
  // widened by the most the snapping to the 0.005° grid can move the centre
  assert.ok(body.includes("around:3394,60.20000,24.90000"));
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
  assert.match(seen[0], /around:3788,/);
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

// ---- Group ride -------------------------------------------------------------
import {
  GroupStore,
  GroupRoom,
  GROUP_MAX_RIDERS,
  GROUP_STALE_MS,
  GROUP_LEAVE_GRACE_MS,
  cleanNick,
} from "../worker/ors-proxy.js";

test("group store: keeps the latest position per rider, rejects bad input, prunes, caps size", () => {
  const st = new GroupStore();
  const base = { rider: "rider-0001", nick: "Mika", group: "ride-1" };
  assert.equal(st.update({ ...base, lat: 91, lon: 0 }), null, "latitude range");
  assert.equal(st.update({ ...base, lat: NaN, lon: 0 }), null);
  const rec = st.update({ ...base, lat: 60.1699123456, lon: 24.9384 }, 1000);
  assert.deepEqual(rec, { ...base, lat: 60.169912, lon: 24.9384, ts: 1000 });
  st.update({ ...base, lat: 61, lon: 25 }, 2000);
  assert.equal(st.riders.size, 1);
  assert.equal(
    st.snapshot("rider-0001").length,
    0,
    "own record is not pushed back",
  );
  assert.equal(st.snapshot("other-0002").length, 1);
  assert.deepEqual(st.prune(2000 + GROUP_STALE_MS + 1), ["rider-0001"]);
  for (let i = 0; i < GROUP_MAX_RIDERS; i++)
    assert.ok(
      st.update({
        rider: `rider-${1000 + i}`,
        nick: "x",
        group: "g",
        lat: 1,
        lon: 1,
      }),
    );
  assert.equal(
    st.update({ rider: "late-rider-1", nick: "x", group: "g", lat: 1, lon: 1 }),
    null,
    "full",
  );
  assert.ok(
    st.update({ rider: "rider-1000", nick: "x", group: "g", lat: 2, lon: 2 }),
    "existing rider still updates",
  );
});

test("cleanNick strips markup and limits the length", () => {
  assert.equal(cleanNick('  <b>Ma"ka</b>  '), "bMaka/b");
  assert.equal(cleanNick("x".repeat(50)).length, 20);
  assert.equal(cleanNick(null), "");
});

function fakeRoom() {
  const storage = new Map();
  const sockets = [];
  const state = {
    alarm: 0,
    storage: {
      async list({ prefix = "" } = {}) {
        return new Map([...storage].filter(([k]) => k.startsWith(prefix)));
      },
      async setAlarm(t) {
        state.alarm = t;
      },
      async put(k, v) {
        storage.set(k, v);
      },
      async delete(k) {
        storage.delete(k);
      },
    },
    blockConcurrencyWhile: (f) => f(),
    getWebSockets: () => sockets,
    acceptWebSocket: (ws) => sockets.push(ws),
  };
  globalThis.WebSocketPair = class {
    constructor() {
      const mk = () => ({
        sent: [],
        att: null,
        send(m) {
          if (typeof m === "string") this.sent.push(JSON.parse(m));
          else (this.audio ??= []).push(new Uint8Array(m));
        },
        serializeAttachment(a) {
          this.att = a;
        },
        deserializeAttachment() {
          return this.att;
        },
        close() {},
      });
      this[0] = mk();
      this[1] = mk();
    }
  };
  const OrigResponse = Response;
  return { room: new GroupRoom(state), sockets, storage, state, OrigResponse };
}

test("group room: new rider is pushed all riders, then live updates; bye removes", async () => {
  const { room, sockets, storage } = fakeRoom();
  // Response with status 101 is not constructible in node: wrap it.
  const R = globalThis.Response;
  globalThis.Response = class extends R {
    constructor(body, init) {
      if (init?.status === 101) {
        super(null, { status: 200 });
        Object.defineProperty(this, "status", { value: 101 });
        this.webSocket = init.webSocket;
      } else super(body, init);
    }
  };
  try {
    const connect = (rider, nick) =>
      room.fetch(
        new Request(`https://x/group/ride-1/ws?rider=${rider}&nick=${nick}`, {
          headers: { Upgrade: "websocket" },
        }),
      );
    assert.equal(
      (await room.fetch(new Request("https://x/group/ride-1/ws"))).status,
      426,
    );
    assert.equal(
      (
        await room.fetch(
          new Request("https://x/group/ride-1/ws?rider=short&nick=a", {
            headers: { Upgrade: "websocket" },
          }),
        )
      ).status,
      400,
    );
    await connect("rider-aaaa", "Anna");
    const [a] = sockets;
    assert.deepEqual(a.sent[0], { t: "snapshot", riders: [] });
    await room.webSocketMessage(
      a,
      JSON.stringify({ t: "pos", lat: 60.2, lon: 24.9 }),
    );
    assert.ok(storage.has("r:rider-aaaa"), "persisted");
    await connect("rider-bbbb", "Ben");
    const b = sockets[1];
    assert.equal(b.sent[0].riders.length, 1);
    assert.equal(b.sent[0].riders[0].nick, "Anna");
    assert.equal(b.sent[0].riders[0].group, "ride-1");
    await room.webSocketMessage(
      b,
      JSON.stringify({ t: "pos", lat: 60.3, lon: 25 }),
    );
    assert.equal(a.sent.at(-1).t, "pos");
    assert.equal(a.sent.at(-1).nick, "Ben");
    assert.equal(b.sent.length, 1, "no echo to the sender");
    await room.webSocketMessage(b, "not json");
    await room.webSocketMessage(
      b,
      JSON.stringify({ t: "pos", lat: 999, lon: 0 }),
    );
    assert.equal(a.sent.length, 2, "invalid positions are not broadcast");
    await room.webSocketMessage(b, JSON.stringify({ t: "bye" }));
    assert.deepEqual(a.sent.at(-1), { t: "left", rider: "rider-bbbb" });
    assert.ok(!storage.has("r:rider-bbbb"));
  } finally {
    globalThis.Response = R;
  }
});

test("group room: a closed app leaves after the grace time, a quick reconnect does not", async () => {
  const { room, sockets, storage, state } = fakeRoom();
  const R = globalThis.Response;
  globalThis.Response = class extends R {
    constructor(body, init) {
      if (init?.status === 101) {
        super(null, { status: 200 });
        Object.defineProperty(this, "status", { value: 101 });
      } else super(body, init);
    }
  };
  const realNow = Date.now;
  let t = 1_000_000;
  Date.now = () => t;
  try {
    const connect = (rider, nick) =>
      room.fetch(
        new Request(`https://x/group/ride-1/ws?rider=${rider}&nick=${nick}`, {
          headers: { Upgrade: "websocket" },
        }),
      );
    await connect("rider-aaaa", "Anna");
    await connect("rider-bbbb", "Ben");
    const [a, b] = sockets;
    await room.webSocketMessage(
      a,
      JSON.stringify({ t: "pos", lat: 60, lon: 24 }),
    );
    // Anna closes the app: still there during the grace time
    a.readyState = 3;
    await room.webSocketClose(a, 1001);
    assert.equal(state.alarm, t + GROUP_LEAVE_GRACE_MS);
    t += 5000;
    await room.alarm();
    assert.ok(storage.has("r:rider-aaaa"), "still in the group");
    assert.equal(
      state.alarm,
      1_000_000 + GROUP_LEAVE_GRACE_MS,
      "alarm kept for later",
    );
    // after the grace time she is removed and the others are told
    t += GROUP_LEAVE_GRACE_MS;
    await room.alarm();
    assert.ok(!storage.has("r:rider-aaaa"));
    assert.deepEqual(b.sent.at(-1), { t: "left", rider: "rider-aaaa" });
    // Ben drops, but reconnects within the grace time
    await room.webSocketMessage(
      b,
      JSON.stringify({ t: "pos", lat: 61, lon: 25 }),
    );
    b.readyState = 3;
    await room.webSocketClose(b, 1006);
    await connect("rider-bbbb", "Ben");
    t += GROUP_LEAVE_GRACE_MS + 1;
    await room.alarm();
    assert.ok(storage.has("r:rider-bbbb"), "reconnected rider stays");
    assert.ok(
      ![...storage.keys()].some((k) => k.startsWith("d:")),
      "nothing pending",
    );
  } finally {
    Date.now = realNow;
    globalThis.Response = R;
  }
});

test("worker routes /group/<id>/ws to the group's Durable Object, origin and id checked", async () => {
  const seen = [];
  const GROUPS = {
    idFromName: (n) => `id:${n}`,
    get: (id) => ({
      fetch: async (req) => {
        seen.push([id, new URL(req.url).search]);
        return new Response("ok");
      },
    }),
  };
  const ws = (path, headers = { Origin: ORIGIN, Upgrade: "websocket" }) =>
    worker.fetch(
      new Request(`https://proxy.example.workers.dev${path}`, { headers }),
      env({ GROUPS }),
    );
  assert.equal((await ws("/group/ride-1/ws?rider=r&nick=n")).status, 200);
  assert.deepEqual(seen, [["id:ride-1", "?rider=r&nick=n"]]);
  assert.equal(
    (
      await ws("/group/ride-1/ws", {
        Upgrade: "websocket",
        Origin: "https://evil.example",
      })
    ).status,
    403,
  );
  assert.equal((await ws("/group/A/ws")).status, 400, "bad group id");
  assert.equal(
    (await ws("/group/ride-1/ws", { Origin: ORIGIN })).status,
    426,
    "not a websocket",
  );
  const none = await worker.fetch(
    new Request("https://p.example.workers.dev/group/ride-1/ws", {
      headers: { Origin: ORIGIN, Upgrade: "websocket" },
    }),
    env(),
  );
  assert.equal(none.status, 503, "binding missing");
});

// ---- Intercom ---------------------------------------------------------------
import {
  VOICE_FRAME,
  VOICE_TO_SERVER,
  VOICE_FROM_SERVER,
  VOICE_TAG_LEN,
  VOICE_MAX_FRAMES_PER_S,
  linearToMu as srvLinearToMu,
  muToLinear as srvMuToLinear,
} from "../worker/ors-proxy.js";
import * as clientCodec from "../js/voice-codec.js";

// a sine wave frame at the given RMS, as mu-law bytes
const tone = (rms, hz = 300) =>
  Uint8Array.from({ length: VOICE_FRAME }, (_, i) =>
    srvLinearToMu(
      Math.sin((2 * Math.PI * hz * i) / 16000) * rms * Math.SQRT2 * 32768,
    ),
  );
test("the server's mu-law codec is the same as the app's", () => {
  for (let s = -32768; s <= 32767; s += 13) {
    assert.equal(srvLinearToMu(s), clientCodec.linearToMu(s), `encode ${s}`);
  }
  for (let b = 0; b < 256; b++)
    assert.equal(srvMuToLinear(b), clientCodec.muToLinear(b), `decode ${b}`);
  assert.equal(clientCodec.VOICE_FRAME, VOICE_FRAME);
});

async function intercomRoom() {
  const t = fakeRoom();
  const R = globalThis.Response;
  globalThis.Response = class extends R {
    constructor(body, init) {
      if (init?.status === 101) {
        super(null, { status: 200 });
        Object.defineProperty(this, "status", { value: 101 });
      } else super(body, init);
    }
  };
  const join = async (rider, nick, voice) => {
    await t.room.fetch(
      new Request(`https://x/group/ride-1/ws?rider=${rider}&nick=${nick}`, {
        headers: { Upgrade: "websocket" },
      }),
    );
    const ws = t.sockets.at(-1);
    if (voice)
      await t.room.webSocketMessage(
        ws,
        JSON.stringify({ t: "voice", on: true }),
      );
    return ws;
  };
  return { ...t, join, done: () => (globalThis.Response = R) };
}
// What the app sends: the type byte and a sealed frame (12 byte IV, 640 bytes
// of voice, 16 byte tag). The server sees only bytes.
const SEALED = 12 + VOICE_FRAME + 16;
const frame = (rms = 0.05) => {
  const f = new Uint8Array(1 + SEALED);
  f[0] = VOICE_TO_SERVER;
  f.set(tone(rms), 13);
  return f.buffer;
};

test("intercom: a voice frame reaches the other riders with the intercom on, never its source", async () => {
  const t = await intercomRoom();
  try {
    const anna = await t.join("rider-aaaa1111", "Anna", true),
      ben = await t.join("rider-bbbb2222", "Ben", true),
      cat = await t.join("rider-cccc3333", "Cat", true),
      dan = await t.join("rider-dddd4444", "Dan", false); // intercom off
    await t.room.webSocketMessage(anna, frame());
    assert.equal(anna.audio, undefined, "not sent back to the speaker");
    assert.equal(
      dan.audio,
      undefined,
      "not sent to a rider with the intercom off",
    );
    for (const other of [ben, cat]) {
      assert.equal(other.audio.length, 1);
      const out = other.audio[0];
      assert.equal(out[0], VOICE_FROM_SERVER);
      assert.equal(
        String.fromCharCode(...out.slice(1, 1 + VOICE_TAG_LEN)),
        "rider-aa",
      );
      assert.equal(out.length, 1 + VOICE_TAG_LEN + SEALED);
    }
    // the server cannot read the voice, so it passes the bytes on untouched
    assert.deepEqual(
      ben.audio[0].slice(1 + VOICE_TAG_LEN),
      new Uint8Array(frame()).slice(1),
    );
    // a rider with the intercom off cannot speak into the group
    await t.room.webSocketMessage(dan, frame());
    assert.equal(anna.audio, undefined);
    assert.equal(ben.audio.length, 1);
    // switching it off stops the stream to that rider
    await t.room.webSocketMessage(
      cat,
      JSON.stringify({ t: "voice", on: false }),
    );
    await t.room.webSocketMessage(ben, frame());
    assert.equal(cat.audio.length, 1, "nothing new for Cat");
    assert.equal(anna.audio.length, 1, "Anna hears Ben");
    // bad frames are ignored
    const bad = new Uint8Array(5);
    await t.room.webSocketMessage(ben, bad.buffer);
    const wrongType = new Uint8Array(frame());
    wrongType[0] = 9;
    await t.room.webSocketMessage(ben, wrongType.buffer);
    assert.equal(anna.audio.length, 1);
  } finally {
    t.done();
  }
});

test("intercom: a rider's other connection does not hear their own voice, and the frame rate is capped", async () => {
  const t = await intercomRoom();
  try {
    const a1 = await t.join("rider-aaaa1111", "Anna", true),
      a2 = await t.join("rider-aaaa1111", "Anna", true), // second tab/phone
      ben = await t.join("rider-bbbb2222", "Ben", true);
    const realNow = Date.now;
    Date.now = () => 5_000_000;
    try {
      for (let i = 0; i < VOICE_MAX_FRAMES_PER_S + 20; i++)
        await t.room.webSocketMessage(a1, frame());
    } finally {
      Date.now = realNow;
    }
    assert.equal(a2.audio, undefined);
    assert.equal(a1.audio, undefined);
    assert.equal(
      ben.audio.length,
      VOICE_MAX_FRAMES_PER_S,
      "capped at the limit",
    );
  } finally {
    t.done();
  }
});

test("worker: group names with ä/ö (percent-encoded UTF-8) reach the same room, whatever the case or form", async () => {
  const names = [];
  const GROUPS = {
    idFromName: (n) => (names.push(n), `id:${n}`),
    get: () => ({ fetch: async () => new Response("ok") }),
  };
  const ws = (path) =>
    worker.fetch(
      new Request(`https://proxy.example.workers.dev${path}`, {
        headers: { Origin: ORIGIN, Upgrade: "websocket" },
      }),
      env({ GROUPS }),
    );
  assert.equal(
    (await ws("/group/k%C3%A4ytt%C3%B6/ws?rider=r&nick=n")).status,
    200,
  );
  assert.equal(
    (await ws("/group/K%C3%84YTT%C3%96/ws?rider=r&nick=n")).status,
    200,
  );
  assert.equal(
    (await ws("/group/ka%CC%88ytto%CC%88/ws?rider=r&nick=n")).status,
    200,
  );
  assert.deepEqual(names, ["käyttö", "käyttö", "käyttö"]);
  assert.equal((await ws("/group/%C3%28bad/ws")).status, 400, "invalid UTF-8");
  assert.equal((await ws("/group/%C3%A4/ws")).status, 400, "too short");
  assert.equal((await ws("/group/a%2Fb%2Fc/ws")).status, 400, "no slashes");
});

test("worker: GroupRoom accepts a percent-encoded UTF-8 group and nickname", async () => {
  const { groupFromSegment, cleanNick } =
    await import("../worker/ors-proxy.js");
  assert.equal(groupFromSegment("%C3%96ljy-%C3%85land"), "öljy-åland");
  assert.equal(groupFromSegment("ride-1"), "ride-1");
  assert.equal(groupFromSegment("%E0%A4%A"), "");
  assert.equal(cleanNick("Päivi Öhman"), "Päivi Öhman");
  assert.equal(Array.from(cleanNick("ä".repeat(30))).length, 20);
});

// Cloudflare's Cache API, as far as the Worker uses it
function fakeCache() {
  const store = new Map();
  return {
    store,
    default: {
      match: async (req) => store.get(req.url)?.clone(),
      put: async (req, res) => void store.set(req.url, res),
    },
  };
}

test("overpass answers are cached for a day and shared by riders on the same road", async () => {
  const cache = fakeCache();
  globalThis.caches = cache;
  try {
    let asked = 0;
    globalThis.fetch = async () => {
      asked++;
      return overpassJson([
        {
          type: "way",
          tags: { highway: "primary", maxspeed: "80" },
          geometry: [
            { lat: 60.2, lon: 24.9 },
            { lat: 60.201, lon: 24.9 },
          ],
        },
      ]);
    };
    const ask = (lat, lon) =>
      worker.fetch(speedReq({ points: [[lat, lon]], radius: 1500 }), env());
    const a = await (await ask(60.2001, 24.9002)).json();
    // another rider a few hundred metres away: same grid cell, no new query
    const b = await (await ask(60.2012, 24.8991)).json();
    assert.equal(asked, 1);
    assert.deepEqual(b, a);
    assert.equal(
      [...cache.store.values()][0].headers.get("Cache-Control"),
      "public, max-age=86400",
    );
    // a rider in the next cell asks again
    await ask(60.25, 24.9);
    assert.equal(asked, 2);
  } finally {
    delete globalThis.caches;
  }
});

test("overpass failures are not cached", async () => {
  const cache = fakeCache();
  globalThis.caches = cache;
  try {
    let asked = 0;
    globalThis.fetch = async () => {
      asked++;
      return new Response("busy", { status: 429 });
    };
    const res = await worker.fetch(speedReq({ points: [[60.2, 24.9]] }), env());
    assert.equal(res.status, 502);
    assert.equal(cache.store.size, 0);
  } finally {
    delete globalThis.caches;
  }
});

const fuelReq = (body) =>
  new Request("https://w.example/fuel", {
    method: "POST",
    headers: { Origin: ORIGIN, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

test("fuel: the box grows to a grid, the answer is cached and shared", async () => {
  const cache = fakeCache();
  globalThis.caches = cache;
  try {
    const queries = [];
    globalThis.fetch = async (u, init) => {
      queries.push(decodeURIComponent(String(init.body)));
      return overpassJson([
        {
          type: "node",
          id: 1,
          lat: 60.21,
          lon: 24.91,
          tags: { amenity: "fuel", name: "Neste" },
        },
      ]);
    };
    const box = { south: 60.171, west: 24.862, north: 60.23, east: 24.95 };
    const a = await worker.fetch(fuelReq(box), env());
    assert.equal(a.status, 200);
    assert.equal((await a.json()).elements[0].id, 1);
    assert.match(queries[0], /\(60\.15,24\.85,60\.25,24\.95\)/);
    // a slightly different view in the same grid cells: no new query
    await worker.fetch(fuelReq({ ...box, south: 60.18, east: 24.94 }), env());
    assert.equal(queries.length, 1);
  } finally {
    delete globalThis.caches;
  }
});

test("fuel: rejects bad or huge boxes and failures answer 502", async () => {
  for (const bad of [
    {},
    { south: 60, west: 24, north: 59, east: 25 },
    { south: 50, west: 10, north: 70, east: 30 },
    { south: "60", west: 24, north: 61, east: 25 },
  ]) {
    const res = await worker.fetch(fuelReq(bad), env());
    assert.equal(res.status, 400);
  }
  globalThis.fetch = async () => new Response("busy", { status: 429 });
  const res = await worker.fetch(
    fuelReq({ south: 60, west: 24, north: 60.1, east: 24.1 }),
    env(),
  );
  assert.equal(res.status, 502);
});

test("roaddata: serves the manifest and gzipped cells from R2, nothing else", async () => {
  const files = new Map([
    ["roaddata/manifest.json", "{}"],
    ["roaddata/cells/300_62.json.gz", "gz"],
  ]);
  const ROADDATA = {
    get: async (key) =>
      files.has(key) ? { body: files.get(key), httpEtag: '"abc"' } : null,
  };
  const get = (p, extra = {}) =>
    worker.fetch(
      new Request(`https://w.example${p}`, { headers: { Origin: ORIGIN } }),
      env(extra),
    );
  const m = await get("/roaddata/manifest.json", { ROADDATA });
  assert.equal(m.status, 200);
  assert.equal(m.headers.get("Cache-Control"), "public, max-age=3600");
  assert.equal(m.headers.get("Content-Encoding"), null);
  const c = await get("/roaddata/cells/300_62.json.gz", { ROADDATA });
  assert.equal(c.status, 200);
  assert.equal(c.headers.get("Content-Encoding"), "gzip");
  assert.equal(c.headers.get("Cache-Control"), "public, max-age=86400");
  assert.equal(c.headers.get("ETag"), '"abc"');
  assert.equal(
    (await get("/roaddata/cells/1_2.json.gz", { ROADDATA })).status,
    404,
  );
  assert.equal((await get("/roaddata/../secret", { ROADDATA })).status, 404);
  assert.equal((await get("/roaddata/manifest.json")).status, 404); // no bucket bound
  const foreign = await worker.fetch(
    new Request("https://w.example/roaddata/manifest.json", {
      headers: { Origin: "https://evil.example" },
    }),
    env({ ROADDATA }),
  );
  assert.equal(foreign.status, 403);
});

test("fuel: the Worker asks the same question as the app (ABC stations with incomplete tags included)", async () => {
  const { overpassFuelQuery } = await import("../js/nav-core.js");
  let query = "";
  globalThis.fetch = async (u, init) => {
    query = decodeURIComponent(String(init.body).replace(/^data=/, ""));
    return overpassJson([]);
  };
  await worker.fetch(
    fuelReq({ south: 60.01, west: 24.01, north: 60.04, east: 24.04 }),
    env(),
  );
  assert.equal(
    query,
    overpassFuelQuery({ south: 60, west: 24, north: 60.05, east: 24.05 }),
  );
  assert.match(query, /"fuel:octane_95"!="no"/);
});
