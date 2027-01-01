// End-to-end smoke test of js/app.js against a stubbed DOM, Leaflet, GPS and
// routing API. It exercises the real navigation loop: building a route,
// starting navigation, tap protection, voice prompts, rerouting and arrival.
// It is not a substitute for testing in a real browser (rendering, CSP, the
// service worker and the real ORS responses are not covered).
import { test } from "node:test";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { haversine } from "../js/nav-core.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- minimal DOM -----------------------------------------------------------
class El {
  constructor() {
    this.classes = new Set();
    this.classList = {
      add: (...c) => c.forEach((x) => this.classes.add(x)),
      remove: (...c) => c.forEach((x) => this.classes.delete(x)),
      contains: (c) => this.classes.has(c),
      toggle: (c, force) => {
        const on = force ?? !this.classes.has(c);
        on ? this.classes.add(c) : this.classes.delete(c);
        return on;
      },
    };
    this.dataset = {};
    this.style = {};
    this.listeners = {};
    this.textContent = "";
    this.innerHTML = "";
    this.value = "";
    this.hidden = false;
  }
  addEventListener(type, fn) {
    this.listeners[type] = fn;
  }
  setAttribute() {}
  focus() {}
  showModal() {
    this.open = true;
  }
  close() {
    this.open = false;
  }
  click() {}
  scrollIntoView() {}
  closest() {
    return null;
  }
  querySelector() {
    return new El();
  }
  getBoundingClientRect() {
    return { bottom: 100 };
  }
}
const els = {};
const getEl = (sel) => (els[sel] ??= new El());
const body = new El();
const winListeners = {};
globalThis.window = globalThis;
globalThis.addEventListener = (type, fn) => {
  (winListeners[type] ??= []).push(fn);
};
globalThis.document = {
  querySelector: getEl,
  querySelectorAll: () => [],
  addEventListener() {},
  body,
  documentElement: new El(),
  visibilityState: "visible",
};
els["#sidebar"] = new El();
els["#sidebar"].classes.add("menu-hidden");

const spoken = [];
const spokenUtterances = [];
globalThis.SpeechSynthesisUtterance = class {
  constructor(text) {
    this.text = text;
    this.lang = "en-US";
  }
};
globalThis.speechSynthesis = {
  cancel() {},
  getVoices: () => [
    { lang: "en-US", name: "EN" },
    { lang: "fi-FI", name: "FI" },
  ],
  speak: (u) => {
    spoken.push(u.text);
    spokenUtterances.push({ text: u.text, lang: u.lang, voice: u.voice?.lang });
  },
};
globalThis.matchMedia = () => ({ matches: false, addEventListener() {} });
globalThis.localStorage = { getItem: () => null, setItem() {} };
globalThis.location = { protocol: "file:" };
globalThis.requestAnimationFrame = (cb) =>
  setTimeout(() => cb(performance.now()), 0);
globalThis.cancelAnimationFrame = clearTimeout;

// ---- stubbed GPS -----------------------------------------------------------
let watchCb = null;
const stubGps = { latitude: 60.0, longitude: 24.0 };
Object.defineProperty(globalThis, "navigator", {
  configurable: true,
  writable: true,
  value: {
    userAgent: "node",
    geolocation: {
      getCurrentPosition: (ok) =>
        setTimeout(
          () =>
            ok({
              coords: {
                latitude: stubGps.latitude,
                longitude: stubGps.longitude,
                heading: 90,
                speed: 0,
                accuracy: 5,
              },
              timestamp: Date.now(),
            }),
          0,
        ),
      watchPosition: (cb) => ((watchCb = cb), 1),
      clearWatch: () => (watchCb = null),
    },
  },
});
let clock = 1_000_000;
const fix = (lon, lat = 60.0, speed = 14) =>
  watchCb({
    coords: { latitude: lat, longitude: lon, heading: 90, speed, accuracy: 5 },
    timestamp: (clock += 1000),
  });

// ---- stubbed Leaflet -------------------------------------------------------
const mapHandlers = {};
const mapCalls = {
  setBearing: [],
  setHeading: [],
  setView: [],
  panTo: [],
  fitBounds: [],
  invalidateSize: [],
  stop: 0,
};
let bearing = 0;
const chain = () =>
  new Proxy(function () {}, {
    get: (_, p) => (p === "then" ? undefined : chain()),
    apply: () => chain(),
  });
const mapObj = new Proxy(
  {
    on: (type, fn) => ((mapHandlers[type] = fn), mapObj),
    stop: () => (mapCalls.stop++, mapObj),
    setBearing: (b) => {
      bearing = b;
      mapCalls.setBearing.push(b);
      return mapObj;
    },
    getBearing: () => bearing,
    setHeading: (h) => {
      mapCalls.setHeading.push(h);
      return mapObj;
    },
    setView: (c, z, opts) => {
      mapCalls.setView.push({ c, z, opts });
      return mapObj;
    },
    panTo: (c, opts) => {
      mapCalls.panTo.push({ c, opts });
      return mapObj;
    },
    fitBounds: (b, opts) => {
      mapCalls.fitBounds.push({ b, opts });
      return mapObj;
    },
    invalidateSize: (opts) => {
      mapCalls.invalidateSize.push(opts);
      return mapObj;
    },
    getZoom: () => 15,
    attributionControl: {
      addAttribution() {},
      setPrefix() {},
      removeAttribution() {},
    },
    getSize: () => ({ x: 400, y: 800 }),
    getCenter: () => ({ lat: 60, lng: 24 }),
    distance: () => 0,
    getBounds: () => {
      const b = {
        pad: () => b,
        contains: () => true,
        getSouth: () => 60,
        getWest: () => 24,
        getNorth: () => 61,
        getEast: () => 25,
      };
      return b;
    },
  },
  { get: (t, p) => (p in t ? t[p] : () => mapObj) },
);
const createdMarkers = [];
const marker = (at) => {
  let ll = Array.isArray(at) ? { lat: at[0], lng: at[1] } : { lat: 0, lng: 0 };
  const m = {
    handlers: {},
    addTo: () => m,
    bindPopup: () => m,
    bindTooltip: () => m,
    on: (type, fn) => ((m.handlers[type] = fn), m),
    getLatLng: () => ll,
    setLatLng: (v) => (
      (ll = Array.isArray(v) ? { lat: v[0], lng: v[1] } : v),
      m
    ),
  };
  createdMarkers.push(m);
  return m;
};
globalThis.L = {
  layerGroup: (markers) => ({ markers, addTo: () => ({}) }),
  map: () => mapObj,
  control: { zoom: () => ({ addTo: () => {} }) },
  tileLayer: (url, options) => {
    const layer = {
      url,
      options,
      addTo: () => layer,
      bringToBack: () => layer,
    };
    return layer;
  },
  divIcon: () => ({}),
  marker,
  Canvas: { include() {} },
  Renderer: { prototype: {} },
  CircleMarker: {
    extend: () =>
      function (latlng) {
        return marker(latlng);
      },
    prototype: {},
  },
  canvas: () => ({}),
  svg: () => ({}),
  geoJSON: () => ({
    addTo: () => ({ getBounds: () => ({ pad: () => ({}) }) }),
    getBounds: () => ({ pad: () => ({}) }),
  }),
  polyline: () => {
    const layer = {
      addTo: () => layer,
      getElement: () => null,
      bringToBack: () => layer,
    };
    return layer;
  },
  latLngBounds: () => ({ pad: () => ({}) }),
};

// ---- stubbed routing API ---------------------------------------------------
const fetchCalls = [];
function fakeRoute(coords, language = "en") {
  const geom = [coords[0]],
    wp = [0];
  coords.slice(1).forEach((c, i) => {
    const p = coords[i];
    for (let k = 1; k <= 10; k++)
      geom.push([
        p[0] + ((c[0] - p[0]) * k) / 10,
        p[1] + ((c[1] - p[1]) * k) / 10,
      ]);
    wp.push(geom.length - 1);
  });
  const fi = language === "fi";
  const steps = coords.slice(1).map((c, i) => ({
    instruction:
      i === 0
        ? fi
          ? "Suuntaa itään"
          : "Head east"
        : fi
          ? "Käänny oikealle tielle Main"
          : "Turn right onto Main",
    name: i === 0 ? "A" : "Main",
    type: i === 0 ? 11 : 1,
    distance: haversine(coords[i], c) / 1000,
    duration: 60,
    way_points: [wp[i], wp[i + 1]],
  }));
  steps.push({
    instruction: fi ? "Kohde saavutettu" : "Arrive at destination",
    name: "-",
    type: 10,
    distance: 0,
    duration: 0,
    way_points: [geom.length - 1, geom.length - 1],
  });
  const km = steps.reduce((s, x) => s + x.distance, 0);
  return {
    type: "FeatureCollection",
    features: [
      {
        type: "Feature",
        geometry: { type: "LineString", coordinates: geom },
        properties: {
          summary: { distance: km, duration: km * 60 },
          segments: [{ steps }],
        },
      },
    ],
  };
}
globalThis.fetch = async (url, opts) => {
  if (String(url).includes("overpass")) {
    const wantsFuel = decodeURIComponent(String(opts?.body)).includes("fuel");
    const body = JSON.stringify({
      elements: wantsFuel
        ? [
            {
              type: "node",
              id: 7,
              lat: 60.0,
              lon: 24.04,
              tags: { brand: "Neste" },
            },
          ]
        : [],
    });
    return {
      ok: true,
      status: 200,
      text: async () => body,
      json: async () => JSON.parse(body),
    };
  }
  if (String(url).endsWith("/fuel"))
    return {
      ok: true,
      status: 200,
      json: async () => ({
        elements: [
          {
            type: "node",
            id: 7,
            lat: 60.0,
            lon: 24.04,
            tags: { brand: "Neste" },
          },
        ],
      }),
    };
  if (String(url).endsWith("/lanes"))
    return { ok: true, status: 200, json: async () => ({ lanes: null }) };
  if (String(url).endsWith("/cameras"))
    return { ok: true, status: 200, json: async () => ({ cameras: [] }) };
  if (String(url).endsWith("/maxspeed"))
    return {
      ok: true,
      status: 200,
      json: async () => ({
        ways: [
          {
            s: "50",
            g: [
              [60.0, 23.99],
              [60.0, 24.025],
            ],
          },
          {
            s: "80",
            g: [
              [60.0, 24.025],
              [60.0, 24.06],
            ],
          },
        ],
      }),
    };
  const req = JSON.parse(opts.body);
  fetchCalls.push(req);
  return {
    ok: true,
    status: 200,
    text: async () => JSON.stringify(fakeRoute(req.coordinates, req.language)),
  };
};

// ---- the scenario ----------------------------------------------------------
// Start (24.0, 60.0) -> mid (24.025) -> destination (24.05). At 60°N one
// thousandth of a degree of longitude is about 55.7 m.
test("navigation: tap protection, voice prompts, reroute, arrival", async () => {
  await import("../js/app.js");
  await sleep(50);
  const click = mapHandlers.click;

  click({ latlng: { lat: 60.0, lng: 24.025 } });
  click({ latlng: { lat: 60.0, lng: 24.05 } });
  await sleep(700);
  assert.equal(
    fetchCalls.length,
    1,
    "taps are debounced into one route request",
  );
  assert.equal(fetchCalls[0].preference, "fastest", "routes are the fastest");
  assert.equal(els["#stopCount"].textContent, "3 STOPS");
  assert.equal(String(els["#turns"].textContent), "3");
  assert.equal(
    mapCalls.fitBounds.length,
    0,
    "map-tap waypoints keep scrolled viewport",
  );

  assert.equal(els["#navigateBtn"].disabled, false, "a route can be ridden");
  els["#navigateBtn"].onclick();
  await sleep(200);
  assert.ok(body.classes.has("navigation-active"), "navigation started");
  assert.ok(watchCb, "GPS watch registered");

  // 1. A tap on the map while riding must not add a stop or end navigation.
  click({ latlng: { lat: 60.001, lng: 24.01 } });
  await sleep(500);
  assert.equal(fetchCalls.length, 2, "no extra route request");
  assert.equal(els["#stopCount"].textContent, "3 STOPS");
  assert.ok(
    body.classes.has("navigation-active"),
    "still navigating after tap",
  );

  // 2. The turn is announced against where the turn IS (the middle stop).
  mapCalls.setView.length = 0;
  mapCalls.setBearing.length = 0;
  fix(24.001);
  assert.equal(
    mapCalls.setHeading.length,
    0,
    "does not use RAF setHeading loop",
  );
  assert.equal(mapCalls.setBearing.length, 1, "uses synchronous setBearing");
  assert.equal(
    mapCalls.setView.at(-1)?.opts?.animate,
    false,
    "bearing change commits view without animation",
  );
  assert.equal(els["#navInstruction"].textContent, "Turn right onto Main");
  assert.match(els["#navDistance"].textContent, /^1\.3 km to next turn$/);
  assert.equal(els["#navBanner"].hidden, true, "turn box: turn 1.3 km away");
  assert.match(els["#distLeft"].textContent, /^\d+\.\d$/, "km to the finish");
  assert.match(els["#distEta"].textContent, /^ETA \d\d:\d\d$/, "arrival time");
  assert.match(els["#navigateBtn"].innerHTML, /Stop navigation/);
  fix(24.02); // ~278 m before the turn
  assert.equal(els["#navBanner"].hidden, false, "turn box within 500 m");
  fix(24.0225); // ~139 m
  fix(24.0238); // ~67 m
  fix(24.0246); // ~30 m
  assert.equal(
    els["#speedLimit"].textContent,
    "50",
    "speed limit sign before the turn",
  );
  // Default navigation zoom is 17. Within 150 m of a turn the camera zooms in
  // by TURN_ZOOM_DELTA (read from config.js), capped at zoom 19.
  const turnDelta = Number(
    /const TURN_ZOOM_DELTA = (\d+)/.exec(
      readFileSync(new URL("../js/config.js", import.meta.url), "utf8"),
    )[1],
  );
  const turnZoom = Math.min(17 + turnDelta, 19);
  const zooms = mapCalls.setView.map((c) => c.z);
  assert.ok(zooms.length > 0, "camera updated");
  assert.ok(
    zooms.includes(turnZoom),
    `zooms in near the turn, got ${[...new Set(zooms)]}`,
  );
  assert.ok(
    zooms.every((z) => z === 17 || z === turnZoom),
    `only base and turn zoom, got ${[...new Set(zooms)]}`,
  );
  assert.ok(
    spoken.includes("In 200 meters, Turn right onto Main"),
    spoken.join(" | "),
  );
  assert.ok(spoken.includes("In 100 meters, Turn right onto Main"));
  assert.ok(!spoken.some((s) => s.includes("200m")), "no 'In 200m meters'");

  // 3. After the turn there are no more turns.
  fix(24.0262);
  assert.equal(els["#navBanner"].hidden, true, "turn box gone after the turn");
  assert.equal(els["#navInstruction"].textContent, "Continue along the route");
  assert.equal(
    els["#speedLimit"].textContent,
    "80",
    "limit changes after the turn",
  );

  // 4. Riding away from the route triggers a reroute that drops the passed stop.
  for (let i = 0; i < 5; i++) fix(24.03, 60.01);
  await sleep(100);
  assert.ok(
    spoken.includes("You may be off route. Follow the highlighted route back."),
  );
  assert.equal(fetchCalls.length, 3, "reroute requested");
  const rr = fetchCalls[2].coordinates;
  assert.deepEqual(rr[0], [24.03, 60.01], "new route starts at the rider");
  assert.equal(rr.length, 2, "passed waypoint dropped");
  assert.deepEqual(rr[1], [24.05, 60.0], "destination kept");
  assert.ok(spoken.includes("New route found."));
  assert.equal(els["#stopCount"].textContent, "2 STOPS");
  assert.ok(body.classes.has("navigation-active"));

  // 5. Arrival.
  fix(24.03, 60.01);
  fix(24.0499, 60.0);
  assert.equal(els["#navInstruction"].textContent, "You have arrived");
  assert.ok(spoken.includes("You have arrived at your destination."));

  // 6. Ending navigation clears the waypoints and re-enables editing.
  els["#navigateBtn"].onclick();
  assert.ok(!body.classes.has("navigation-active"));
  assert.equal(els["#stopCount"].textContent, "1 STOPS", "waypoints cleared");
  assert.equal(
    els["#navigateBtn"].disabled,
    true,
    "nothing to navigate to: Navigate is off",
  );
  assert.equal(
    els["#offlineSave"].disabled,
    true,
    "no route: nothing to save offline",
  );
  assert.equal(els["#distance"].textContent, "—", "track cleared");
  click({ latlng: { lat: 60.002, lng: 24.04 } });
  await sleep(500);
  assert.equal(els["#stopCount"].textContent, "2 STOPS", "taps work again");
  assert.equal(fetchCalls.length, 4);

  // 7. Orientation change invalidates map with pan: true so leaflet-rotate resets rotated tiles.
  mapCalls.invalidateSize.length = 0;
  (winListeners.orientationchange || []).forEach((fn) => fn());
  await sleep(320);
  assert.equal(mapCalls.invalidateSize.at(-1)?.pan, true);
  assert.equal(mapCalls.invalidateSize.at(-1)?.animate, false);
});

test("Finnish navigation prompts", async () => {
  // End the route left by the preceding scenario, then build a fresh test route.
  mapCalls.setView.length = 0;
  mapCalls.setBearing.length = 0;
  spoken.length = 0;
  spokenUtterances.length = 0;

  els["#navigateBtn"].onclick();
  await sleep(200);
  assert.ok(body.classes.has("navigation-active"), "navigation starts");
  els["#navigateBtn"].onclick();
  assert.ok(!body.classes.has("navigation-active"), "navigation stops");
  assert.equal(els["#stopCount"].textContent, "1 STOPS", "waypoints cleared");
  // Build the route the rest of this test rides: from the rider to two taps.
  Object.assign(stubGps, { latitude: 60.01, longitude: 24.03 });
  mapHandlers.click({ latlng: { lat: 60.0, lng: 24.05 } });
  mapHandlers.click({ latlng: { lat: 60.002, lng: 24.04 } });
  await sleep(700);

  // Switch prompt language to Finnish and verify ORS request + Finnish prompts & speech.
  const prevFetchCount = fetchCalls.length;
  els["#promptLang"].value = "fi";
  els["#promptLang"].listeners.change();
  await sleep(500);
  assert.equal(
    fetchCalls.length,
    prevFetchCount + 1,
    "changing prompt language rebuilds route",
  );
  assert.equal(
    fetchCalls.at(-1).language,
    "fi",
    "ORS request specifies Finnish language",
  );

  spoken.length = 0;
  spokenUtterances.length = 0;
  els["#navigateBtn"].onclick();
  await sleep(200);
  assert.ok(body.classes.has("navigation-active"));
  assert.ok(
    spoken.includes("Navigointi aloitettu. Suuntaa itään"),
    spoken.join(" | "),
  );
  assert.equal(spokenUtterances.at(-1).lang, "fi-FI");
  assert.equal(spokenUtterances.at(-1).voice, "fi-FI");

  // Route from test 1 is [24.03, 60.01] -> [24.05, 60.0] -> [24.04, 60.002].
  // Approach the middle stop [24.05, 60.0] along the first leg, then turn onto the last leg.
  fix(24.0475, 60.00125);
  assert.ok(
    spoken.includes("200 metrin päässä, Käänny oikealle tielle Main"),
    spoken.join(" | "),
  );
  assert.ok(
    els["#navDistance"].textContent.includes("seuraavaan käännökseen"),
    els["#navDistance"].textContent,
  );
  fix(24.048, 60.0004);
  assert.equal(els["#navInstruction"].textContent, "Jatka reittiä pitkin");
  assert.equal(els["#navDistance"].textContent, "Ei enää käännöksiä");
  fix(24.0401, 60.002);
  assert.equal(els["#navInstruction"].textContent, "Olet saapunut perille");
  assert.ok(spoken.includes("Olet saapunut määränpäähäsi."));
  els["#navigateBtn"].onclick();
});

test("rally prompts: turn instructions stay on the banner, not spoken", async () => {
  // Ride the Finnish scenario's route again in English rally.
  if (body.classes.has("navigation-active")) els["#navigateBtn"].onclick();
  els["#promptLang"].value = "en-rally";
  els["#promptLang"].listeners.change();
  // Arriving ended the ride and cleared the stops: build the route again.
  Object.assign(stubGps, { latitude: 60.01, longitude: 24.03 });
  mapHandlers.click({ latlng: { lat: 60.0, lng: 24.05 } });
  mapHandlers.click({ latlng: { lat: 60.002, lng: 24.04 } });
  await sleep(700);
  spoken.length = 0;
  els["#navigateBtn"].onclick();
  await sleep(200);
  assert.ok(body.classes.has("navigation-active"), "navigation starts");
  assert.ok(
    !spoken.some((t) => /Navigation started|Turn|turn/.test(t)),
    spoken.join(" | "),
  );
  fix(24.0475, 60.00125);
  assert.equal(els["#navBanner"].hidden, false, "turn box shows near the turn");
  assert.ok(
    !spoken.some((t) => /Turn|turn|meters/.test(t)),
    spoken.join(" | "),
  );
  els["#navigateBtn"].onclick();
  els["#promptLang"].value = "en";
  els["#promptLang"].listeners.change();
});

for (const lang of ["en-rally", "fi-rally"])
  test(`${lang}: the voice says only pace notes and warnings, through reroute and arrival`, async () => {
    if (body.classes.has("navigation-active")) els["#navigateBtn"].onclick();
    els["#promptLang"].value = lang;
    els["#promptLang"].listeners.change();
    Object.assign(stubGps, { latitude: 60.0, longitude: 24.0 });
    mapHandlers.click({ latlng: { lat: 60.0, lng: 24.025 } });
    mapHandlers.click({ latlng: { lat: 60.0, lng: 24.05 } });
    await sleep(700);
    spoken.length = 0;
    els["#navigateBtn"].onclick();
    await sleep(200);
    assert.ok(body.classes.has("navigation-active"), "navigation starts");
    for (const lon of [24.001, 24.02, 24.0225, 24.0238, 24.0246, 24.0262])
      fix(lon); // along the route, past the turn
    // An earlier test rerouted a moment ago: skip past the reroute cooldown.
    const realNow = Date.now;
    Date.now = () => realNow() + 10 * 60 * 1000;
    for (let i = 0; i < 5; i++) fix(24.03, 60.01); // off the route: reroute
    await sleep(100);
    fix(24.03, 60.01);
    fix(24.0499, 60.0); // arrival
    await sleep(50);
    Date.now = realNow;
    assert.ok(
      spoken.some((t) => /off route|reitiltä|reitin/i.test(t)),
      `the off route warning is spoken: ${spoken.join(" | ")}`,
    );
    // Pace notes read "<distance>, <direction> <grade>" (Finnish: "<bend> <distance>",
    // e.g. "Oikee nopee 70"); the warnings are the camera warnings, off route and
    // the missing signal.
    const allowed = (t) =>
      /^\d+, /.test(t) ||
      /^[A-ZÅÄÖ][^.!?]* \d+$/.test(t) ||
      /camera|kamera/i.test(t) ||
      /off route|reitiltä|reitin/i.test(t);
    const stray = spoken.filter((t) => !allowed(t));
    assert.deepEqual(
      stray,
      [],
      `only bend notes and warnings: ${spoken.join(" | ")}`,
    );
    assert.ok(
      !spoken.some((t) =>
        /New route|arrived|Rerout|Uusi reitti|perillä|Lasketaan/i.test(t),
      ),
      "no reroute, new route or arrival speech",
    );
    els["#navigateBtn"].onclick();
    els["#promptLang"].value = "en";
    els["#promptLang"].listeners.change();
  });

test("tapping a fuel station asks, then navigates there (replacing a ride)", async () => {
  await import("../js/app.js");
  await sleep(20);
  // Show the stations around the (stubbed) view.
  mapHandlers["moveend zoomend"]();
  await sleep(100);
  const pin = createdMarkers.find(
    (m) =>
      m.getLatLng().lat === 60.0 &&
      m.getLatLng().lng === 24.04 &&
      m.handlers.click,
  );
  assert.ok(pin, "a fuel station marker with a click handler is on the map");
  // A route and a ride in progress.
  mapHandlers.click({ latlng: { lat: 60.0, lng: 24.05 } });
  await sleep(700);
  els["#navigateBtn"].onclick();
  await sleep(200);
  assert.ok(body.classes.has("navigation-active"), "riding");
  const before = fetchCalls.length;
  pin.handlers.click();
  assert.equal(els["#fuelDialog"].open, true, "the dialog asks first");
  assert.equal(els["#fuelName"].textContent, "Neste");
  assert.equal(els["#fuelNote"].hidden, false, "warns the ride is replaced");
  els["#fuelCancel"].onclick();
  assert.equal(els["#fuelDialog"].open, false);
  assert.ok(body.classes.has("navigation-active"), "cancel keeps the ride");
  pin.handlers.click();
  els["#fuelGo"].onclick();
  await sleep(300);
  assert.ok(fetchCalls.length > before, "a new route is requested");
  const coords = fetchCalls.at(-1).coordinates;
  assert.equal(coords.length, 2, "rider -> station only");
  assert.deepEqual(coords.at(-1), [24.04, 60.0]);
  assert.ok(body.classes.has("navigation-active"), "navigating to the station");
  els["#navigateBtn"].onclick();
});

test("navigation camera: follows well before the arrow is half way up the screen, in a steady linear pan", async () => {
  await import("../js/app.js");
  await sleep(20);
  mapHandlers.click({ latlng: { lat: 60.0, lng: 24.05 } });
  await sleep(700);
  els["#navigateBtn"].onclick();
  await sleep(200);
  assert.ok(body.classes.has("navigation-active"), "riding");
  const { NAV_FOLLOW_MOVING, NAV_FOLLOW_STILL, NAV_PAN_MS } =
    await import("../js/config.js");
  // The arrow rests 25% above the bottom; half way is a drift of 25%.
  assert.ok(NAV_FOLLOW_MOVING < NAV_FOLLOW_STILL && NAV_FOLLOW_STILL < 0.25);
  let drift = 0;
  const realGetZoom = mapObj.getZoom;
  mapObj.getZoom = () => mapCalls.setView.at(-1)?.z ?? 15; // the zoom the app set
  mapObj.latLngToContainerPoint = () => ({ x: 200, y: 400 - drift });
  const h = 800; // stubbed map height
  const pans = () => mapCalls.panTo.length;
  // Moving (14 m/s): a drift of 0.5% of the height is left alone, 2% scrolls.
  fix(24.0003);
  fix(24.0004); // the first fixes set the zoom and the heading
  await sleep(50);
  let n = pans();
  drift = 0.005 * h;
  fix(24.0006);
  assert.equal(pans(), n, "small drift: no pan");
  drift = 0.02 * h;
  fix(24.0009);
  assert.equal(pans(), n + 1, "2% drift: pan");
  assert.equal(mapCalls.panTo.at(-1).opts.duration, NAV_PAN_MS / 1000);
  assert.equal(mapCalls.panTo.at(-1).opts.easeLinearity, 1, "steady, linear");
  // Standing still: GPS jitter is ignored up to 12% of the height.
  n = pans();
  drift = 0.1 * h;
  fix(24.0009, 60.0, 0);
  assert.equal(pans(), n, "stationary: jitter ignored");
  drift = 0.15 * h;
  fix(24.0009, 60.0, 0);
  assert.equal(pans(), n + 1, "stationary: but not 15%");
  els["#navigateBtn"].onclick();
  delete mapObj.latLngToContainerPoint;
  mapObj.getZoom = realGetZoom;
});

test("index.html only redirects to rideflow.html (no second copy of the app)", async () => {
  const { readFileSync } = await import("node:fs");
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  assert.ok(
    html.split("\n").length < 30,
    "index.html is a small redirect page",
  );
  assert.match(html, /url=\.\/rideflow\.html/);
  assert.match(html, /location\.replace/);
  assert.doesNotMatch(html, /app\.js|leaflet/);
});

test("tip: hides after 3 s above 5 km/h, or when clicked; idle zoom 17 with the rider low on screen", async () => {
  await import("../js/app.js");
  await sleep(20);
  const tip = getEl(".mapbottom");
  assert.ok(!tip.hidden, "tip shown at start");
  const live = watchCb; // the always-on location watch
  assert.ok(live, "live location watch is running");
  const at = (speed) =>
    live({
      coords: {
        latitude: 60.2,
        longitude: 24.9,
        heading: 0,
        speed,
        accuracy: 5,
      },
    });
  const realNow = Date.now;
  let t = realNow();
  Date.now = () => t;
  try {
    at(0.5); // 1.8 km/h: too slow
    t += 4000;
    at(0.5);
    assert.ok(!tip.hidden, "slow riding keeps the tip");
    at(3); // 10.8 km/h
    t += 2000;
    at(3);
    assert.ok(!tip.hidden, "2 s is not enough");
    t += 1100;
    at(3);
    assert.equal(tip.hidden, true, "hidden after 3 s above 5 km/h");
  } finally {
    Date.now = realNow;
  }
  tip.hidden = false;
  getEl(".hint").onclick();
  assert.equal(tip.hidden, true, "hidden when clicked");
  mapCalls.setView.length = 0;
  await getEl("#locBtn").onclick();
  const idleZoom = +/const IDLE_ZOOM = (\d+)/.exec(
    readFileSync(new URL("../js/config.js", import.meta.url), "utf8"),
  )[1];
  assert.equal(mapCalls.setView.at(-1)?.z, idleZoom, "idle zoom");
});

test("a waypoint selected for move/remove pauses the live location until it is let go", async () => {
  await import("../js/app.js");
  await sleep(20);
  assert.ok(watchCb, "live location running");
  mapHandlers.popupopen({ popup: { getElement: () => null } });
  assert.equal(watchCb, null, "live watch stopped while a stop is selected");
  mapHandlers.popupclose();
  assert.ok(watchCb, "live watch resumed");
});

test("Streetmap 3D: offered in the map list; falls back to the flat street map when it cannot load", async () => {
  await import("../js/app.js");
  const html = (await import("node:fs")).readFileSync(
    new URL("../rideflow.html", import.meta.url),
    "utf8",
  );
  assert.match(html, /<option value="street3d">Street map 3D<\/option>/);
  assert.match(html, /<div id="map3d" hidden><\/div>/);
  assert.match(html, /connect-src[^;]*https:\/\/tiles\.openfreemap\.org/);
  assert.match(html, /connect-src[^;]*https:\/\/api\.maptiler\.com/);
  assert.match(html, /img-src[^;]*https:\/\/api\.maptiler\.com/);
  assert.match(html, /worker-src 'self' blob:/);
  // The test page has no MapLibre and no network, so loading it fails.
  els["#baseMap"].onchange({ target: { value: "street3d" } });
  assert.equal(els["#baseMap"].value, "street3d", "chosen at first");
  await sleep(30);
  assert.equal(els["#baseMap"].value, "street", "back on the flat map");
  assert.equal(body.classes.has("map-3d"), false);
});
