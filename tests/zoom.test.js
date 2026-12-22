import { test } from "node:test";
import assert from "node:assert/strict";

function fakeStorage() {
  const data = new Map();
  return {
    getItem: (k) => (data.has(k) ? data.get(k) : null),
    setItem: (k, v) => data.set(k, String(v)),
  };
}

// A fresh copy of the module for every "app start", with the same storage.
const start = async (storage, current) => {
  globalThis.localStorage = storage;
  const { createZoomMemory } = await import(`../js/zoom.js?${Math.random()}`);
  return createZoomMemory(() => current.map);
};

test("every map keeps its own zoom, also after the app was closed and opened again", async () => {
  const storage = fakeStorage(),
    current = { map: "street" };
  let memory = await start(storage, current);
  memory.set("idle", 15.5);
  memory.set("nav", 17);
  current.map = "street3d";
  memory.set("idle", 14);
  current.map = "topo";
  memory.set("idle", 12);
  memory.set("nav", 16);

  // the app is closed and opened again
  current.map = "street";
  memory = await start(storage, current);
  assert.equal(memory.get("idle"), 15.5);
  assert.equal(memory.get("nav"), 17);
  current.map = "street3d";
  assert.equal(memory.get("idle"), 14);
  assert.equal(memory.get("nav"), null, "nothing chosen yet on this map");
  current.map = "topo";
  assert.equal(memory.get("idle"), 12);
  assert.equal(memory.get("nav"), 16);
});

test("a damaged or missing store gives no zoom instead of an error", async () => {
  const storage = fakeStorage();
  storage.setItem("kafferacer-zoom", "{not json");
  const memory = await start(storage, { map: "street" });
  assert.equal(memory.get("idle"), null);
  memory.set("idle", 99); // kept within the map's range
  assert.equal(memory.get("idle"), 19);
});
