import { test } from "node:test";
import assert from "node:assert/strict";

const store = {};
globalThis.localStorage = {
  getItem: (k) => store[k] ?? null,
  setItem: (k, v) => (store[k] = String(v)),
};
globalThis.document = { querySelector: () => null };
const layers = new Set();
globalThis.L = {
  divIcon: (o) => o,
  marker: (ll, o) => {
    const el = {
      classes: new Set(),
      classList: {
        toggle(c, on) {
          on ? el.classes.add(c) : el.classes.delete(c);
        },
      },
    };
    const m = {
      ll,
      o,
      addTo() {
        layers.add(m);
        return m;
      },
      setLatLng(v) {
        m.ll = v;
      },
      getElement: () => el,
    };
    return m;
  },
};
const { GROUP_SEND_MS } = await import("../js/config.js");
const {
  createGroupRide,
  cleanGroupId,
  cleanNickname,
  groupSocketUrl,
  riderPinHtml,
} = await import("../js/group.js");

class FakeWS {
  static all = [];
  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.sent = [];
    FakeWS.all.push(this);
  }
  send(m) {
    this.sent.push(JSON.parse(m));
  }
  close() {
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.onopen();
  }
  push(msg) {
    this.onmessage({ data: JSON.stringify(msg) });
  }
}
const make = (clock) => {
  FakeWS.all.length = 0;
  layers.clear();
  const statuses = [];
  const riders3d = [];
  const g = createGroupRide({
    map: { removeLayer: (m) => layers.delete(m) },
    view3d: { setRiders: (l) => riders3d.push(l) },
    workerUrl: "https://proxy.example.workers.dev",
    onStatus: (t) => statuses.push(t),
    WS: FakeWS,
    now: () => clock.t,
  });
  return { g, statuses, riders3d };
};

test("group names and nicknames are cleaned", () => {
  assert.equal(cleanGroupId("  Sunday Ride! "), "sunday-ride");
  assert.equal(cleanGroupId("ab"), "");
  assert.equal(cleanGroupId("-x-y"), "x-y");
  assert.equal(cleanNickname(' <b>"Mika"</b> '), "bMika/b");
  assert.equal(
    groupSocketUrl("https://p.workers.dev", "ride-1", "r1", "A B"),
    "wss://p.workers.dev/group/ride-1/ws?rider=r1&nick=A%20B",
  );
  assert.match(riderPinHtml("<i>x</i>"), /&lt;i&gt;x&lt;\/i&gt;/);
});

test("join validates, connects, shows pushed riders and live updates, leave clears", () => {
  const clock = { t: 1_000_000 };
  const { g, statuses, riders3d } = make(clock);
  assert.match(g.join("a", "Mika"), /Group name/);
  assert.match(g.join("ride-1", ""), /nickname/);
  assert.equal(FakeWS.all.length, 0);
  assert.equal(g.join("Ride 1", "Mika"), "");
  const ws = FakeWS.all[0];
  assert.match(
    ws.url,
    /^wss:\/\/proxy\.example\.workers\.dev\/group\/ride-1\/ws\?rider=.+&nick=Mika$/,
  );
  ws.open();
  assert.deepEqual(JSON.parse(store["kafferacer-group"]), {
    group: "ride-1",
    nick: "Mika",
    joined: true,
  });
  // the server pushes everyone in the group when we connect
  ws.push({
    t: "snapshot",
    riders: [
      { rider: "r-anna", nick: "Anna", lat: 60.2, lon: 24.9, ts: clock.t },
      { rider: "r-ben", nick: "Ben", lat: 60.3, lon: 25, ts: clock.t },
    ],
  });
  assert.equal(layers.size, 2);
  assert.match(statuses.at(-1), /Connected to ride-1 · 2 other riders/);
  assert.equal(riders3d.at(-1).length, 2);
  assert.match(riders3d.at(-1)[0].html, /gr-name/);
  ws.push({
    t: "pos",
    rider: "r-anna",
    nick: "Anna",
    lat: 61,
    lon: 26,
    ts: clock.t,
  });
  assert.equal(layers.size, 2, "marker reused");
  assert.ok([...layers].some((m) => m.ll[0] === 61));
  // own echo is ignored
  ws.push({
    t: "pos",
    rider: JSON.parse(
      store["kafferacer-rider-id"]
        ? JSON.stringify(store["kafferacer-rider-id"])
        : '""',
    ),
    nick: "Me",
    lat: 1,
    lon: 1,
    ts: clock.t,
  });
  assert.equal(layers.size, 2);
  ws.push({ t: "left", rider: "r-ben" });
  assert.equal(layers.size, 1);
  // quiet for over 2 min: dimmed; over 15 min: gone
  clock.t += 3 * 60 * 1000;
  ws.push({
    t: "pos",
    rider: "r-cat",
    nick: "Cat",
    lat: 1,
    lon: 1,
    ts: clock.t,
  });
  assert.ok(
    [...layers]
      .find((m) => m.ll[0] === 61)
      .getElement()
      .classes.has("stale"),
  );
  clock.t += 16 * 60 * 1000;
  ws.push({
    t: "pos",
    rider: "r-cat",
    nick: "Cat",
    lat: 1,
    lon: 1,
    ts: clock.t,
  });
  assert.equal(layers.size, 1, "Anna is gone, Cat is shown");
  g.leave();
  assert.equal(layers.size, 0);
  assert.deepEqual(ws.sent.at(-1), { t: "bye" });
  assert.equal(JSON.parse(store["kafferacer-group"]).joined, false);
});

test("position is sent at most every GROUP_SEND_MS, only while connected, and on connect", () => {
  const clock = { t: 5_000_000 };
  const { g } = make(clock);
  g.share(60, 24); // not joined: nothing
  g.join("ride-1", "Mika");
  const ws = FakeWS.all[0];
  g.share(60.1, 24.1); // still connecting
  assert.equal(ws.sent.length, 0);
  ws.open(); // sends the last known fix at once
  assert.deepEqual(ws.sent, [{ t: "pos", lat: 60.1, lon: 24.1 }]);
  clock.t += GROUP_SEND_MS / 2;
  g.share(60.2, 24.2);
  assert.equal(ws.sent.length, 1, "throttled");
  clock.t += GROUP_SEND_MS;
  g.share(60.3, 24.3);
  assert.deepEqual(ws.sent.at(-1), { t: "pos", lat: 60.3, lon: 24.3 });
});

test("reconnects after the connection drops, and not after leaving", async () => {
  const clock = { t: 9_000_000 };
  const { g, statuses } = make(clock);
  g.join("ride-1", "Mika");
  const ws = FakeWS.all[0];
  ws.open();
  ws.readyState = 3;
  ws.onclose();
  assert.equal(statuses.at(-1), "Offline, retrying…");
  await new Promise((r) => setTimeout(r, 2200));
  assert.equal(FakeWS.all.length, 2, "reconnected");
  g.leave();
  FakeWS.all[1].onclose?.();
  await new Promise((r) => setTimeout(r, 4500));
  assert.equal(FakeWS.all.length, 2, "no reconnect after leaving");
});

test("a saved group is offered at start", () => {
  const { g } = make({ t: 1 });
  g.join("ride-9", "Kim");
  assert.deepEqual(g.saved(), { group: "ride-9", nick: "Kim", joined: true });
});

test("rider pin CSS leaves the marker's own position alone (Leaflet/MapLibre use absolute)", async () => {
  const { readFileSync } = await import("node:fs");
  const css = readFileSync(new URL("../css/app.css", import.meta.url), "utf8");
  const rule = /\n\.group-pin \{([^}]*)\}/.exec(css)[1];
  assert.doesNotMatch(rule.replace(/\/\*[\s\S]*?\*\//g, ""), /position\s*:/);
});

test("bye on page close tells the server, only while connected", () => {
  const { g } = make({ t: 1 });
  g.bye(); // not joined
  g.join("ride-1", "Mika");
  const ws = FakeWS.all[0];
  g.bye(); // still connecting
  assert.equal(ws.sent.length, 0);
  ws.open();
  g.bye();
  assert.deepEqual(ws.sent.at(-1), { t: "bye" });
  assert.equal(g.joined, true, "the saved group is kept for the next start");
});

test("typed group and nickname are remembered before joining, joined state is kept", () => {
  const { g } = make({ t: 1 });
  g.saveDraft("Sunday Ride", "Mika");
  assert.deepEqual(g.saved(), {
    group: "Sunday Ride",
    nick: "Mika",
    joined: false,
  });
  g.join("sunday-ride", "Mika");
  g.saveDraft("sunday-ride", "Mika K");
  assert.equal(g.saved().joined, true);
  assert.equal(g.saved().nick, "Mika K");
  g.leave();
  g.saveDraft("x".repeat(60), "y".repeat(60));
  assert.equal(g.saved().group.length, 32);
  assert.equal(g.saved().nick.length, 20);
});

test("group names and nicknames accept scandinavian letters (UTF-8)", () => {
  assert.equal(cleanGroupId("Äijät Öljyllä"), "äijät-öljyllä");
  assert.equal(cleanGroupId("Kesäajo Åland!"), "kesäajo-åland");
  assert.equal(cleanGroupId("ÖÄÅ"), "öäå");
  assert.equal(cleanGroupId("ö"), "", "still at least 3 characters");
  // decomposed "ä" (a + combining diaeresis) is the same group as "ä"
  assert.equal(cleanGroupId("ka\u0308ytto\u0308"), "käyttö");
  assert.equal(cleanGroupId("Group-1"), "group-1");
  assert.equal(Array.from(cleanGroupId("ä".repeat(40))).length, 32);
  assert.equal(cleanNickname("Pekka Päivärinta"), "Pekka Päivärinta");
  assert.equal(Array.from(cleanNickname("ö".repeat(30))).length, 20);
  assert.equal(
    groupSocketUrl("https://p.workers.dev", "käyttö", "r1", "Jäätelö"),
    "wss://p.workers.dev/group/k%C3%A4ytt%C3%B6/ws?rider=r1&nick=J%C3%A4%C3%A4tel%C3%B6",
  );
});
