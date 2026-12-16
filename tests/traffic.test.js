import { test } from "node:test";
import assert from "node:assert/strict";
import worker, { trafficItems, trafficKind } from "../worker/ors-proxy.js";
import {
  placeTrafficOnRoute,
  trafficAlerts,
  trafficBoxText,
  trafficPopupHtml,
  trafficSpeech,
} from "../js/traffic.js";
import { buildCumulative } from "../js/nav-core.js";

const NOW = Date.parse("2026-12-16T12:00:00Z");
const feature = (id, type, title, extra = {}, coords = [24.9, 60.2]) => ({
  type: "Feature",
  geometry: { type: "Point", coordinates: coords },
  properties: {
    situationId: id,
    trafficAnnouncementType: type,
    announcements: [
      {
        language: "FI",
        title,
        location: { description: "Tie 4, Lahti" },
        features: [{ name: "Ajokaista suljettu" }],
        comment: "Varaudu viivytyksiin",
        timeAndDuration: {
          startTime: "2026-12-16T10:00:00Z",
          endTime: "2026-12-16T18:00:00Z",
        },
        ...extra,
      },
      { language: "EN", title: "English " + title },
    ],
  },
});
const sample = {
  type: "FeatureCollection",
  features: [
    feature("A", "ACCIDENT_REPORT", "Onnettomuus"),
    feature("B", "GENERAL", "Tietyö"),
    feature("C", "ENDED", "Päättynyt"),
    feature("D", "UNCONFIRMED_OBSERVATION", "Hirvi tiellä"),
    feature("E", "GENERAL", "Vanha", {
      timeAndDuration: { endTime: "2026-12-15T00:00:00Z" },
    }),
    feature("F", "GENERAL", "Tie suljettu"),
    feature("G", "GENERAL", "Ei paikkaa", {}, null),
  ],
};

test("traffic parser: classifies, skips ended/old/positionless, picks language", () => {
  const items = trafficItems(sample, "fi", NOW);
  assert.deepEqual(
    items.map((i) => [i.id, i.kind]),
    [
      ["A", "accident"],
      ["B", "disruption"],
      ["D", "hazard"],
      ["F", "closure"],
    ],
  );
  assert.equal(items[0].place, "Tie 4, Lahti");
  assert.match(items[0].text, /Ajokaista suljettu\. Varaudu/);
  assert.equal(trafficItems(sample, "en", NOW)[0].title, "English Onnettomuus");
  assert.equal(trafficKind("GENERAL", "Collision at junction"), "accident");
  assert.deepEqual(trafficItems(null, "fi", NOW), []);
});

test("traffic parser: thins long lines", () => {
  const line = Array.from({ length: 100 }, (_, i) => [24 + i / 1000, 60]);
  const f = feature("L", "GENERAL", "Tie suljettu");
  f.geometry = { type: "LineString", coordinates: line };
  const [item] = trafficItems({ features: [f] }, "fi", NOW);
  assert.ok(item.line.length <= 13 && item.line.length > 2);
  assert.deepEqual(item.line.at(-1), [24.099, 60]);
});

test("Worker /traffic: GET only for allowed origins, compact output", async () => {
  const calls = [];
  globalThis.fetch = async (input, init) => {
    calls.push({ url: String(input.url ?? input), init });
    return new Response(JSON.stringify(sample), { status: 200 });
  };
  const env = { ALLOWED_ORIGINS: "https://route.example.org" };
  const ask = (origin) =>
    worker.fetch(
      new Request("https://w.example/traffic?lang=en", {
        headers: { Origin: origin },
      }),
      env,
    );
  const res = await ask("https://route.example.org");
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.ok(body.items.length >= 1 && body.updated);
  assert.match(calls[0].url, /tie\.digitraffic\.fi/);
  assert.equal(calls[0].init.headers["Digitraffic-User"].length > 3, true);
  assert.equal((await ask("https://evil.example")).status, 403);
  globalThis.fetch = async () => new Response("no", { status: 500 });
  assert.equal((await ask("https://route.example.org")).status, 502);
});

// A straight route east along 60.2 N, about 11 km long.
const coords = Array.from({ length: 11 }, (_, i) => [25 + i * 0.02, 60.2]);
const cum = buildCumulative(coords);
const item = (id, kind, lon, lat, extra = {}) => ({
  id,
  kind,
  title: id,
  lon,
  lat,
  ...extra,
});

test("traffic on route: near points and lines count, others do not", () => {
  const placed = placeTrafficOnRoute(
    [
      item("far", "accident", 25.1, 60.25),
      item("on", "accident", 25.1, 60.2005),
      item("line", "closure", 25.15, 60.3, {
        line: [
          [25.14, 60.2],
          [25.16, 60.2],
        ],
      }),
    ],
    coords,
    cum,
  );
  assert.deepEqual(
    placed.map((p) => p.id),
    ["on", "line"],
  );
  assert.ok(placed[0].along > 4000 && placed[0].along < 6000);
  assert.ok(placed[1].along > placed[0].along);
});

test("traffic alerts: 3 km and 1 km once each, disruptions silent, rally serious only", () => {
  const placed = placeTrafficOnRoute(
    [
      item("acc", "accident", 25.1, 60.2),
      item("works", "disruption", 25.12, 60.2),
      item("deer", "hazard", 25.14, 60.2),
    ],
    coords,
    cum,
  );
  const at = placed[0].along;
  const fired = new Map();
  let r = trafficAlerts(placed, at - 3100, fired);
  assert.equal(r.events.length, 0);
  r = trafficAlerts(placed, at - 2900, fired);
  assert.deepEqual(
    r.events.map((e) => [e.item.id, e.step]),
    [["acc", 3000]],
  );
  assert.equal(r.active.item.id, "acc");
  assert.equal(trafficAlerts(placed, at - 2800, fired).events.length, 0);
  r = trafficAlerts(placed, at - 950, fired);
  assert.deepEqual(
    r.events.map((e) => e.step),
    [1000],
  );
  // the roadworks (disruption) never speak, but show in the box
  const w = placed[1];
  r = trafficAlerts(placed, w.along - 2500, new Map());
  assert.ok(r.events.every((e) => e.item.id !== "works"));
  // rally: hazard is silent, accident speaks
  r = trafficAlerts(placed, placed[2].along - 2900, new Map(), true);
  assert.ok(
    r.events.every(
      (e) => e.item.kind === "accident" || e.item.kind === "closure",
    ),
  );
  // passed: gone
  assert.equal(
    trafficAlerts(placed, at + 200, new Map()).active?.item.id === "acc",
    false,
  );
});

test("traffic phrases in Finnish and English, popup escapes HTML", () => {
  const acc = item("a", "accident", 25, 60);
  assert.equal(
    trafficSpeech(acc, "fi", 2900),
    "Onnettomuus edessä 3 kilometrin päässä",
  );
  assert.equal(
    trafficSpeech(acc, "fi-rally", 1000),
    "Onnettomuus edessä 1000 metrin päässä".replace("1000", "1000"),
  );
  assert.equal(
    trafficSpeech(acc, "en", 2900),
    "Accident ahead in 3 kilometres",
  );
  assert.equal(trafficSpeech(acc, "en", 980), "Accident ahead in 1 kilometre");
  assert.equal(
    trafficSpeech(item("c", "closure", 0, 0), "en", 400),
    "Road closed ahead in 400 metres",
  );
  assert.equal(trafficBoxText(acc, "en", 2430), "Accident · 2.4 km");
  assert.equal(trafficBoxText(acc, "fi", 480), "Onnettomuus · 480 m");
  assert.ok(
    !trafficPopupHtml({ ...acc, title: "<script>x</script>" }, "en").includes(
      "<script>",
    ),
  );
});
