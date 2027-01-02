// Streetmap 3D: the street map as a tilted, 3D view with extruded buildings.
//
// Leaflet stays the "brain" of the app (camera maths, navigation, taps). This
// view is a MapLibre GL canvas that sits under Leaflet's controls and mirrors
// the Leaflet camera (centre, zoom, heading) with a pitch added. Route line,
// waypoint pins, speed cameras and the rider arrow are drawn again in MapLibre
// because Leaflet's flat overlays cannot follow a tilted map.
//
// MapLibre is loaded on demand, so the other two maps cost nothing. If it (or
// the OpenFreeMap tiles) cannot be loaded, enable() resolves to false and the
// app stays on the flat street map.

import {
  MAPTILER_ATTRIBUTION,
  MAPTILER_KEY,
  maptiler3DStyleUrl,
  maptilerTerrainUrl,
} from "./config.js";

export const MAPLIBRE_VERSION = "5.24.2";
// MapLibre 5 still has a script-tag build (dist/maplibre-gl.js); MapLibre 6
// ships only as an ES module (dist/maplibre-gl.mjs). The loader handles both.
export const MAPLIBRE_JS = `https://unpkg.com/maplibre-gl@${MAPLIBRE_VERSION}/dist/maplibre-gl.js`;
export const MAPLIBRE_CSS = `https://unpkg.com/maplibre-gl@${MAPLIBRE_VERSION}/dist/maplibre-gl.css`;
// MapTiler Topo when a key is set in config.js, OpenFreeMap otherwise.
export const STYLE_DAY = MAPTILER_KEY
  ? maptiler3DStyleUrl(false)
  : "https://tiles.openfreemap.org/styles/liberty";
export const STYLE_NIGHT = MAPTILER_KEY
  ? maptiler3DStyleUrl(true)
  : "https://tiles.openfreemap.org/styles/dark";
export const ATTRIBUTION = MAPTILER_KEY
  ? MAPTILER_ATTRIBUTION
  : '<a href="https://openfreemap.org" target="_blank" rel="noopener">OpenFreeMap</a> ' +
    '© <a href="https://openmaptiles.org/" target="_blank" rel="noopener">OpenMapTiles</a> ' +
    'Data from <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>';
export const MAX_PIXEL_RATIO = 2;
export const LOAD_TIMEOUT_MS = 15000;

// Camera tilt in degrees: navigating, idle with the map turning, standing still.
export const PITCH = { nav: 60, idle: 60, still: 60 };
// Leaflet draws 256 px tiles, MapLibre 512 px tiles: the same scale is one
// zoom level lower in MapLibre.
export const mlZoom = (leafletZoom) => leafletZoom - 1;
export const leafletZoom = (zoom) => zoom + 1;
export const pitchFor = (mode) => PITCH[mode] ?? PITCH.still;
// MapLibre padding that puts the map centre (and so the rider) `offsetY`
// pixels below the middle of the screen.
export const riderPadding = (offsetY) => ({
  top: Math.max(0, offsetY * 2),
  bottom: 0,
  left: 0,
  right: 0,
});
const NO_PADDING = { top: 0, bottom: 0, left: 0, right: 0 };
// Is the rider where the 2D camera puts it? Then the 3D camera pins the rider
// to the same spot; if the rider dragged the map away it follows Leaflet.
export function isRiderLocked(dx, dy, offsetY, height) {
  return Math.hypot(dx, dy - offsetY) < Math.max(70, height * 0.15);
}
const normalizeBearing = (b) => ((b % 360) + 360) % 360;

// Extruded buildings for styles that only draw flat ones. Returns null when
// the style already has 3D layers or no vector source to take buildings from.
export function buildingLayer(style, night = false) {
  const layers = style?.layers || [];
  if (layers.some((l) => l.type === "fill-extrusion")) return null;
  const source = Object.keys(style?.sources || {}).find(
    (k) => style.sources[k].type === "vector",
  );
  if (!source) return null;
  const before = layers.find((l) => l.type === "symbol")?.id;
  const height = ["coalesce", ["get", "render_height"], 8];
  return {
    before,
    layer: {
      id: "rf-buildings-3d",
      type: "fill-extrusion",
      source,
      "source-layer": "building",
      minzoom: 13,
      filter: ["!=", ["get", "hide_3d"], true],
      paint: {
        "fill-extrusion-color": [
          "interpolate",
          ["linear"],
          height,
          0,
          night ? "#3b4540" : "#e6dfd2",
          80,
          night ? "#59655f" : "#c4bdae",
        ],
        "fill-extrusion-height": height,
        "fill-extrusion-base": ["coalesce", ["get", "render_min_height"], 0],
        "fill-extrusion-opacity": 0.92,
      },
    },
  };
}

let loading = null;
function addStylesheet(href) {
  const el = document.createElement("link");
  Object.assign(el, { rel: "stylesheet", href });
  document.head.appendChild(el);
}
function addScript(src) {
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    Object.assign(script, { src, async: true });
    script.onload = () => resolve(globalThis.maplibregl);
    script.onerror = () => {
      script.remove?.();
      reject(Error("MapLibre could not be loaded"));
    };
    document.head.appendChild(script);
  });
}
// Loads MapLibre GL JS (and its stylesheet) once; resolves to the library.
// `importer` / `scripter` are only replaced by tests.
export function loadMapLibre(
  importer = (url) => import(url),
  scripter = addScript,
) {
  if (globalThis.maplibregl) return Promise.resolve(globalThis.maplibregl);
  if (loading) return loading;
  loading = (async () => {
    addStylesheet(MAPLIBRE_CSS);
    const lib = MAPLIBRE_JS.endsWith(".mjs")
      ? await importer(MAPLIBRE_JS)
      : await scripter(MAPLIBRE_JS);
    if (!lib?.Map) throw Error("MapLibre did not initialise");
    return lib;
  })().catch((e) => {
    loading = null; // allow a retry when back online
    throw e;
  });
  return loading;
}

// hooks:
//   mode()            "nav" | "idle" | "still": decides the tilt
//   visibleSize()     {x, y} of the part of the screen the map covers
//   riderOffsetY()    pixels the rider sits below the screen centre
//   rider()           {lat, lng, dir} of the live location, or null
//   isNight()         use the dark style
//   onClick(latlng)   tap on the map
//   onUserDrag()      the rider started dragging the 3D map
//   onUserMove()      the rider is moving or zooming the 3D map (zoom is remembered)
//   onStopMove(index, lat, lng), onStopSelect(selected), onStopRemove(index), onStopStreetView(index)
//   cameraHtml        markup of the speed camera icon
// `map` is the Leaflet map.
const STILL_POLL_MS = 250;
const WAKE_EVENTS = "movestart zoomstart move zoom rotate";

export function createView3D({ host, map, hooks, loader = loadMapLibre }) {
  let gl = null,
    ml = null,
    ready = false,
    enabled = false,
    token = 0,
    frame = 0,
    timer = 0, // the slow look while standing still
    night = false,
    usingStyle = null,
    pitch = PITCH.still,
    lastKey = "",
    panning = false, // a finger is dragging the map: no rider lock then
    gestureOff = null; // removes the hand-gesture listeners
  let riderAt = "";
  let stops = [],
    route = null,
    cams = [],
    stopMarkers = [],
    camMarkers = [],
    stations = [],
    stationMarkers = [],
    traffic = [],
    trafficMarkers = [],
    riders = [],
    riderPins = [],
    riderMarker = null,
    demSource = "",
    reclampTimer = 0,
    popup = null,
    resizeObserver = null,
    onReady = null,
    onFail = null,
    failTimer = 0,
    pending = null;

  const styleUrl = () => (night ? STYLE_NIGHT : STYLE_DAY);

  function fail(error) {
    clearTimeout(failTimer);
    const reject = onFail;
    onReady = onFail = null;
    teardown();
    reject?.(error);
  }

  function teardown() {
    gestureOff?.();
    gestureOff = null;
    freeZoom(false);
    enabled = false;
    ready = false;
    cancelAnimationFrame(frame);
    clearTimeout(timer);
    frame = timer = 0;
    clearTimeout(reclampTimer);
    reclampTimer = 0;
    demSource = "";
    map.off?.(WAKE_EVENTS, wake);
    clearMarkers();
    resizeObserver?.disconnect();
    resizeObserver = null;
    if (ml) {
      try {
        ml.remove();
      } catch {}
      ml = null;
    }
    usingStyle = null;
    lastKey = "";
    host.hidden = true;
  }

  // Markers stay fully opaque. MapLibre fades a marker it believes is behind
  // terrain (to 20 %), and it finds that out by reading the terrain depth at
  // the marker's screen position; with the canvas drawn at a lower pixel
  // ratio than the screen's that reading lands in the wrong place and the
  // rider arrow and icons come out see-through.
  function newMarker(options) {
    const m = new gl.Marker(options);
    m.setOpacity?.("1", "1");
    return m;
  }

  function clearMarkers() {
    popup?.remove();
    popup = null;
    stopMarkers.forEach((m) => m.remove());
    camMarkers.forEach((m) => m.remove());
    stationMarkers.forEach((m) => m.remove());
    trafficMarkers.forEach((m) => m.remove());
    riderPins.forEach((m) => m.remove());
    riderMarker?.remove();
    stopMarkers = [];
    camMarkers = [];
    stationMarkers = [];
    trafficMarkers = [];
    riderPins = [];
    riderMarker = null;
    riderAt = "";
  }

  // Leaflet rounds every zoom it is given to whole levels (zoomSnap 1), so a
  // pinch on the 3D map was snapped back to the old level when the fingers
  // lifted. While the 3D map shows, Leaflet takes fractional zooms.
  let savedSnap;
  function freeZoom(on) {
    if (!map.options) return;
    if (on) {
      if (savedSnap === undefined) savedSnap = map.options.zoomSnap;
      map.options.zoomSnap = 0;
    } else if (savedSnap !== undefined) {
      map.options.zoomSnap = savedSnap;
      savedSnap = undefined;
    }
  }

  function build() {
    host.hidden = false;
    freeZoom(true);
    const c = map.getCenter();
    usingStyle = styleUrl();
    ml = new gl.Map({
      container: host,
      style: usingStyle,
      center: [c.lng, c.lat],
      zoom: mlZoom(map.getZoom()),
      bearing: normalizeBearing(-(map.getBearing?.() ?? 0)),
      pitch,
      maxPitch: 70,
      maxZoom: mlZoom(map.getMaxZoom?.() ?? 19), // Leaflet's limit, or the pinch snaps back
      // The camera lives in Leaflet and fingers drive it directly (see
      // bindGestures), so none of MapLibre's own camera handlers are used.
      dragPan: false,
      dragRotate: false,
      scrollZoom: false,
      touchZoomRotate: false,
      doubleClickZoom: false,
      boxZoom: false,
      keyboard: false,
      pitchWithRotate: false,
      touchPitch: false,
      attributionControl: false,
      fadeDuration: 0,
      // Phones run out of GPU memory first (a Nokia X30 has a 1080x2400
      // screen and loses the WebGL context, taking Chrome down, when it does):
      // draw at most twice the CSS size, without antialiasing, and keep fewer
      // zoom levels of tiles.
      pixelRatio: Math.min(globalThis.devicePixelRatio || 1, MAX_PIXEL_RATIO),
      canvasContextAttributes: { antialias: false },
      maxTileCacheZoomLevels: 2,
    });
    ml.on("style.load", onStyleLoad);
    // Elevation tiles arriving after the camera stopped change where the
    // ground is: markers are put on it again then.
    ml.on("sourcedata", (e) => {
      if (
        demSource &&
        e?.sourceId === demSource &&
        (e.tile || e.isSourceLoaded)
      )
        scheduleReclamp();
    });
    ml.on("idle", () => demSource && scheduleReclamp());
    ml.on("error", onError);
    ml.on("click", onMapClick);
    gestureOff = bindGestures();
    map.on?.(WAKE_EVENTS, wake);
    if (typeof ResizeObserver !== "undefined") {
      resizeObserver = new ResizeObserver(() => {
        ml?.resize();
        wake(); // a new size is a change to show
      });
      resizeObserver.observe(host);
    }
    failTimer = setTimeout(
      () => fail(Error("3D map timed out")),
      LOAD_TIMEOUT_MS,
    );
  }

  // The ground under the markers. MapLibre puts markers (rider arrow, pins,
  // cameras) on the terrain when there is one, so on a hilly road they stay
  // on the road line instead of floating off it as the view is tilted. Styles
  // that come with terrain keep theirs; otherwise elevation tiles are added.
  function ensureTerrain() {
    demSource = "";
    if (!ml?.setTerrain) return;
    try {
      const own = ml.getTerrain?.();
      if (own?.source) {
        demSource = own.source;
        return;
      }
      const sources = ml.getStyle?.()?.sources || {};
      let id = Object.keys(sources).find(
        (k) => sources[k].type === "raster-dem",
      );
      if (!id) {
        const key = (() => {
          try {
            return new URL(usingStyle).searchParams.get("key") || MAPTILER_KEY;
          } catch {
            return MAPTILER_KEY;
          }
        })();
        if (!key) return;
        id = "rf-dem";
        if (!ml.getSource(id))
          ml.addSource(id, {
            type: "raster-dem",
            url: maptilerTerrainUrl(key),
            tileSize: 256,
          });
      }
      ml.setTerrain({ source: id, exaggeration: 1 });
      demSource = id;
    } catch {
      demSource = ""; // flat map: the markers stay where they were
    }
  }
  function allMarkers() {
    return [
      riderMarker,
      ...stopMarkers,
      ...camMarkers,
      ...stationMarkers,
      ...trafficMarkers,
      ...riderPins,
    ].filter(Boolean);
  }
  function reclamp() {
    reclampTimer = 0;
    if (!ml) return;
    for (const m of allMarkers()) m.setLngLat(m.getLngLat()); // projects again
    wake();
  }
  function scheduleReclamp() {
    if (reclampTimer) return;
    reclampTimer = setTimeout(reclamp, 120);
    reclampTimer?.unref?.(); // (tests)
  }

  function onStyleLoad() {
    clearTimeout(failTimer);
    ensureTerrain();
    installLayers();
    if (!ready) {
      ready = true;
      const resolve = onReady;
      onReady = onFail = null;
      renderStops();
      renderCameras();
      renderStations();
      renderTraffic();
      resolve?.(true);
    }
  }

  function onError(e) {
    // Tile and glyph hiccups while riding are normal; only a style that cannot
    // be loaded at all means the 3D map is unusable.
    if (ready || e?.tile || e?.sourceId) return;
    if (night && usingStyle === STYLE_NIGHT) {
      night = false; // no dark style available: use the daylight one
      usingStyle = STYLE_DAY;
      ml.setStyle(STYLE_DAY, { diff: false });
      return;
    }
    fail(e?.error || Error("3D map style failed"));
  }

  function installLayers() {
    if (!ml) return;
    const style = ml.getStyle?.();
    const b = buildingLayer(style, night);
    if (b && !ml.getLayer("rf-buildings-3d")) ml.addLayer(b.layer, b.before);
    if (!ml.getSource("rf-route"))
      ml.addSource("rf-route", { type: "geojson", data: routeData() });
    if (!ml.getLayer("rf-route-casing"))
      ml.addLayer({
        id: "rf-route-casing",
        type: "line",
        source: "rf-route",
        layout: { "line-cap": "round", "line-join": "round" },
        paint: {
          "line-color": "#152018",
          "line-width": 12,
          "line-opacity": 0.3,
        },
      });
    if (!ml.getLayer("rf-route-core"))
      ml.addLayer({
        id: "rf-route-core",
        type: "line",
        source: "rf-route",
        layout: { "line-cap": "round", "line-join": "round" },
        paint: {
          "line-color": "#0719b8",
          "line-width": 10,
          "line-opacity": 0.98,
        },
      });
  }

  const routeData = () =>
    route
      ? { type: "FeatureCollection", features: [route] }
      : { type: "FeatureCollection", features: [] };

  function onMapClick(e) {
    const t = e.originalEvent?.target;
    if (t?.closest?.(".pin3d, .cam3d, .rider3d, .maplibregl-popup")) return;
    hooks.onClick?.({ lat: e.lngLat.lat, lng: e.lngLat.lng });
  }

  function currentRider() {
    const r = hooks.rider?.();
    return r && Number.isFinite(r.lat) && Number.isFinite(r.lng) ? r : null;
  }

  // Is the 2D camera keeping the rider at the usual spot of the screen?
  function isLocked() {
    const r = currentRider();
    if (!r) return false;
    const size = map.getSize(),
      p = map.latLngToContainerPoint([r.lat, r.lng]),
      offsetY = hooks.riderOffsetY();
    return isRiderLocked(
      p.x - size.x / 2,
      p.y - size.y / 2,
      offsetY,
      hooks.visibleSize().y,
    );
  }

  // Hands on the map. Pointer events on the 3D canvas change Leaflet's camera
  // (centre, zoom, bearing) and step() shows that camera in MapLibre. One finger
  // drags (not while navigating), two fingers pinch to zoom and twist to turn
  // (turning not while navigating, the route owns the bearing), the wheel zooms.
  const TAP_SLOP = 6;
  const clampZoom = (z) =>
    Math.min(map.getMaxZoom?.() ?? 19, Math.max(map.getMinZoom?.() ?? 1, z));
  function panBy(dx, dy) {
    if (!ml) return;
    // from where the camera is now, rider padding included
    const c = ml.unproject([
      host.clientWidth / 2 - dx,
      host.clientHeight / 2 - dy,
    ]);
    map.setView([c.lat, c.lng], map.getZoom(), { animate: false });
  }
  function bindGestures() {
    if (!host.addEventListener) return null;
    host.style.touchAction = "none"; // the browser must not take the gestures
    const ptrs = new Map();
    let pinch = null,
      last = null, // last drag point or pinch midpoint
      moved = false;
    const mid = () => {
      const [a, b] = [...ptrs.values()];
      return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    };
    const rebase = () => {
      moved = false;
      pinch = null;
      if (ptrs.size === 1) last = { ...[...ptrs.values()][0] };
      else if (ptrs.size === 2) {
        const [a, b] = [...ptrs.values()];
        pinch = {
          dist: Math.max(1, Math.hypot(b.x - a.x, b.y - a.y)),
          angle: (Math.atan2(b.y - a.y, b.x - a.x) * 180) / Math.PI,
          zoom: map.getZoom(),
          bearing: map.getBearing?.() ?? 0,
        };
        last = mid();
      } else last = null;
    };
    const onDown = (e) => {
      wake();
      if (e.target?.closest?.(".maplibregl-marker, .maplibregl-popup")) return;
      if (e.pointerType === "mouse" && e.button !== 0) return;
      ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
      try {
        host.setPointerCapture?.(e.pointerId);
      } catch {}
      rebase();
    };
    const onMove = (e) => {
      if (!ptrs.has(e.pointerId) || !ml) return;
      ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
      const nav = hooks.mode() === "nav";
      if (ptrs.size === 1) {
        const p = ptrs.values().next().value;
        const dx = p.x - last.x,
          dy = p.y - last.y;
        if (!moved && Math.hypot(dx, dy) < TAP_SLOP) return; // still a tap
        if (nav) return;
        if (!moved) hooks.onUserDrag?.(); // idle follow pauses
        moved = panning = true;
        hooks.onUserMove?.();
        panBy(dx, dy);
        last = { ...p };
      } else if (ptrs.size === 2 && pinch) {
        const [a, b] = [...ptrs.values()];
        const dist = Math.max(1, Math.hypot(b.x - a.x, b.y - a.y)),
          angle = (Math.atan2(b.y - a.y, b.x - a.x) * 180) / Math.PI;
        hooks.onUserMove?.();
        if (!nav) {
          // the midpoint drags the map along, as with one finger
          const m = mid(),
            dx = m.x - last.x,
            dy = m.y - last.y;
          if (dx || dy) {
            if (!moved) hooks.onUserDrag?.();
            moved = panning = true;
            panBy(dx, dy);
          }
          last = m;
          let turn = angle - pinch.angle;
          turn = ((((turn + 180) % 360) + 360) % 360) - 180;
          map.setBearing?.(pinch.bearing + turn);
        }
        map.setZoom(clampZoom(pinch.zoom + Math.log2(dist / pinch.dist)), {
          animate: false,
        });
      }
    };
    const onUp = (e) => {
      if (!ptrs.delete(e.pointerId)) return;
      rebase();
      if (!ptrs.size) panning = false;
    };
    const onWheel = (e) => {
      wake();
      e.preventDefault?.();
      const unit = e.deltaMode === 1 ? 0.05 : 0.002;
      hooks.onUserMove?.();
      map.setZoom(clampZoom(map.getZoom() - e.deltaY * unit), {
        animate: false,
      });
    };
    host.addEventListener("pointerdown", onDown);
    host.addEventListener("pointermove", onMove);
    host.addEventListener("pointerup", onUp);
    host.addEventListener("pointercancel", onUp);
    host.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      host.removeEventListener("pointerdown", onDown);
      host.removeEventListener("pointermove", onMove);
      host.removeEventListener("pointerup", onUp);
      host.removeEventListener("pointercancel", onUp);
      host.removeEventListener("wheel", onWheel);
      panning = false;
    };
  }

  // The loop runs every animation frame while anything moves. Standing still
  // with nothing to change it only looks again STILL_POLL_MS later (the camera
  // is not touched, so MapLibre renders nothing meanwhile); fingers, wheel,
  // Leaflet camera moves and resizes call wake() to be shown at once.
  function step() {
    timer = 0;
    const idle = tick();
    if (idle) {
      timer = setTimeout(step, STILL_POLL_MS);
      timer?.unref?.(); // (tests)
    } else frame = requestAnimationFrame(step);
  }
  function wake() {
    if (!timer) return;
    clearTimeout(timer);
    timer = 0;
    frame = requestAnimationFrame(step);
  }
  // One look at the camera; true when nothing needed a frame
  function tick() {
    if (!ml || !ready) return false;
    const r = currentRider();
    updateRider(r);
    const mode = hooks.mode();
    const target = pitchFor(mode);
    pitch =
      Math.abs(target - pitch) < 0.3 ? target : pitch + (target - pitch) * 0.15;
    const c = map.getCenter(),
      z = map.getZoom(),
      bearing = normalizeBearing(-(map.getBearing?.() ?? 0)),
      // Navigating: the camera always follows the rider (nothing can drag the
      // map then), however far the 2D camera lags behind.
      locked = r ? mode === "nav" || (!panning && isLocked()) : false,
      offsetY = locked ? hooks.riderOffsetY() : 0,
      size = hooks.visibleSize();
    const centre = locked ? [r.lng, r.lat] : [c.lng, c.lat];
    const key = [
      centre[0].toFixed(7),
      centre[1].toFixed(7),
      z.toFixed(3),
      bearing.toFixed(2),
      pitch.toFixed(1),
      offsetY.toFixed(1),
      size.y,
    ].join();
    if (key === lastKey)
      return mode === "still" && !panning && pitch === target;
    lastKey = key;
    ml.jumpTo({
      center: centre,
      zoom: mlZoom(z),
      bearing,
      pitch,
      padding: locked ? riderPadding(offsetY) : NO_PADDING,
    });
    return false;
  }

  function updateRider(r) {
    if (!r) {
      riderMarker?.remove();
      riderMarker = null;
      riderAt = "";
      return;
    }
    if (!riderMarker) {
      riderAt = "";
      const el = document.createElement("div");
      el.className = "rider3d";
      el.innerHTML =
        r.html ||
        '<div class="location-arrow"><svg viewBox="0 0 48 48" aria-hidden="true"><path d="M24 2 44 45 24 35 4 45Z" fill="#287be0" stroke="#fff" stroke-width="3" stroke-linejoin="round"/><path d="M24 8 38 38 24 31Z" fill="#78b6ff"/></svg></div>';
      riderMarker = newMarker({
        element: el,
        pitchAlignment: "map",
        rotationAlignment: "map",
      })
        .setLngLat([r.lng, r.lat])
        .addTo(ml);
    }
    const at = `${r.lng},${r.lat},${r.dir}`;
    if (at === riderAt) return; // not another DOM write for the same spot
    riderAt = at;
    riderMarker.setLngLat([r.lng, r.lat]);
    riderMarker.setRotation(Number.isFinite(r.dir) ? r.dir : 0);
  }

  function renderStops() {
    popup?.remove();
    popup = null;
    stopMarkers.forEach((m) => m.remove());
    stopMarkers = [];
    if (!ml || !ready) return;
    for (const s of stops) {
      const el = document.createElement("div");
      el.className = "pin3d";
      el.innerHTML =
        s.flag || `<div class="numberpin"><i>${Number(s.number)}</i></div>`;
      if (s.flag) el.className = "pin3d flagpin";
      const marker = newMarker({
        element: el,
        anchor: s.flag ? "bottom-left" : "bottom",
        offset: s.flag ? [-8, 0] : [0, 0],
        draggable: !!s.draggable,
        pitchAlignment: "viewport",
        rotationAlignment: "viewport",
      })
        .setLngLat([s.lon, s.lat])
        .addTo(ml);
      el.addEventListener("click", (ev) => {
        ev.stopPropagation();
        openPopup(s);
      });
      marker.on("dragstart", () => hooks.onStopSelect?.(true));
      marker.on("dragend", () => {
        hooks.onStopSelect?.(false);
        const p = marker.getLngLat();
        hooks.onStopMove?.(s.index, p.lat, p.lng);
      });
      stopMarkers.push(marker);
    }
  }

  function openPopup(s) {
    popup?.remove();
    popup = new gl.Popup({
      offset: [0, -30],
      closeButton: true,
      closeOnClick: false,
      maxWidth: "240px",
    })
      .setLngLat([s.lon, s.lat])
      .setHTML(s.html)
      .addTo(ml);
    hooks.onStopSelect?.(true);
    const mine = popup;
    popup.on("close", () => {
      if (popup === mine) popup = null;
      hooks.onStopSelect?.(false);
    });
    popup
      .getElement?.()
      ?.querySelector("[data-remove]")
      ?.addEventListener("click", (ev) => {
        hooks.onStopRemove?.(Number(ev.currentTarget.dataset.remove));
      });
    popup
      .getElement?.()
      ?.querySelector("[data-streetview]")
      ?.addEventListener("click", (ev) => {
        hooks.onStopStreetView?.(Number(ev.currentTarget.dataset.streetview));
      });
  }

  function renderStations() {
    stationMarkers.forEach((m) => m.remove());
    stationMarkers = [];
    if (!ml || !ready) return;
    for (const c of stations) {
      const el = document.createElement("div");
      el.className = "fuel-pin cam3d";
      el.title = c.title || "Fuel station";
      el.innerHTML = c.html || "";
      el.addEventListener("click", (ev) => {
        ev.stopPropagation();
        hooks.onStationClick?.(c.id);
      });
      stationMarkers.push(
        newMarker({
          element: el,
          pitchAlignment: "viewport",
          rotationAlignment: "viewport",
        })
          .setLngLat([c.lon, c.lat])
          .addTo(ml),
      );
    }
  }

  function renderTraffic() {
    trafficMarkers.forEach((m) => m.remove());
    trafficMarkers = [];
    if (!ml || !ready) return;
    for (const c of traffic) {
      const el = document.createElement("div");
      el.className = "traffic-pin cam3d";
      el.title = c.title || "Traffic message";
      el.innerHTML = c.html || "";
      el.addEventListener("click", (ev) => {
        ev.stopPropagation();
        hooks.onTrafficClick?.(c.id);
      });
      trafficMarkers.push(
        newMarker({
          element: el,
          pitchAlignment: "viewport",
          rotationAlignment: "viewport",
        })
          .setLngLat([c.lon, c.lat])
          .addTo(ml),
      );
    }
  }

  // Group ride riders: a circle with the nickname at 10 o'clock.
  function renderRiders() {
    riderPins.forEach((m) => m.remove());
    riderPins = [];
    if (!ml || !ready) return;
    for (const r of riders) {
      const el = document.createElement("div");
      el.className = `group-pin cam3d${r.stale ? " stale" : ""}${r.talking ? " talking" : ""}`;
      el.innerHTML = r.html || "";
      riderPins.push(
        newMarker({
          element: el,
          pitchAlignment: "viewport",
          rotationAlignment: "viewport",
        })
          .setLngLat([r.lon, r.lat])
          .addTo(ml),
      );
    }
  }

  function renderCameras() {
    camMarkers.forEach((m) => m.remove());
    camMarkers = [];
    if (!ml || !ready) return;
    for (const c of cams) {
      const el = document.createElement("div");
      el.className = "camera-pin cam3d";
      el.title = c.title || "Speed camera";
      el.style.width = el.style.height = "30px";
      el.innerHTML = hooks.cameraHtml || "";
      el.addEventListener("click", (ev) => ev.stopPropagation());
      camMarkers.push(
        newMarker({
          element: el,
          pitchAlignment: "viewport",
          rotationAlignment: "viewport",
        })
          .setLngLat([c.lon, c.lat])
          .addTo(ml),
      );
    }
  }

  return {
    // Resolves true when the 3D map is showing, false if it cannot be used.
    enable() {
      if (ready) return Promise.resolve(true);
      if (pending) return pending;
      enabled = true;
      const mine = ++token;
      pending = (async () => {
        try {
          gl = await loader();
        } catch {
          if (mine === token) teardown();
          return false;
        }
        if (mine !== token || !enabled) return false;
        return new Promise((resolve) => {
          onReady = resolve;
          onFail = () => resolve(false);
          try {
            build();
          } catch (e) {
            fail(e);
            return;
          }
          frame = requestAnimationFrame(step);
        });
      })().finally(() => {
        pending = null;
      });
      return pending;
    },
    // Leaves 3D and frees the GL context (it is rebuilt on the next enable).
    disable() {
      token++;
      clearTimeout(failTimer);
      const resolve = onReady;
      onReady = onFail = null;
      teardown();
      resolve?.(false);
    },
    isReady: () => ready,
    setNight(on) {
      if (night === !!on) return;
      night = !!on;
      if (ml && ready && usingStyle !== styleUrl()) {
        usingStyle = styleUrl();
        ml.setStyle(usingStyle, { diff: false });
      }
    },
    setStops(list) {
      stops = list || [];
      renderStops();
    },
    setRoute(feature) {
      route = feature || null;
      if (ml && ready) ml.getSource("rf-route")?.setData(routeData());
    },
    setCameras(list) {
      cams = list || [];
      renderCameras();
    },
    // Traffic messages: [{ id, lat, lon, title, html }]
    setTraffic(list) {
      traffic = list || [];
      renderTraffic();
    },
    // Group ride riders: [{ id, lat, lon, html, stale }]
    setRiders(list) {
      riders = list || [];
      renderRiders();
    },
    // Fuel stations: [{ lat, lon, title, html }]
    setStations(list) {
      stations = list || [];
      renderStations();
    },
  };
}
