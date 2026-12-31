import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  BASE_MAPS,
  MAPTILER_ATTRIBUTION,
  MAPTILER_KEY,
  maptiler3DStyleUrl,
} from "../js/config.js";

// map3d.js touches document/window only inside functions
const {
  ATTRIBUTION,
  LOAD_TIMEOUT_MS,
  MAPLIBRE_CSS,
  MAPLIBRE_JS,
  MAPLIBRE_VERSION,
  PITCH,
  STYLE_DAY,
  STYLE_NIGHT,
  buildingLayer,
  isRiderLocked,
  leafletZoom,
  loadMapLibre,
  mlZoom,
  pitchFor,
  riderPadding,
} = await import("../js/map3d.js");

const read = (f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");

test("3D styles are the MapTiler Topo day and night styles when a key is set", () => {
  if (!MAPTILER_KEY) return;
  assert.equal(STYLE_DAY, maptiler3DStyleUrl(false));
  assert.equal(STYLE_NIGHT, maptiler3DStyleUrl(true));
  assert.notEqual(STYLE_DAY, STYLE_NIGHT);
  assert.equal(ATTRIBUTION, MAPTILER_ATTRIBUTION);
  // the flat map shown while 3D loads is the same Topo map
  assert.ok(BASE_MAPS.street3d.url.includes("/maps/topo-v4/"));
  assert.ok(STYLE_DAY.includes("/maps/topo-v4/"));
});

test("zoom conversion between Leaflet and MapLibre round-trips", () => {
  for (const z of [0, 1, 12.5, 16, 19]) {
    assert.equal(leafletZoom(mlZoom(z)), z);
    assert.equal(mlZoom(z), z - 1, "MapLibre zoom is one lower");
  }
});

test("camera tilt: every mode has a sensible angle", () => {
  for (const mode of ["nav", "idle", "still"]) {
    assert.ok(PITCH[mode] >= 0 && PITCH[mode] <= 85, mode);
    assert.equal(pitchFor(mode), PITCH[mode]);
  }
  assert.equal(pitchFor(undefined), PITCH.still);
});

test("rider padding: the rider sits below the middle, twice the offset from the top", () => {
  for (const off of [0, 80, 160, 300]) {
    const p = riderPadding(off);
    assert.equal(p.top, off * 2);
    assert.deepEqual([p.bottom, p.left, p.right], [0, 0, 0]);
  }
});

test("rider lock: close to the usual spot is locked, far away is not", () => {
  assert.equal(isRiderLocked(0, 160, 160, 800), true);
  assert.equal(isRiderLocked(20, 150, 160, 800), true, "a small wobble");
  assert.equal(isRiderLocked(300, 160, 160, 800), false, "far to the side");
  assert.equal(isRiderLocked(0, 700, 160, 800), false, "far down");
  assert.equal(isRiderLocked(0, 20, 160, 800), false, "far up");
});

test("3D buildings: dark colours at night, a layer under the labels, never doubled", () => {
  const style = {
    sources: { openmaptiles: { type: "vector" } },
    layers: [
      { id: "water", type: "fill" },
      { id: "road-labels", type: "symbol" },
    ],
  };
  const day = buildingLayer(style, false),
    night = buildingLayer(style, true);
  assert.equal(day.before, "road-labels");
  assert.equal(day.layer["source-layer"], "building");
  assert.equal(day.layer.source, "openmaptiles");
  assert.ok(day.layer.minzoom >= 12, "not drawn when zoomed far out");
  const colour = (b) => JSON.stringify(b.layer.paint["fill-extrusion-color"]);
  assert.notEqual(colour(day), colour(night));
  assert.match(colour(night), /#3b4540/);
  // flat buildings and hidden ones are not extruded
  assert.deepEqual(day.layer.filter, ["!=", ["get", "hide_3d"], true]);
  // a style that already has them, or no vector source, gets none
  assert.equal(
    buildingLayer({ ...style, layers: [{ id: "b", type: "fill-extrusion" }] }),
    null,
  );
  assert.equal(buildingLayer({ sources: {}, layers: [] }), null);
  assert.equal(buildingLayer(undefined), null);
});

test("MapLibre is loaded from a pinned version on unpkg", () => {
  assert.match(MAPLIBRE_VERSION, /^\d+\.\d+\.\d+$/);
  assert.ok(MAPLIBRE_JS.includes(`maplibre-gl@${MAPLIBRE_VERSION}/`));
  assert.ok(MAPLIBRE_CSS.includes(`maplibre-gl@${MAPLIBRE_VERSION}/`));
  assert.ok(MAPLIBRE_JS.startsWith("https://unpkg.com/"));
  assert.ok(LOAD_TIMEOUT_MS >= 5000, "slow mobile networks get time");
});

test("the Content-Security-Policy lets the 3D map load everything it needs", () => {
  const csp = read("rideflow.html").match(
    /Content-Security-Policy"\s+content="([^"]+)"/,
  )[1];
  const dir = (name) =>
    csp
      .split(";")
      .map((s) => s.trim())
      .find((s) => s.startsWith(name + " "));
  // MapLibre script and stylesheet
  assert.match(dir("script-src"), /https:\/\/unpkg\.com/);
  assert.match(dir("style-src"), /https:\/\/unpkg\.com/);
  // style.json, vector tiles, glyphs and sprites are fetched
  assert.match(dir("connect-src"), /https:\/\/api\.maptiler\.com/);
  // raster tiles and sprite images
  assert.match(dir("img-src"), /https:\/\/api\.maptiler\.com/);
  assert.match(dir("img-src"), /blob:/);
  assert.match(dir("img-src"), /data:/);
  // MapLibre runs its tile workers from a blob
  assert.match(dir("worker-src"), /blob:/);
});

test("the service worker caches MapTiler raster tiles but not styles or vector tiles", () => {
  const sw = read("sw.js");
  assert.match(sw, /MAPTILER_HOST = "api\.maptiler\.com"/);
  const m = sw.match(/MAPTILER_TILE_PATH =\s*(\/.*\/);/);
  assert.ok(m, "tile path pattern found");
  const re = eval(m[1]);
  assert.ok(re.test("/maps/topo-v4/256/17/74518/37914@2x.png"));
  assert.ok(re.test("/maps/openstreetmap/256/9/290/148@2x.png"));
  assert.ok(!re.test("/maps/topo-v4/style.json"));
  assert.ok(!re.test("/tiles/v3/14/9312/4738.pbf"));
  assert.ok(!re.test("/fonts/Noto%20Sans%20Regular/0-255.pbf"));
});

test("MapLibre 6 is an ES module loaded from unpkg, and the CSP lets it run", () => {
  assert.match(MAPLIBRE_VERSION, /^6\./);
  assert.ok(MAPLIBRE_JS.endsWith("/dist/maplibre-gl.mjs"));
  const csp = read("rideflow.html");
  assert.match(csp, /script-src 'self' https:\/\/unpkg\.com/);
  assert.match(
    csp,
    /worker-src 'self' blob:/,
    "its worker runs from a Blob URL",
  );
  assert.match(csp, /img-src [^;]*blob:/);
  assert.match(csp, /connect-src [^;]*https:\/\/unpkg\.com/);
});

test("loadMapLibre imports the module once, retries after a failure", async () => {
  const added = [];
  globalThis.document = {
    createElement: () => ({}),
    head: { appendChild: (e) => added.push(e) },
  };
  const urls = [];
  await assert.rejects(
    loadMapLibre(async (u) => (urls.push(u), Promise.reject(Error("offline")))),
    /offline/,
  );
  await assert.rejects(
    loadMapLibre(async () => ({})),
    /did not initialise/,
  );
  const lib = { Map: class {} };
  assert.equal(await loadMapLibre(async (u) => (urls.push(u), lib)), lib);
  assert.equal(
    await loadMapLibre(async () => assert.fail("cached")),
    lib,
    "a second call reuses the loaded library",
  );
  assert.equal(urls[0], MAPLIBRE_JS);
  assert.ok(
    added.every((e) => e.rel === "stylesheet" && e.href === MAPLIBRE_CSS),
  );
  delete globalThis.document;
});
