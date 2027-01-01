import { test } from "node:test";
import assert from "node:assert/strict";

// The least of a browser the fuel module touches
const elements = {};
globalThis.document = {
  querySelector: (s) => (elements[s] ??= { onclick: null, hidden: false }),
};
const marker = () => {
  const m = { bindTooltip: () => m, on: () => m };
  return m;
};
const iconMarker = marker;
globalThis.L = {
  divIcon: (o) => o,
  marker,
  layerGroup: (list) => ({ list, addTo: () => ({ list }) }),
};
const { createFuelStations } = await import("../js/fuel.js");
const { createFuelTileStore, fuelBlockOf, fuelTileId } =
  await import("../js/fuel-cache.js");

function fakeMap(view) {
  const handlers = {};
  const bounds = (b) => ({
    getSouth: () => b.south,
    getNorth: () => b.north,
    getWest: () => b.west,
    getEast: () => b.east,
    contains: ([lat, lon]) =>
      lat >= b.south && lat <= b.north && lon >= b.west && lon <= b.east,
    pad(r) {
      const h = (b.north - b.south) * r,
        w = (b.east - b.west) * r;
      return bounds({
        south: b.south - h,
        north: b.north + h,
        west: b.west - w,
        east: b.east + w,
      });
    },
  });
  return {
    view,
    zoom: 14,
    getBounds: function () {
      return bounds(this.view);
    },
    getZoom() {
      return this.zoom;
    },
    on: (e, fn) => (handlers[e] = fn),
    removeLayer() {},
    fire: () => handlers["moveend zoomend"](),
  };
}
function memoryBackend() {
  const rows = new Map();
  return {
    rows,
    get: async (ids) =>
      new Map(ids.filter((i) => rows.has(i)).map((i) => [i, rows.get(i)])),
    put: async (id, v) => void rows.set(id, v),
    remove: async () => {},
    all: async () => [],
  };
}
const HELSINKI = { south: 60.16, west: 24.9, north: 60.19, east: 24.97 };
const station = (id, lat, lon) => ({ id, lat, lon, brand: "neste", name: "" });
const world = [station(1, 60.17, 24.93), station(2, 60.41, 25.51)];
// a fake of what the Worker answers: the stations inside the box asked for
const fakeFetch = () => {
  const asked = [];
  return {
    asked,
    fetchBox: async (box) => {
      asked.push(box);
      return world.filter(
        (f) =>
          f.lat >= box.south &&
          f.lat <= box.north &&
          f.lon >= box.west &&
          f.lon <= box.east,
      );
    },
  };
};
const settle = () => new Promise((r) => setTimeout(r, 30));
const make = (map, store, fetchBox) =>
  createFuelStations({
    map,
    view3d: {
      shown: [],
      setStations(l) {
        this.shown = l;
      },
    },
    isNavigating: () => false,
    iconMarker,
    navigateTo() {},
    store,
    fetchBox,
  });

test("scrolling fetches the blocks on screen once, and a new visit uses the device's copy", async () => {
  const backend = memoryBackend(),
    net = fakeFetch(),
    map = fakeMap({ ...HELSINKI });
  const a = make(map, createFuelTileStore({ backend }), net.fetchBox);
  await a.update();
  await settle();
  assert.ok(net.asked.length >= 1);
  assert.equal(a.get(1).id, 1); // a station is known
  const first = net.asked.length;
  // scrolling a little inside what is already stored asks for nothing
  map.view = { south: 60.165, west: 24.905, north: 60.185, east: 24.96 };
  await a.update();
  await settle();
  assert.equal(net.asked.length, first);
  // the app is started again: nothing is asked, the station is there at once
  const net2 = fakeFetch();
  const b = make(
    fakeMap({ ...HELSINKI }),
    createFuelTileStore({ backend }),
    net2.fetchBox,
  );
  await b.update();
  await settle();
  assert.equal(net2.asked.length, 0);
  assert.equal(b.get(1).id, 1);
  // every tile of the block was stored, also the ones without stations
  assert.ok(backend.rows.size >= 16);
  assert.ok(backend.rows.has(fuelTileId(60.17, 24.93)));
});

test("driving: the tiles ahead are fetched before the map shows them", async () => {
  const net = fakeFetch(),
    map = fakeMap({ ...HELSINKI });
  const fuel = make(map, createFuelTileStore({ backend: null }), net.fetchBox);
  await fuel.prefetch([
    [60.17, 24.93],
    [60.41, 25.51],
  ]);
  const blocks = new Set(
    net.asked.map((b) => fuelBlockOf(fuelTileId(b.south, b.west))),
  );
  assert.ok(blocks.has(fuelBlockOf(fuelTileId(60.17, 24.93))));
  assert.ok(blocks.has(fuelBlockOf(fuelTileId(60.41, 25.51))));
  assert.equal(fuel.get(2).id, 2); // known although never on screen
  // asking again for the same place within a moment does nothing
  const n = net.asked.length;
  await fuel.prefetch([[60.17, 24.93]]);
  assert.equal(net.asked.length, n);
});

test("a failed request is not stored and is not repeated at once", async () => {
  const backend = memoryBackend();
  let t = 1_000_000,
    fail = true;
  const asked = [];
  const fetchBox = async (box) => {
    asked.push(box);
    if (fail) throw Error("offline");
    return [station(1, 60.17, 24.93)];
  };
  const map = fakeMap({ ...HELSINKI });
  const fuel = make(
    map,
    createFuelTileStore({ backend, now: () => t }),
    fetchBox,
  );
  await fuel.update();
  await settle();
  assert.equal(backend.rows.size, 0); // nothing wrong was remembered
  assert.equal(fuel.get(1), undefined);
  fail = false;
  await fuel.update(); // too soon: the failed blocks wait a little
  await settle();
  assert.equal(backend.rows.size, 0);
});
