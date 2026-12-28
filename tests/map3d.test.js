import test from "node:test";
import assert from "node:assert/strict";

// Minimal browser stand-ins: map3d.js only needs createElement and rAF.
const frames = [];
globalThis.requestAnimationFrame = (f) => frames.push(f);
globalThis.cancelAnimationFrame = () => {};
const el = () => ({
  className: "",
  innerHTML: "",
  style: {},
  dataset: {},
  listeners: {},
  addEventListener(t, f) {
    (this.listeners[t] ||= []).push(f);
  },
  remove() {},
  closest: () => null,
  querySelector: () => null,
});
globalThis.document = { createElement: el, head: { appendChild() {} } };
const tick = (n = 1) => {
  for (let i = 0; i < n; i++) frames.splice(0).forEach((f) => f());
};

const {
  PITCH,
  STYLE_DAY,
  STYLE_NIGHT,
  buildingLayer,
  createView3D,
  isRiderLocked,
  mlZoom,
  pitchFor,
  riderPadding,
} = await import("../js/map3d.js");

function fakeGl() {
  const gl = { maps: [], popups: [] };
  gl.Map = class {
    constructor(opts) {
      this.opts = opts;
      this.handlers = {};
      this.layers = [];
      this.sources = {};
      this.markers = [];
      this.jumps = [];
      this.styles = [opts.style];
      this.removed = false;
      this.touchZoomRotate = {
        rotation: true,
        enableRotation() {
          this.rotation = true;
        },
        disableRotation() {
          this.rotation = false;
        },
      };
      this.dragPan = {
        enabled: true,
        enable() {
          this.enabled = true;
        },
        disable() {
          this.enabled = false;
        },
      };
      this.zoom = opts.zoom;
      gl.maps.push(this);
    }
    on(e, f) {
      (this.handlers[e] ||= []).push(f);
    }
    emit(e, ev = {}) {
      (this.handlers[e] || []).forEach((f) => f(ev));
    }
    getStyle() {
      return {
        sources: { openmaptiles: { type: "vector" } },
        layers: [
          { id: "water", type: "fill" },
          { id: "label", type: "symbol" },
          ...this.layers,
        ],
      };
    }
    addLayer(l, before) {
      this.layers.push({ ...l, before });
    }
    getLayer(id) {
      return this.layers.find((l) => l.id === id);
    }
    addSource(id, s) {
      this.sources[id] = {
        ...s,
        setData: (d) => (this.sources[id].data = d),
      };
    }
    getSource(id) {
      return this.sources[id];
    }
    setStyle(url) {
      this.styles.push(url);
    }
    jumpTo(o) {
      this.jumps.push(o);
      if (o.zoom !== undefined) this.zoom = o.zoom;
    }
    getZoom() {
      return this.zoom;
    }
    getContainer() {
      return { clientWidth: 400, clientHeight: 800 };
    }
    unproject([x, y]) {
      return { lat: 60 + y / 1000, lng: 24 + x / 1000 };
    }
    resize() {}
    remove() {
      this.removed = true;
    }
  };
  gl.Marker = class {
    constructor(opts) {
      this.opts = opts;
      this.handlers = {};
      this.lngLat = null;
    }
    setLngLat(v) {
      this.lngLat = v;
      return this;
    }
    getLngLat() {
      return { lng: this.lngLat[0], lat: this.lngLat[1] };
    }
    setRotation(r) {
      this.rotation = r;
    }
    addTo(map) {
      this.map = map;
      map.markers.push(this);
      return this;
    }
    remove() {
      if (this.map)
        this.map.markers = this.map.markers.filter((m) => m !== this);
    }
    on(e, f) {
      this.handlers[e] = f;
    }
  };
  gl.Popup = class {
    constructor(opts) {
      this.opts = opts;
      this.handlers = {};
      this.button = { dataset: { remove: "2" }, listeners: {} };
      this.button.addEventListener = (t, f) => (this.button.listeners[t] = f);
      this.svButton = { dataset: { streetview: "2" }, listeners: {} };
      this.svButton.addEventListener = (t, f) =>
        (this.svButton.listeners[t] = f);
      gl.popups.push(this);
    }
    setLngLat() {
      return this;
    }
    setHTML(h) {
      this.html = h;
      return this;
    }
    addTo() {
      return this;
    }
    on(e, f) {
      this.handlers[e] = f;
    }
    getElement() {
      return {
        querySelector: (sel) =>
          sel === "[data-streetview]" ? this.svButton : this.button,
      };
    }
    remove() {
      this.handlers.close?.();
    }
  };
  return gl;
}

function setup(overrides = {}) {
  const gl = fakeGl();
  const calls = {
    setView: [],
    setZoom: [],
    click: [],
    dragstart: 0,
    select: [],
    moved: [],
    removed: [],
    streetview: [],
  };
  const leaflet = {
    center: { lat: 60.2, lng: 24.7 },
    zoom: 16,
    bearing: 0,
    point: { x: 0, y: 0 },
    getCenter() {
      return this.center;
    },
    getZoom() {
      return this.zoom;
    },
    getBearing() {
      return this.bearing;
    },
    getSize: () => ({ x: 400, y: 800 }),
    latLngToContainerPoint() {
      return this.point;
    },
    setView: (c, z, o) => calls.setView.push({ c, z, o }),
    setZoom: (z, o) => calls.setZoom.push({ z, o }),
  };
  let rider = null,
    mode = "still";
  const host = { hidden: true, clientWidth: 400, clientHeight: 800 };
  const view = createView3D({
    host,
    map: leaflet,
    loader: overrides.loader ?? (async () => gl),
    hooks: {
      mode: () => mode,
      visibleSize: () => ({ x: 400, y: 800 }),
      riderOffsetY: () => 160,
      rider: () => rider,
      onClick: (p) => calls.click.push(p),
      onUserDrag: () => calls.dragstart++,
      onStopMove: (i, lat, lng) => calls.moved.push([i, lat, lng]),
      onStopSelect: (on) => calls.select.push(on),
      onStopRemove: (i) => calls.removed.push(i),
      onStopStreetView: (i) => calls.streetview.push(i),
      cameraHtml: "<svg></svg>",
    },
  });
  return {
    gl,
    calls,
    leaflet,
    host,
    view,
    setRider: (r) => (rider = r),
    setMode: (m) => (mode = m),
  };
}
async function ready(t) {
  const p = t.view.enable();
  await Promise.resolve();
  await Promise.resolve();
  const ml = t.gl.maps.at(-1);
  ml.emit("style.load");
  assert.equal(await p, true);
  return ml;
}

test("3D helpers: zoom offset, tilt per mode, rider padding, lock check", () => {
  assert.equal(mlZoom(17), 16);
  assert.equal(pitchFor("nav"), PITCH.nav);
  assert.equal(pitchFor("idle"), PITCH.idle);
  assert.equal(pitchFor("nonsense"), PITCH.still);
  assert.deepEqual(riderPadding(160), {
    top: 320,
    bottom: 0,
    left: 0,
    right: 0,
  });
  assert.equal(isRiderLocked(5, 165, 160, 800), true);
  assert.equal(isRiderLocked(0, 400, 160, 800), false, "dragged away");
});

test("3D buildings are added only when the style has none", () => {
  const style = {
    sources: { ofm: { type: "vector" }, sat: { type: "raster" } },
    layers: [
      { id: "bg", type: "background" },
      { id: "labels", type: "symbol" },
    ],
  };
  const b = buildingLayer(style);
  assert.equal(b.layer.type, "fill-extrusion");
  assert.equal(b.layer.source, "ofm");
  assert.equal(b.layer["source-layer"], "building");
  assert.equal(b.before, "labels", "buildings stay under the labels");
  assert.equal(
    buildingLayer({
      ...style,
      layers: [...style.layers, { id: "b3d", type: "fill-extrusion" }],
    }),
    null,
  );
  assert.equal(buildingLayer({ sources: {}, layers: [] }), null);
});

test("enable: builds the map, adds buildings and the route lines", async () => {
  const t = setup();
  const ml = await ready(t);
  assert.equal(t.host.hidden, false);
  assert.equal(ml.opts.style, STYLE_DAY);
  assert.equal(ml.opts.dragRotate, false);
  assert.equal(ml.opts.zoom, 15, "one level below Leaflet's 16");
  assert.ok(ml.getLayer("rf-buildings-3d"));
  assert.ok(ml.getLayer("rf-route-casing"));
  assert.ok(ml.getLayer("rf-route-core"));
  assert.equal(ml.getLayer("rf-route-core").paint["line-width"], 10);
  const f = {
    type: "Feature",
    geometry: { type: "LineString", coordinates: [] },
  };
  t.view.setRoute(f);
  assert.deepEqual(ml.sources["rf-route"].data.features, [f]);
  t.view.setRoute(null);
  assert.deepEqual(ml.sources["rf-route"].data.features, []);
});

test("enable: false when the library cannot load or the style fails", async () => {
  const a = setup({
    loader: async () => {
      throw Error("offline");
    },
  });
  assert.equal(await a.view.enable(), false);

  const b = setup();
  const p = b.view.enable();
  await Promise.resolve();
  await Promise.resolve();
  const ml = b.gl.maps.at(-1);
  ml.emit("error", { error: Error("style 404") });
  assert.equal(await p, false);
  assert.equal(ml.removed, true, "GL context freed");
  assert.equal(b.host.hidden, true);
});

test("tile errors while riding do not drop the 3D map", async () => {
  const t = setup();
  const ml = await ready(t);
  ml.emit("error", { error: Error("tile 503"), tile: {}, sourceId: "x" });
  ml.emit("error", { error: Error("glyph"), sourceId: undefined });
  assert.equal(ml.removed, false);
});

test("night uses the dark style; a missing dark style falls back to day", async () => {
  const t = setup();
  t.view.setNight(true);
  const p = t.view.enable();
  await Promise.resolve();
  await Promise.resolve();
  const ml = t.gl.maps.at(-1);
  assert.equal(ml.opts.style, STYLE_NIGHT);
  ml.emit("error", { error: Error("404") }); // dark style missing
  assert.deepEqual(ml.styles, [STYLE_NIGHT, STYLE_DAY]);
  ml.emit("style.load");
  assert.equal(await p, true);
  t.view.setNight(false);
  assert.equal(ml.styles.length, 2, "already on the day style");
});

test("camera follows Leaflet: zoom - 1, heading, tilt eases to the mode", async () => {
  const t = setup();
  const ml = await ready(t);
  t.leaflet.bearing = -90; // the app calls setBearing(-heading): heading 90
  t.setMode("nav");
  tick(40);
  const last = ml.jumps.at(-1);
  assert.deepEqual(last.center, [24.7, 60.2]);
  assert.equal(last.zoom, 15);
  assert.equal(last.bearing, 90);
  assert.equal(last.pitch, PITCH.nav);
  assert.deepEqual(last.padding, { top: 0, bottom: 0, left: 0, right: 0 });
  assert.equal(ml.dragPan.enabled, false, "no panning while navigating");
  t.setMode("still");
  tick(1);
  assert.equal(ml.dragPan.enabled, true);
});

test("rider at the usual spot: camera centres on the rider with padding", async () => {
  const t = setup();
  const ml = await ready(t);
  t.setRider({ lat: 60.21, lng: 24.71, dir: 135 });
  t.leaflet.point = { x: 200, y: 560 }; // 160 px under the middle: locked
  tick(1);
  const last = ml.jumps.at(-1);
  assert.deepEqual(last.center, [24.71, 60.21]);
  assert.equal(last.padding.top, 320, "puts the rider at 0.7 of the height");
  const arrow = ml.markers.find((m) => m.opts.element.className === "rider3d");
  assert.equal(arrow.rotation, 135);
  assert.equal(arrow.opts.rotationAlignment, "map");

  t.leaflet.point = { x: 200, y: 100 }; // dragged away: follow Leaflet again
  tick(1);
  assert.deepEqual(ml.jumps.at(-1).center, [24.7, 60.2]);
  assert.equal(ml.jumps.at(-1).padding.top, 0);
});

test("navigating: the 3D camera stays on the rider even when the 2D camera lags", async () => {
  const t = setup();
  const ml = await ready(t);
  t.setRider({ lat: 60.21, lng: 24.71, dir: 0 });
  t.setMode("nav");
  t.leaflet.point = { x: 200, y: 100 }; // the 2D camera is far behind
  tick(1);
  const last = ml.jumps.at(-1);
  assert.deepEqual(last.center, [24.71, 60.21], "pinned to the rider");
  assert.equal(last.padding.top, 320, "at the usual spot of the screen");
  t.setMode("still"); // not navigating: it follows Leaflet again
  tick(1);
  assert.deepEqual(ml.jumps.at(-1).center, [24.7, 60.2]);
});

test("dragging the 3D map hands the view back to Leaflet", async () => {
  const t = setup();
  const ml = await ready(t);
  tick(1);
  const jumps = ml.jumps.length;
  ml.emit("movestart", { originalEvent: {} });
  ml.emit("dragstart", { originalEvent: {} });
  ml.zoom = 15.5;
  ml.emit("move", { originalEvent: {} });
  assert.equal(t.calls.dragstart, 1, "idle follow gets paused");
  assert.deepEqual(t.calls.setView.at(-1).c, [60.4, 24.2]);
  assert.equal(t.calls.setView.at(-1).z, 16.5);
  t.leaflet.zoom = 7;
  tick(2);
  assert.equal(ml.jumps.length, jumps, "no overwrite while the finger is down");
  ml.emit("moveend");
  tick(1);
  assert.ok(ml.jumps.length > jumps, "back in sync afterwards");
});

test("pinch zoom with the rider locked changes only the zoom", async () => {
  const t = setup();
  const ml = await ready(t);
  t.setRider({ lat: 60.21, lng: 24.71, dir: 0 });
  t.leaflet.point = { x: 200, y: 560 };
  ml.emit("movestart", { originalEvent: {} });
  ml.zoom = 16;
  ml.emit("move", { originalEvent: {} });
  assert.equal(t.calls.setView.length, 0);
  assert.deepEqual(t.calls.setZoom.at(-1), { z: 17, o: { animate: false } });
});

test("a twist with the rider locked turns the map; navigation keeps the bearing", async () => {
  const t = setup();
  const ml = await ready(t);
  const turned = [];
  t.leaflet.setBearing = (b) => turned.push(b);
  ml.getBearing = () => 30;
  t.setRider({ lat: 60.21, lng: 24.71, dir: 0 });
  t.leaflet.point = { x: 200, y: 560 };
  ml.emit("movestart", { originalEvent: {} });
  ml.emit("move", { originalEvent: {} });
  assert.deepEqual(turned, [-30]);
  assert.equal(t.calls.setView.length, 0, "only zoom and bearing");
  ml.emit("moveend");
  t.setMode("nav");
  tick(1);
  turned.length = 0;
  ml.emit("movestart", { originalEvent: {} });
  ml.emit("move", { originalEvent: {} });
  assert.deepEqual(turned, []);
  assert.equal(ml.touchZoomRotate.rotation, false);
});

test("while the 3D map shows, Leaflet takes fractional zooms (no snap back)", async () => {
  const t = setup();
  t.leaflet.options = { zoomSnap: 1 };
  const ml = await ready(t);
  assert.equal(t.leaflet.options.zoomSnap, 0);
  assert.equal(ml.opts.maxZoom, 18);
  t.view.disable();
  assert.equal(t.leaflet.options.zoomSnap, 1);
});

test("taps become map clicks, except on pins and popups", async () => {
  const t = setup();
  const ml = await ready(t);
  ml.emit("click", { lngLat: { lat: 60.1, lng: 24.9 }, originalEvent: {} });
  assert.deepEqual(t.calls.click, [{ lat: 60.1, lng: 24.9 }]);
  ml.emit("click", {
    lngLat: { lat: 1, lng: 2 },
    originalEvent: { target: { closest: () => ({}) } },
  });
  assert.equal(t.calls.click.length, 1);
});

test("waypoint pins: draggable when allowed, popup selects, remove button", async () => {
  const t = setup();
  const ml = await ready(t);
  t.view.setStops([
    {
      index: 1,
      lat: 60.3,
      lon: 24.8,
      number: 1,
      html: "<b>x</b>",
      draggable: true,
    },
    {
      index: 2,
      lat: 60.4,
      lon: 24.9,
      number: 2,
      html: "<b>y</b>",
      draggable: false,
    },
  ]);
  const pins = ml.markers.filter((m) => m.opts.element.className === "pin3d");
  assert.equal(pins.length, 2);
  assert.equal(pins[0].opts.draggable, true);
  assert.equal(pins[1].opts.draggable, false);
  assert.match(pins[0].opts.element.innerHTML, />1</);

  pins[0].handlers.dragstart();
  pins[0].lngLat = [24.81, 60.31];
  pins[0].handlers.dragend();
  assert.deepEqual(t.calls.select, [true, false]);
  assert.deepEqual(t.calls.moved, [[1, 60.31, 24.81]]);

  t.calls.select.length = 0;
  pins[1].opts.element.listeners.click[0]({ stopPropagation() {} });
  const popup = t.gl.popups.at(-1);
  assert.equal(popup.html, "<b>y</b>");
  assert.deepEqual(t.calls.select, [true]);
  popup.button.listeners.click({ currentTarget: popup.button });
  assert.deepEqual(t.calls.removed, [2]);
  popup.svButton.listeners.click({
    currentTarget: { dataset: { streetview: "2" } },
  });
  assert.deepEqual(t.calls.streetview, [2]);
  popup.handlers.close();
  assert.deepEqual(t.calls.select, [true, false]);

  t.view.setStops([]);
  assert.equal(
    ml.markers.some((m) => m.opts.element.className === "pin3d"),
    false,
  );
});

test("speed camera icons are drawn as map markers", async () => {
  const t = setup();
  const ml = await ready(t);
  t.view.setCameras([
    { lat: 60.1, lon: 24.5, title: "Speed camera · limit 80" },
  ]);
  const cam = ml.markers.find((m) =>
    m.opts.element.className.includes("cam3d"),
  );
  assert.deepEqual(cam.lngLat, [24.5, 60.1]);
  assert.equal(cam.opts.element.innerHTML, "<svg></svg>");
  assert.equal(cam.opts.element.title, "Speed camera · limit 80");
});

test("things set before the map is ready are drawn when it is", async () => {
  const t = setup();
  t.view.setStops([
    { index: 1, lat: 60.3, lon: 24.8, number: 1, html: "", draggable: false },
  ]);
  t.view.setRoute({ type: "Feature" });
  const ml = await ready(t);
  assert.equal(
    ml.markers.filter((m) => m.opts.element.className === "pin3d").length,
    1,
  );
  assert.equal(ml.sources["rf-route"].data.features.length, 1);
});

test("disable frees the GL context and a pending enable resolves false", async () => {
  const t = setup();
  const p = t.view.enable();
  await Promise.resolve();
  await Promise.resolve();
  const ml = t.gl.maps.at(-1);
  t.view.disable();
  assert.equal(await p, false);
  assert.equal(ml.removed, true);
  assert.equal(t.host.hidden, true);
  // and it can be turned on again
  const again = t.view.enable();
  await Promise.resolve();
  await Promise.resolve();
  t.gl.maps.at(-1).emit("style.load");
  assert.equal(await again, true);
});
