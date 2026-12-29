import test from "node:test";
import assert from "node:assert/strict";
import {
  BASE_MAPS,
  MAPTILER_KEY,
  MAPTILER_MAP,
  MAPTILER_MAP_3D,
  MAPTILER_MAP_3D_DARK,
  MAPTILER_MAP_DARK,
  maptiler3DStyleUrl,
  maptiler3DTileUrl,
  maptilerStyleUrl,
  maptilerTileUrl,
} from "../js/config.js";

const BASE = "https://api.maptiler.com/maps";

test("MapTiler 2D street map: OpenStreetMap raster tiles, @2x in 256 px tiles", () => {
  assert.equal(
    maptilerTileUrl("k 1"),
    `${BASE}/${MAPTILER_MAP}/256/{z}/{x}/{y}@2x.png?key=k%201`,
    "the key is URL-encoded",
  );
  assert.equal(MAPTILER_MAP, "openstreetmap");
  assert.match(maptilerTileUrl("k"), /\{z\}\/\{x\}\/\{y\}/);
});

test("MapTiler day and night vector styles for the 2D map", () => {
  assert.equal(
    maptilerStyleUrl(false, "k"),
    `${BASE}/${MAPTILER_MAP}/style.json?key=k`,
  );
  assert.equal(
    maptilerStyleUrl(true, "k"),
    `${BASE}/${MAPTILER_MAP_DARK}/style.json?key=k`,
  );
  assert.notEqual(MAPTILER_MAP, MAPTILER_MAP_DARK);
});

test("MapTiler 3D map: Topo v4 tiles for the flat fallback, Topo styles day and night", () => {
  assert.equal(MAPTILER_MAP_3D, "topo-v4");
  assert.equal(MAPTILER_MAP_3D_DARK, "topo-v4-dark");
  assert.equal(
    maptiler3DTileUrl("k"),
    `${BASE}/topo-v4/256/{z}/{x}/{y}@2x.png?key=k`,
  );
  assert.equal(
    maptiler3DStyleUrl(false, "k"),
    `${BASE}/topo-v4/style.json?key=k`,
  );
  assert.equal(
    maptiler3DStyleUrl(true, "k"),
    `${BASE}/topo-v4-dark/style.json?key=k`,
  );
});

test("the default key is used when none is given", () => {
  assert.ok(MAPTILER_KEY, "a key is set in config.js");
  assert.ok(maptilerTileUrl().endsWith(`?key=${MAPTILER_KEY}`));
  assert.ok(maptiler3DStyleUrl(true).endsWith(`?key=${MAPTILER_KEY}`));
});

test("street map 2D: MapTiler tiles with CORS and attribution (OSM tiles without a key)", () => {
  const street = BASE_MAPS.street;
  assert.equal(street.label, "Street map");
  if (MAPTILER_KEY) {
    assert.equal(street.url, maptilerTileUrl());
    assert.equal(street.options.crossOrigin, "anonymous");
    assert.match(street.options.attribution, /MapTiler/);
    assert.match(street.options.attribution, /OpenStreetMap/);
  } else {
    assert.match(street.url, /tile\.openstreetmap\.de/);
  }
  assert.ok(street.navMinZoom <= street.options.maxZoom);
});

test("street map 3D: flat Topo tiles show while the 3D view loads", () => {
  const m = BASE_MAPS.street3d;
  assert.equal(m.three, true);
  assert.equal(m.url, maptiler3DTileUrl());
  assert.match(m.options.attribution, /MapTiler/);
  assert.ok(m.navMinZoom <= m.options.maxZoom);
  assert.equal(BASE_MAPS.street.three, undefined, "only 3D is three");
});
