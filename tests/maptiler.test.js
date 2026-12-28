import test from "node:test";
import assert from "node:assert/strict";
import { maptilerStyleUrl, maptilerTileUrl, BASE_MAPS } from "../js/config.js";

test("MapTiler URLs: Topo raster tiles and day/night vector styles", () => {
  assert.equal(
    maptilerTileUrl("k 1"),
    "https://api.maptiler.com/maps/topo-v4/256/{z}/{x}/{y}@2x.png?key=k%201",
  );
  assert.equal(
    maptilerStyleUrl(false, "k"),
    "https://api.maptiler.com/maps/topo-v4/style.json?key=k",
  );
  assert.equal(
    maptilerStyleUrl(true, "k"),
    "https://api.maptiler.com/maps/topo-v4-dark/style.json?key=k",
  );
});

test("without a key the street map stays on OpenStreetMap", () => {
  assert.match(BASE_MAPS.street.url, /tile\.openstreetmap\.de/);
});
