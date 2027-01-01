import {
  TURN_TYPES,
  annotateStepEnds,
  avoidFeatures,
  bandPhrase,
  bearingDegrees,
  buildCumulative,
  distanceBand,
  buildGPX,
  formatTime,
  gpxFileName,
  getTurnArrow,
  haversine,
  matchSpeedLimits,
  overpassSpeedQuery,
  waysFromOverpass,
  navPrompt,
  offsetCoordinate,
  routeStopsForReroute,
  routeTrackPasses,
  TRACK_PASS_GAP_MS,
  trackRoutePoints,
  tidyGpxSteps,
  snapToRoute,
  speedLimitAt,
  inFinland,
  limitNearPoint,
  overpassCameraQuery,
  streetViewUrl,
  paceNotes,
  mergeTurnPaceNotes,
  paceNoteText,
  paceAlert,
  parseMaxspeed,
  camerasFromOverpass,
  placeCamerasOnRoute,
  cameraAlerts,
  idleCameraAlerts,
  etaDate,
  formatClock,
  speedQueryChunks,
  loadRouteParts,
  routeFromGpxTrack,
  turnInstruction,
  formatKmLeft,
  rankPlaces,
  dedupePlaces,
  addressesOnStreet,
  limitSignSrc,
} from "./nav-core.js";
import {
  OFFLINE_CACHE,
  OFFLINE_STREET_MAX_TILES,
  OFFLINE_STREET_PLAN,
  clearOffline,
  countSavedTiles,
  downloadTiles,
  openOfflineCache,
  planOfflineTiles,
  readSavedRoute,
  writeSavedRoute,
} from "./offline.js";
import {
  ARRIVAL_M,
  BASE_MAPS,
  IDLE_LIMIT_NEAR_M,
  IDLE_WAYS_RADIUS_M,
  IDLE_LIMIT_REFRESH_M,
  IDLE_LIMIT_RETRY_MS,
  IDLE_ZOOM,
  MAP_KEY,
  HOME_KEY,
  ORS_PROXY,
  OVERPASS_DIRECT,
  REROUTE_AFTER_FIXES,
  INTERCOM_KEY,
  NAV_FOLLOW_MOVING,
  NAV_FOLLOW_STILL,
  NAV_PAN_MS,
  REROUTE_COOLDOWN_MS,
  ROUTE_OPTS_KEY,
  TURN_BANNER_M,
  TURN_ZOOM_DELTA,
} from "./config.js";
import { $, esc, notify } from "./dom.js";
import { fixCanvasRotate, iconMarkerFactory } from "./canvas-icons.js";
import { readGpxOffThread, reduceTrackOffThread } from "./gpx-client.js";
import { createZoomMemory } from "./zoom.js";
import {
  dropIndex,
  insertPosition,
  insertStopAt,
  legEnds,
  moveStopTo,
  nearestIndex,
} from "./stop-order.js";
import { createGpsTier, PROBE_MS } from "./gps-tier.js";
import { createSpeech } from "./speech.js";
import { createFuelStations, fuelTitle } from "./fuel.js";
import { positionAhead, routePointsAhead } from "./fuel-cache.js";
import { timedFetch } from "./net.js";
import { createRoadData } from "./roaddata.js";
import {
  LANE_FETCH_M,
  LANE_SHOW_M,
  approachOnRoute,
  laneLabel,
  laneRowHtml,
  parseTurnLanes,
  recommendedLanes,
} from "./lanes.js";
import { cursorHtml, isChristmasTime } from "./christmas.js";
import {
  ROADBOOK_KEY,
  buildRoadbook,
  createRoadbookTracker,
  kmText,
  roadbookHtml,
} from "./roadbook.js";
import {
  createTrafficMessages,
  placeTrafficOnRoute,
  trafficAlerts,
  trafficBoxText,
  trafficSpeech,
} from "./traffic.js";
import { createGroupRide } from "./group.js";
import { createVoiceChat } from "./voice.js";
import { initInstallPrompt, isStandalone } from "./install.js";
import { ATTRIBUTION as MAP3D_ATTRIBUTION, createView3D } from "./map3d.js";
const NAV_START_LABEL = '<span style="font-size:15px">➤</span>Navigate',
  NAV_STOP_LABEL = '<span style="font-size:15px">■</span>Stop navigation';
// The Navigate button doubles as the stop button while a ride is on.
function syncNavButton() {
  lockRotation(navActive || navStarting);
  $("#navigateBtn").innerHTML =
    navActive || navStarting ? NAV_STOP_LABEL : NAV_START_LABEL;
}
let stops = [
    {
      name: "Current location",
      lat: 60.2055,
      lon: 24.6559,
      type: "start",
      pending: true,
    },
  ],
  routeLayer = null,
  routeCoreLayer = null,
  gpxTraceLayer = null,
  gpxTraceHidden = false,
  routeHitLayer = null,
  hitRenderer = null,
  routeDragCleanup = null,
  markers = [],
  routeData = null,
  gpxTrackPoints = null,
  navWatchId = null,
  navActive = false,
  navMuted = false,
  navSteps = [],
  navIndex = 0,
  lastRouteIndex = 0,
  routeCumulative = [],
  lastSpokenStep = -1,
  lastSpokenBand = "",
  navBaseZoom = 15,
  navZoomedStep = -1,
  navCameraUpdating = false,
  startLocationLocked = false,
  routeBuildTimer = null,
  routeBuildSerial = 0,
  startMode = "current",
  startSuggestions = [],
  startSuggestIndex = -1,
  startSuggestQuery = "",
  startSuggestTimer = null,
  startSearchController = null,
  lastRouteAlongMeters = 0,
  lastGpsTimestamp = 0,
  offRouteFixes = 0,
  onRouteFixes = 0,
  offRouteActive = false,
  navProgrammaticZoom = null,
  routeDurationSec = 0, // travel time of the whole route, for the ETA
  wakeLockSentinel = null,
  wakeLockPending = false,
  navStarting = false,
  androidFullscreenActive = false,
  suggestions = [],
  suggestionIndex = -1,
  suggestionQuery = "",
  suggestTimer = null,
  searchController = null,
  arrived = false,
  arrivalTimer = null,
  rerouting = false,
  lastRerouteAt = 0;
// Speed limits of the current route: [[startMeters, km/h | 0], ...] (see
// the speed limit sign section further down).
let speedLimits = null,
  speedLimitLoad = 0;
// Speed cameras along the route: [{ id, lat, lon, limit, along }]
// Speed limits and cameras of Finland built once a month (js/roaddata.js);
// every lookup below tries them first and asks the live services only when
// they do not cover the place (abroad, missing, stale).
const roadData = createRoadData({ base: `${ORS_PROXY}/roaddata` });
roadData.manifest();
let staticRoute = { coords: null, promise: null };
const staticRoadData = (coords) => {
  if (staticRoute.coords !== coords)
    staticRoute = { coords, promise: roadData.forRoute(coords) };
  return staticRoute.promise;
};
let idleCameras = []; // cameras around the rider while idling
let cameras = null,
  cameraLoad = 0,
  cameraLayer = null,
  cameraFired = new Map();
// Default navigation zoom comes from the base map, see navMinZoom().
// Zoom change while approaching a turn: 0 = keep the zoom steady,
// -1 = zoom out one level, +1 = zoom in one level.
// The zoom the rider chose is remembered per map: "idle" when standing or
// viewing, "nav" while navigating or moving in idle mode.
const zoomMemory = createZoomMemory(() => baseMap),
  rememberedZoom = zoomMemory.get,
  rememberZoom = zoomMemory.set;
// A zoom counts as the rider's own only right after they touched the map or
// its buttons; fitting a route or following the rider is not remembered.
let mapTouchedAt = 0;
const idleZoom = () => rememberedZoom("idle") ?? IDLE_ZOOM;
const RIDER_SCREEN_Y = 0.75; // rider triangle sits 1/4 above the bottom edge
// While navigating, anything that would rebuild the route (and therefore end
// navigation) is blocked, so a stray tap on a bumpy road can't cancel guidance.
function editingLocked() {
  return navActive || navStarting;
}
fixCanvasRotate(L); // before any canvas renderer is added to the rotating map
const map = L.map("map", {
  preferCanvas: true, // the route and the other lines share one canvas
  zoomControl: false,
  rotate: true,
  dragRotate: false,
  shiftKeyRotate: false,
  touchRotate: true,
  fadeAnimation: false,
}).setView([60.2055, 24.6559], 12);
map.attributionControl?.setPrefix(false);
// Fuel stations, cameras and traffic messages are drawn on a canvas of their own.
const iconMarker = iconMarkerFactory(L, map);
const compassButton = $("#compassBtn"),
  compassNeedle = $("#compassNeedle");
function updateCompass() {
  const bearing = map.getBearing?.() ?? 0;
  compassNeedle.style.transform = `rotate(${bearing}deg)`;
  compassButton.title =
    Math.abs(bearing) < 1 ? "Map points north" : "Reset map to north";
}
map.on("rotate", updateCompass);
// Hand rotation is for idle map viewing only; navigation owns the bearing.
function lockRotation(locked) {
  map.options.touchRotate = !locked;
}
compassButton.addEventListener("click", () => {
  if (navActive || navStarting) return;
  map.setBearing?.(0);
  map._commitRotatePan?.();
  updateCompass();
});
// The zoom buttons are our own, side by side in the bottom bar (the Leaflet
// zoom control is off). They grey out at the zoom limits.
{
  const zin = $("#zoomIn"),
    zout = $("#zoomOut");
  // A press on these counts as the rider's own zoom, so it is remembered
  // (see mapTouchedAt) and kept in idle, navigation and after "locate me".
  zin.onclick = () => {
    mapTouchedAt = Date.now();
    map.zoomIn();
  };
  zout.onclick = () => {
    mapTouchedAt = Date.now();
    map.zoomOut();
  };
  const limits = () => {
    try {
      zin.disabled = map.getZoom() >= map.getMaxZoom();
      zout.disabled = map.getZoom() <= map.getMinZoom();
    } catch {
      // not ready yet: leave both enabled
    }
  };
  map.on("zoomend", limits);
  limits();
}
for (const type of [
  "pointerdown",
  "pointerup",
  "touchstart",
  "touchend",
  "wheel",
  "dblclick",
  "keydown",
])
  map.getContainer().addEventListener(type, () => (mapTouchedAt = Date.now()), {
    passive: true,
  });
map.on("zoomend", () => {
  const byRider = Date.now() - mapTouchedAt < 800;
  if (!navActive && byRider && !navCameraUpdating)
    rememberZoom(
      document.body.classList.contains("heading-up") ? "nav" : "idle",
      map.getZoom(),
    );
  if (!navActive || navCameraUpdating) return;
  const zoom = map.getZoom();
  if (
    navProgrammaticZoom !== null &&
    Math.abs(zoom - navProgrammaticZoom) < 0.01
  ) {
    navProgrammaticZoom = null;
    return;
  }
  navBaseZoom = zoom;
  navZoomedStep = -1;
  if (byRider) rememberZoom("nav", zoom);
});
let baseMap = "street";
try {
  const saved = localStorage.getItem(MAP_KEY);
  if (saved in BASE_MAPS) baseMap = saved;
} catch {}
let tiles = null,
  map3dToken = 0;
const view3d = createView3D({
  host: $("#map3d"),
  map,
  hooks: {
    mode: () =>
      navActive
        ? "nav"
        : document.body.classList.contains("heading-up")
          ? "idle"
          : "still",
    visibleSize: () => visibleMapSize(),
    riderOffsetY: () => {
      const h = visibleMapSize().y;
      return Math.min(h * RIDER_SCREEN_Y, h - 18) - h / 2;
    },
    rider: () => {
      const m = window.riderMarker;
      if (!m || !window.lastFix) return null;
      const at = m.getLatLng();
      return {
        lat: at.lat,
        lng: at.lng,
        dir: window.navArrowDirection ?? 0,
        html: cursorHtml(christmasCursor()),
      };
    },
    onClick: (latlng) => map.fire("click", { latlng }),
    onStationClick: (id) => fuel.ask(fuel.get(id)),
    onTrafficClick: (id) => traffic.show(id),
    onUserDrag: () => map.fire("dragstart"),
    // a pinch or wheel zoom on the 3D map counts as the rider's own zoom
    onUserMove: () => (mapTouchedAt = Date.now()),
    onStopMove: (i, lat, lng) => moveStop(i, { lat, lng }),
    onStopSelect: (on) => setStopEditing(on),
    onStopRemove: (i) => removeStop(i),
    onStopStreetView: (i) => openStreetView(i),
    get cameraHtml() {
      return CAMERA_SVG;
    },
  },
});
function setBaseMap(name, { remember = true } = {}) {
  if (!(name in BASE_MAPS)) return;
  baseMap = name;
  if (tiles) map.removeLayer(tiles);
  const def = BASE_MAPS[name];
  // Streetmap 3D borrows the flat street map until its own canvas is ready.
  const flat = def.three ? BASE_MAPS.street : def;
  tiles = L.tileLayer(flat.url, {
    ...flat.options,
    updateWhenZooming: true,
    updateWhenIdle: false,
    keepBuffer: 4,
  }).addTo(map);
  tiles.bringToBack();
  // (Every map keeps its daylight colours in night mode, see setDark.)
  document.body.classList.toggle("map-topo", name === "topo");
  document.body.classList.remove("map-3d");
  map.attributionControl?.removeAttribution(MAP3D_ATTRIBUTION);
  const mine = ++map3dToken;
  if (def.three) {
    view3d.enable().then((ok) => {
      if (mine !== map3dToken) return;
      if (!ok) {
        setBaseMap("street", { remember: false });
        notify("3D map unavailable · using the flat street map");
        return;
      }
      if (tiles) map.removeLayer(tiles);
      tiles = null;
      map.setMaxZoom(19);
      map.attributionControl?.addAttribution(MAP3D_ATTRIBUTION);
      document.body.classList.add("map-3d");
    });
  } else view3d.disable();
  const select = $("#baseMap");
  if (select) select.value = name;
  if (remember)
    try {
      localStorage.setItem(MAP_KEY, name);
    } catch {}
}
const navMinZoom = () => rememberedZoom("nav") ?? BASE_MAPS[baseMap].navMinZoom;
// Each map has its own zoom: the one the rider last chose on it, kept between
// visits (also after the app was closed). Used when the app opens and when the
// rider changes map; while navigating the camera follows the "nav" zoom itself.
function applyRememberedZoom() {
  if (navActive) return;
  const z = rememberedZoom(
    document.body.classList.contains("heading-up") ? "nav" : "idle",
  );
  if (z !== null) map.setZoom(z, { animate: false });
}
setBaseMap(baseMap, { remember: false });
applyRememberedZoom();
// While navigating the map element is larger than the screen (see css/app.css)
// so rotating it never exposes blank corners. The part the rider can see is the
// .mapwrap box, centred on the map: all camera maths use this size, not the
// oversized map size.
function visibleMapSize() {
  const wrap = $("#map")?.parentElement;
  const x = wrap?.clientWidth,
    y = wrap?.clientHeight;
  return x && y ? { x, y } : map.getSize();
}
// The app is exactly as tall as the screen the rider can see. 100dvh is wrong
// on some phones (browser bars, fullscreen changes) and pushes the zoom
// buttons and the map credits below the visible edge.
function syncAppHeight() {
  const h = Math.round(window.visualViewport?.height || window.innerHeight);
  if (h > 0) document.documentElement.style.setProperty("--app-h", h + "px");
}
syncAppHeight();
window.addEventListener("resize", syncAppHeight, { passive: true });
window.visualViewport?.addEventListener("resize", syncAppHeight, {
  passive: true,
});
window.addEventListener("pageshow", syncAppHeight, { passive: true });
document.addEventListener("fullscreenchange", () =>
  [0, 300, 900].forEach((ms) => setTimeout(syncAppHeight, ms)),
);
window.addEventListener(
  "orientationchange",
  () => [100, 400, 900].forEach((ms) => setTimeout(syncAppHeight, ms)),
  { passive: true },
);
function syncMapViewportVars() {
  const el = $("#map");
  const v = visibleMapSize();
  el?.style?.setProperty?.("--vis-w", v.x + "px");
  el?.style?.setProperty?.("--vis-h", v.y + "px");
}
let mapResizeFrame = 0,
  lastMapWidth = 0,
  lastMapHeight = 0;
function scheduleMapResize({ force = false } = {}) {
  if (mapResizeFrame) cancelAnimationFrame(mapResizeFrame);
  mapResizeFrame = requestAnimationFrame(() => {
    mapResizeFrame = 0;
    syncMapViewportVars();
    const el = $("#map");
    const w = el?.clientWidth || 0,
      h = el?.clientHeight || 0;
    if (!force && w === lastMapWidth && h === lastMapHeight) return;
    lastMapWidth = w;
    lastMapHeight = h;
    if (map._panAnim?._inProgress || map._animatingZoom || map._flyToFrame) {
      if (typeof map.stop === "function") map.stop();
    }
    map.invalidateSize({ pan: true, animate: false });
    if (typeof map._updateRotatePaneTransform === "function") {
      map._updateRotatePaneTransform();
    }
  });
}
if ("ResizeObserver" in window) {
  const mapResizeObserver = new ResizeObserver(() => scheduleMapResize());
  mapResizeObserver.observe($("#map"));
  if ($("#map").parentElement)
    mapResizeObserver.observe($("#map").parentElement);
}
window.addEventListener("resize", () => scheduleMapResize(), { passive: true });
syncMapViewportVars();
window.addEventListener(
  "orientationchange",
  () => setTimeout(() => scheduleMapResize({ force: true }), 250),
  { passive: true },
);
function pin(n) {
  return L.divIcon({
    className: "",
    html: `<div class="numberpin"><i>${n}</i></div>`,
    iconSize: [26, 26],
    iconAnchor: [13, 25],
  });
}
// Imported GPX routes show only a start flag and a finish flag.
const FLAG_START =
  '<svg viewBox="0 0 32 32" width="32" height="32" aria-hidden="true"><path d="M8 3v27" stroke="#1d241f" stroke-width="2.6" stroke-linecap="round"/><path d="M9.3 4.5 28 10l-18.7 5.5Z" fill="#2fa84f" stroke="#fff" stroke-width="1.6" stroke-linejoin="round"/></svg>';
const FLAG_FINISH = (() => {
  let cells = "";
  for (let r = 0; r < 3; r++)
    for (let c = 0; c < 4; c++)
      if ((r + c) % 2 === 0)
        cells += `<rect x="${9 + c * 5}" y="${4 + r * 4}" width="5" height="4" fill="#111"/>`;
  return `<svg viewBox="0 0 32 32" width="32" height="32" aria-hidden="true"><path d="M8 3v27" stroke="#1d241f" stroke-width="2.6" stroke-linecap="round"/><rect x="9" y="4" width="20" height="12" fill="#fff"/>${cells}<rect x="9" y="4" width="20" height="12" fill="none" stroke="#111" stroke-width="1"/></svg>`;
})();
function flagIcon(kind) {
  return L.divIcon({
    className: "flagpin",
    html: kind === "start" ? FLAG_START : FLAG_FINISH,
    iconSize: [32, 32],
    iconAnchor: [8, 30],
  });
}
// Navigate needs a route to ride: two or more points or an imported track
// (while a ride is on, the same button stops it).
function canNavigate() {
  return navActive || navStarting || stops.length >= 2 || hasImportedGpxTrack();
}
function draw(fitMap = true) {
  if (!canNavigate()) $("#navigateBtn").disabled = true;
  markers.forEach((m) => map.removeLayer(m));
  markers = [];
  const stops3d = [];
  const shown = stops
    .map((s, i) => i)
    .filter(
      (i) =>
        !stops[i].pending &&
        Number.isFinite(stops[i].lat) &&
        Number.isFinite(stops[i].lon) &&
        !(i === 0 && startMode === "current"),
    );
  const gpxRoute = stops.some((s) => s.gpx);
  stops.forEach((s, i) => {
    if (!shown.includes(i)) return;
    let flag = null;
    if (gpxRoute) {
      if (i === shown.at(-1)) flag = "finish";
      else if (i === shown[0]) flag = "start";
      else return; // waypoints of an imported route stay hidden
    }
    // The live location is the blue arrow, not a waypoint; a start address is
    // the first waypoint and gets pin 1.
    const number = startMode === "current" ? i : i + 1;
    let m = L.marker([s.lat, s.lon], {
      icon: flag ? flagIcon(flag) : pin(number),
      draggable: i !== 0 && !editingLocked(),
    }).addTo(map);
    const popupHtml = `<b>${i === 0 ? "START" : i === stops.length - 1 ? "DESTINATION" : "WAYPOINT"} ${number}</b><br>${esc(s.name)}<br><button class="popupbtn" data-streetview="${i}">Streetview</button> <button class="popupbtn" data-remove="${i}">Remove</button>`;
    m.bindPopup(popupHtml);
    m.on("dragstart", () => setStopEditing(true));
    m.on("dragend", (e) => {
      setStopEditing(false);
      moveStop(i, e.target.getLatLng());
    });
    markers.push(m);
    stops3d.push({
      index: i,
      lat: s.lat,
      lon: s.lon,
      number,
      html: popupHtml,
      draggable: i !== 0 && !editingLocked(),
      flag: flag ? (flag === "start" ? FLAG_START : FLAG_FINISH) : null,
    });
  });
  view3d.setStops(stops3d);
  // An imported GPX track's points stay out of the list: one summary row.
  const gpxCount = stops.filter((s) => s.gpx).length;
  $("#stopCount").textContent =
    `${stops.length - gpxCount + (gpxCount ? 1 : 0)} STOPS`;
  // The real number of points of the imported track, not the few used as stops.
  const gpxPoints =
    gpxTrackPoints?.length || gpxCount + (stops[0]?.gpxStart ? 1 : 0);
  let gpxRow = false;
  $("#stoplist").innerHTML = stops
    .map((s, i) => {
      if (s.gpx) {
        if (gpxRow) return "";
        gpxRow = true;
        return `<div class="stop end"><span class="pin"></span><div class="stopinfo"><div class="stopname">${esc(gpxLabel)}</div><div class="stopmeta">IMPORTED · ${gpxPoints} points</div></div><button class="remove" title="Remove GPX track" data-remove-gpx="1">×</button></div>`;
      }
      let position = s.pending
          ? i === 0 && startMode === "address"
            ? "Choose a starting address"
            : "Waiting for first GPS fix"
          : i === 0 && startMode === "current"
            ? "Live GPS position"
            : `${s.lat.toFixed(3)}, ${s.lon.toFixed(3)}`,
        role =
          i === 0
            ? "START"
            : i === stops.length - 1
              ? "DESTINATION"
              : "WAYPOINT";
      // every stop but the start can be dragged (needs two to be worth it)
      const grip =
        i > 0 && stops.length > 2 && !stops.some((x) => x.gpx)
          ? `<span class="handle" data-grip title="Drag to change the order" aria-label="Drag to change the order">⋮⋮</span>`
          : "";
      return `<div class="stop ${i === stops.length - 1 && i > 0 ? "end" : ""}" data-index="${i}">${grip}<span class="pin"></span><div class="stopinfo"><div class="stopname">${esc(s.name)}</div><div class="stopmeta">${role} · ${esc(position)}</div></div>${i > 0 ? `<button class="remove" title="Remove waypoint" data-remove="${i}">×</button>` : ""}</div>`;
    })
    .join("");
  let positioned = stops.filter(
    (s) => Number.isFinite(s.lat) && Number.isFinite(s.lon),
  );
  if (fitMap && positioned.length >= 2) {
    let bounds = L.latLngBounds(positioned.map((s) => [s.lat, s.lon]));
    map.fitBounds(bounds.pad(0.35), { animate: false });
  }
}
// A waypoint pin was dropped somewhere new (flat or 3D map).
function moveStop(i, p) {
  if (editingLocked() || !stops[i]) return draw(false);
  stops.forEach((s) => delete s.gpx);
  stops[i].lat = p.lat;
  stops[i].lon = p.lng;
  stops[i].name = "Pinned waypoint";
  stops[i].pending = false;
  draw(false);
  scheduleRouteBuild({ fit: false });
}
function clearRoute(preserveNavigation = false) {
  if (!preserveNavigation) stopNavigation(false);
  if (routeLayer) {
    map.removeLayer(routeLayer);
    routeLayer = null;
  }
  if (routeCoreLayer) {
    map.removeLayer(routeCoreLayer);
    routeCoreLayer = null;
  }
  removeRouteDrag();
  view3d.setRoute(null);
  routeData = null;
  updateExportBtn();
  speedLimits = null;
  speedLimitLoad++;
  setCameras(null);
  navSteps = [];
  rebuildRoadbook();
  $("#distance").textContent = "—";
  $("#duration").textContent = "—";
  $("#turns").textContent = "—";
  offlineButtons(); // nothing to save without a route
}
// While a waypoint is selected for moving or removing (popup open, or being
// dragged) the live location stands still, so the map does not shift under the
// rider's finger; it carries on when the waypoint is let go.
let stopEditing = false;
function setStopEditing(on) {
  if (stopEditing === on) return;
  stopEditing = on;
  if (on) {
    stopIdleFollow();
    stopLiveLocation();
  } else if (!navActive && !navStarting) startLiveLocation();
}
function openStreetView(i) {
  const s = stops[i];
  if (!s) return;
  window.open(streetViewUrl(s.lat, s.lon), "_blank", "noopener");
}
function removeStop(i) {
  if (editingLocked()) return notify("End navigation to edit stops.");
  if (i === 0)
    return notify("The route always starts from your current location.");
  stops.forEach((s) => delete s.gpx);
  stops.splice(i, 1);
  setStopEditing(false);
  draw(false);
  scheduleRouteBuild({ fit: false });
}
window.removeStop = removeStop;
function removeGpxTrack() {
  if (editingLocked()) return notify("End navigation to edit stops.");
  gpxTrackPoints = null;
  syncGpxTrace();
  stops = stops.filter((s) => !s.gpx);
  if (stops[0]?.gpxStart) {
    // Back to starting from the live location.
    startMode = "current";
    startLocationLocked = false;
    $("#startMode").value = "current";
    $("#startAddressRow").hidden = true;
    $("#startAddress").value = "";
    stops[0] = {
      name: "Current location",
      lat: liveLast ? liveLast[1] : NaN,
      lon: liveLast ? liveLast[0] : NaN,
      type: "start",
      pending: !liveLast,
    };
  }
  draw(false);
  scheduleRouteBuild({ fit: false });
}
// Drag a stop by its grip to change the order; the route is rebuilt from the
// new order. The start row stays first: it has no grip and nothing can be
// dropped above it.
{
  const list = $("#stoplist");
  // { row, gap, from, id, grabY, offX, offY }: the row hovers over the list
  // (position: fixed) while an empty gap of its size marks where it would land
  let drag = null;
  const staying = () =>
    [...list.querySelectorAll(".stop")].filter((r) => r !== drag.row);
  // Moves the gap to a new place; the rows it passes slide to their new spots.
  const moveGap = (before) => {
    const rows = staying();
    const was = new Map(rows.map((r) => [r, r.getBoundingClientRect().top]));
    list.insertBefore(drag.gap, before);
    for (const r of rows) {
      const dy = was.get(r) - r.getBoundingClientRect().top;
      if (!dy) continue;
      r.style.transition = "none";
      r.style.transform = `translateY(${dy}px)`;
      r.getBoundingClientRect(); // apply, then let it slide back to 0
      r.style.transition = "transform 160ms ease";
      r.style.transform = "";
    }
  };
  const hover = (y) => {
    drag.row.style.top = `${y - drag.grabY + drag.offY}px`;
  };
  list.addEventListener("pointerdown", (e) => {
    const grip = e.target.closest?.("[data-grip]");
    if (!grip || drag) return;
    if (editingLocked()) return notify("End navigation to edit stops.");
    const row = grip.closest(".stop"),
      box = row.getBoundingClientRect();
    const gap = document.createElement("div");
    gap.className = "stopgap";
    gap.style.height = `${box.height}px`;
    list.insertBefore(gap, row);
    drag = {
      row,
      gap,
      from: Number(row.dataset.index),
      id: e.pointerId,
      grabY: e.clientY - box.top,
      offX: 0,
      offY: 0,
    };
    row.style.width = `${box.width}px`;
    row.style.left = `${box.left}px`;
    row.style.top = `${box.top}px`;
    row.classList.add("dragging"); // position: fixed: out of the list's flow
    // an ancestor with a transform would make "fixed" relative to it: allow for it
    const now = row.getBoundingClientRect();
    drag.offX = box.left - now.left;
    drag.offY = box.top - now.top;
    row.style.left = `${box.left + drag.offX}px`;
    hover(e.clientY);
    try {
      list.setPointerCapture(e.pointerId);
    } catch {}
    e.preventDefault();
  });
  list.addEventListener("pointermove", (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    hover(e.clientY);
    // the hovering row's middle decides where the gap goes, never above the start
    const mid = e.clientY - drag.grabY + drag.row.offsetHeight / 2;
    const others = staying();
    const at = dropIndex(
      others.map((r) => {
        const b = r.getBoundingClientRect();
        return b.top + b.height / 2;
      }),
      mid,
    );
    const before = others[at] ?? null;
    if (drag.gap.nextElementSibling !== before) moveGap(before);
  });
  const finish = (e, cancel) => {
    if (!drag || e.pointerId !== drag.id) return;
    const { row, gap, from } = drag;
    drag = null;
    // the number of other rows above the gap is the new place
    let to = 0;
    for (let n = gap.previousElementSibling; n; n = n.previousElementSibling)
      if (n.classList.contains("stop")) to++;
    gap.remove();
    row.classList.remove("dragging");
    row.removeAttribute("style");
    for (const r of list.querySelectorAll(".stop")) r.removeAttribute("style");
    const next = cancel ? null : moveStopTo(stops, from, to);
    if (!next) return draw(false); // back to the real order
    stops = next;
    draw(false);
    scheduleRouteBuild({ fit: false });
    notify("Order changed · route recalculating");
  };
  list.addEventListener("pointerup", (e) => finish(e, false));
  list.addEventListener("pointercancel", (e) => finish(e, true));
}
$("#stoplist").addEventListener("click", (e) => {
  if (e.target.closest("[data-remove-gpx]")) return removeGpxTrack();
  const b = e.target.closest("[data-remove]");
  if (b) removeStop(Number(b.dataset.remove));
});
// Leaflet stops click propagation inside popups, so bind when one opens.
map.on("popupclose", () => setStopEditing(false));
map.on("popupopen", (e) => {
  setStopEditing(true); // a waypoint is selected: it could be moved or removed
  const b = e.popup.getElement()?.querySelector("[data-remove]");
  if (b)
    b.addEventListener("click", () => removeStop(Number(b.dataset.remove)));
  const v = e.popup.getElement()?.querySelector("[data-streetview]");
  if (v)
    v.addEventListener("click", () =>
      openStreetView(Number(v.dataset.streetview)),
    );
});

// Prompt language, remembered between visits: "en", "fi", or with rally style
// pace notes ("150, left 4 tightens, into right 2") "en-rally" / "fi-rally".
// Christmas time (23-26 Dec) the cursor is Santa's sleigh; ?santa tries it out.
const christmasCursor = () =>
  isChristmasTime(
    new Date(),
    /[?&]santa\b/.test(globalThis.location?.search ?? ""),
  );
// In roadbook mode the tulips are the guidance: nothing is spoken (no turn
// prompts, rally notes or warnings).
let roadbookOn = false;
const speech = createSpeech({ isMuted: () => navMuted || roadbookOn });
const promptLangSelect = $("#promptLang");
if (promptLangSelect) {
  promptLangSelect.value = speech.option;
  promptLangSelect.addEventListener("change", () => {
    if (editingLocked()) {
      promptLangSelect.value = speech.option;
      return notify(navPrompt("langLocked", speech.lang));
    }
    const before = speech.lang;
    speech.setOption(promptLangSelect.value);
    speech.save();
    notify(navPrompt("langChanged", speech.lang));
    // The route text (turn instructions) only depends on the language.
    if (stops.length > 1 && speech.lang !== before)
      scheduleRouteBuild({ fit: false });
  });
}
let paceList = [],
  paceFired = new Set(),
  pendingPaceNotes = [];
// Read at every navigation fix. Rally notes wait their turn if a camera or
// other navigation message is speaking, so one alert cannot consume another.
function updatePaceNotes(along, speedMs) {
  if (!speech.rally || along == null || !paceList.length) return;
  const hit = paceAlert(paceList, along, speedMs, paceFired);
  if (hit) pendingPaceNotes.push(hit.note);
  if (!pendingPaceNotes.length) return;
  if ("speechSynthesis" in window && speechSynthesis.speaking) return;
  const note = pendingPaceNotes.shift(),
    text = paceNoteText(note, Math.max(0, note.at - along), speech.lang);
  if (text) speech.speak(text, { radio: true });
}

// Route options (ORS avoid_features), remembered between visits.
const routeOptions = { highways: false, tollways: false, ferries: false };
try {
  Object.assign(
    routeOptions,
    JSON.parse(localStorage.getItem(ROUTE_OPTS_KEY) || "{}"),
  );
} catch {}
[
  ["highways", "#avoidHighways"],
  ["tollways", "#avoidTollways"],
  ["ferries", "#avoidFerries"],
].forEach(([key, id]) => {
  const el = $(id);
  el.checked = Boolean(routeOptions[key]);
  el.addEventListener("change", () => {
    if (editingLocked()) {
      el.checked = Boolean(routeOptions[key]);
      return notify("End navigation to change route options.");
    }
    routeOptions[key] = el.checked;
    try {
      localStorage.setItem(ROUTE_OPTS_KEY, JSON.stringify(routeOptions));
    } catch {}
    if (stops.length > 1) scheduleRouteBuild({ fit: false });
  });
});
function fixStartLocation(pos, follow = false) {
  if (startMode !== "current" || (startLocationLocked && !follow)) return false;
  const lat = pos.coords.latitude,
    lon = pos.coords.longitude;
  startLocationLocked = true;
  stops[0] = {
    ...stops[0],
    name: "My location",
    lat,
    lon,
    type: "start",
    pending: false,
  };
  draw(false);
  return true;
}
function scheduleRouteBuild({ fit = true } = {}) {
  if (routeBuildTimer) clearTimeout(routeBuildTimer);
  const serial = ++routeBuildSerial;
  clearRoute();
  if (stops.length < 2) {
    $("#navigateBtn").disabled = !canNavigate();
    return;
  }
  if (startMode === "address" && !startLocationLocked) {
    $("#navigateBtn").disabled = true;
    return;
  }
  $("#navigateBtn").disabled = true;
  routeBuildTimer = setTimeout(() => {
    routeBuildTimer = null;
    buildRoute({ serial, fit });
  }, 300);
}
map.on("click", (e) => {
  if (editingLocked()) return;
  const p = e.latlng;
  stops.forEach((s) => delete s.gpx);
  stops.push({
    name: "Map waypoint",
    lat: p.lat,
    lon: p.lng,
    type: "waypoint",
  });
  draw(false);
  scheduleRouteBuild({ fit: false });
  notify("Waypoint added · route recalculating");
});
function placeFromFeature(f) {
  const p = f.properties || {},
    coords = f.geometry?.coordinates || [];
  if (coords.length < 2) return null;
  const streetAddress = [p.housenumber, p.street].filter(Boolean).join(" "),
    primary =
      p.name ||
      p.label ||
      streetAddress ||
      p.locality ||
      p.city ||
      p.town ||
      "Place",
    detail = [
      streetAddress && p.name ? streetAddress : null,
      p.postalcode || p.postcode,
      p.locality ||
        p.city ||
        p.town ||
        p.village ||
        p.neighbourhood ||
        p.district,
      p.region || p.state,
      p.country,
    ]
      .filter((v, i, a) => v && v !== primary && a.indexOf(v) === i)
      .join(", "),
    label = p.label || [primary, detail].filter(Boolean).join(", ");
  return {
    name: primary,
    label,
    lat: +coords[1],
    lon: +coords[0],
    type: "waypoint",
  };
}
async function requestPlaceSearch(path, q, center, signal, extra = {}) {
  const u = new URL(`${ORS_PROXY}${path}`);
  u.searchParams.set("text", q);
  u.searchParams.set("size", extra.size || "8");
  if (extra.layers) u.searchParams.set("layers", extra.layers);
  u.searchParams.set("focus.point.lat", center.lat);
  u.searchParams.set("focus.point.lon", center.lng);
  u.searchParams.set("boundary.country", "FI");
  u.searchParams.set("lang", "fi");
  const r = await fetch(u, {
      signal,
      headers: { Accept: "application/geo+json, application/json" },
    }),
    raw = await r.text();
  let body = null;
  try {
    body = raw ? JSON.parse(raw) : null;
  } catch {}
  if (!r.ok) {
    const detail = body?.error?.message || body?.message || "";
    const message =
      raw.trim() === "Worker"
        ? "The Cloudflare Worker does not forward place-search requests yet. Deploy the updated Worker with /geocode/autocomplete and /geocode/search enabled."
        : detail ||
          `Place search is unavailable through the ORS proxy (HTTP ${r.status}).`;
    const e = Error(message);
    e.status = r.status;
    throw e;
  }
  if (!body || typeof body !== "object") {
    const e = Error(
      raw.trim() === "Worker"
        ? "The Cloudflare Worker does not forward place-search requests yet. Deploy the updated Worker with /geocode/autocomplete and /geocode/search enabled."
        : "The ORS proxy returned a non-JSON place-search response.",
    );
    e.status = r.status;
    throw e;
  }
  return body;
}
async function searchPlaces(q, signal) {
  const center = Number.isFinite(stops[0]?.lat)
    ? { lat: stops[0].lat, lng: stops[0].lon }
    : map.getCenter();
  let data;
  try {
    data = await requestPlaceSearch("/geocode/autocomplete", q, center, signal);
  } catch (e) {
    if (e.name === "AbortError") throw e;
    if (![404, 405, 501].includes(e.status)) throw e;
    data = await requestPlaceSearch("/geocode/search", q, center, signal);
  }
  let features = data.features || [];
  if (!features.length) {
    data = await requestPlaceSearch("/geocode/search", q, center, signal);
    features = data.features || [];
  }
  const ranked = rankPlaces(features, q),
    places = ranked
      .map((f) => ({ f, p: placeFromFeature(f) }))
      .filter(({ p }) => p && Number.isFinite(p.lat) && Number.isFinite(p.lon));
  // A street name without a number: put the street's house numbers under it
  const street = !/\d/.test(q)
    ? ranked.find((f) => f?.properties?.layer === "street")
    : null;
  if (street) {
    try {
      const sp = street.properties,
        more = await requestPlaceSearch(
          "/geocode/search",
          [sp.name, sp.locality || sp.localadmin].filter(Boolean).join(" "),
          center,
          signal,
          { layers: "address", size: "40" },
        );
      const numbered = addressesOnStreet(more.features || [], street)
        .map((f) => ({ f, p: placeFromFeature(f) }))
        .filter(({ p }) => p);
      const at = places.findIndex(({ f }) => f === street);
      places.splice(at + 1, 0, ...numbered);
    } catch (e) {
      if (e.name === "AbortError") throw e; // the street alone is still an answer
    }
  }
  return dedupePlaces(places.map(({ p }) => p));
}
function hideStartSuggestions() {
  const box = $("#startSuggestions");
  box.hidden = true;
  box.innerHTML = "";
  $("#startAddress").setAttribute("aria-expanded", "false");
}
function renderStartSuggestions(items, note = "") {
  const box = $("#startSuggestions");
  if (note) {
    box.innerHTML = '<div class="suggestion-note">' + esc(note) + "</div>";
    box.hidden = false;
    $("#startAddress").setAttribute("aria-expanded", "true");
    return;
  }
  if (!items.length) {
    box.innerHTML =
      '<div class="suggestion-note">No matches yet. Try a place name or street address.</div>';
    box.hidden = false;
    $("#startAddress").setAttribute("aria-expanded", "true");
    return;
  }
  box.innerHTML =
    items
      .map(
        (p, i) =>
          '<button type="button" class="suggestion" role="option" aria-selected="' +
          (i === startSuggestIndex) +
          '" data-start-suggestion-index="' +
          i +
          '"><span class="suggestionname">' +
          esc(p.name) +
          '</span><span class="suggestiondetail">' +
          esc(p.label) +
          "</span></button>",
      )
      .join("") +
    '<div class="suggestion-source">Place search · © OpenStreetMap</div>';
  box.hidden = false;
  $("#startAddress").setAttribute("aria-expanded", "true");
}
function chooseStartAddress(place) {
  if (editingLocked()) return notify("End navigation to change the start.");
  if (startSuggestTimer) {
    clearTimeout(startSuggestTimer);
    startSuggestTimer = null;
  }
  if (startSearchController) {
    startSearchController.abort();
    startSearchController = null;
  }
  startMode = "address";
  startLocationLocked = true;
  stops[0] = {
    ...place,
    name: place.label || place.name,
    type: "start",
    pending: false,
  };
  $("#startMode").value = "address";
  $("#startAddress").value = place.label || place.name;
  startSuggestions = [];
  startSuggestIndex = -1;
  startSuggestQuery = "";
  hideStartSuggestions();
  draw(false);
  scheduleRouteBuild();
  notify("Starting address set · route recalculating");
}
async function resolveStartAddress() {
  const q = $("#startAddress").value.trim();
  if (!q) return;
  try {
    let place =
      startSuggestQuery === q && startSuggestions.length
        ? startSuggestions[startSuggestIndex >= 0 ? startSuggestIndex : 0]
        : null;
    if (!place) {
      if (startSearchController) {
        startSearchController.abort();
        startSearchController = null;
      }
      const controller = new AbortController();
      startSearchController = controller;
      const matches = await searchPlaces(q, controller.signal);
      if ($("#startAddress").value.trim() !== q) return;
      place = matches[0];
    }
    if (!place) throw Error("No matching starting address found");
    chooseStartAddress(place);
  } catch (e) {
    if (e.name !== "AbortError") renderStartSuggestions([], e.message);
  }
}
const startAddressInput = $("#startAddress");
startAddressInput.addEventListener("input", () => {
  const q = startAddressInput.value.trim();
  startSuggestions = [];
  startSuggestIndex = -1;
  startSuggestQuery = q;
  if (startSuggestTimer) clearTimeout(startSuggestTimer);
  if (startSearchController) {
    startSearchController.abort();
    startSearchController = null;
  }
  if (q.length < 3) {
    hideStartSuggestions();
    return;
  }
  renderStartSuggestions([], "Searching places…");
  startSuggestTimer = setTimeout(async () => {
    const controller = new AbortController();
    startSearchController = controller;
    try {
      const results = await searchPlaces(q, controller.signal);
      if (startAddressInput.value.trim() !== q) return;
      if (startSearchController === controller) startSearchController = null;
      startSuggestions = results;
      startSuggestIndex = -1;
      renderStartSuggestions(results);
    } catch (e) {
      if (e.name !== "AbortError" && startAddressInput.value.trim() === q)
        renderStartSuggestions([], e.message);
      if (startSearchController === controller) startSearchController = null;
    }
  }, 400);
});
$("#startSuggestions").addEventListener("mousedown", (e) => e.preventDefault());
$("#startSuggestions").addEventListener("click", (e) => {
  const b = e.target.closest("[data-start-suggestion-index]");
  if (!b) return;
  const place = startSuggestions[Number(b.dataset.startSuggestionIndex)];
  if (place) chooseStartAddress(place);
});
startAddressInput.addEventListener("keydown", (e) => {
  if (e.key === "ArrowDown" && startSuggestions.length) {
    e.preventDefault();
    startSuggestIndex = Math.min(
      startSuggestIndex + 1,
      startSuggestions.length - 1,
    );
    renderStartSuggestions(startSuggestions);
  } else if (e.key === "ArrowUp" && startSuggestions.length) {
    e.preventDefault();
    startSuggestIndex = Math.max(startSuggestIndex - 1, 0);
    renderStartSuggestions(startSuggestions);
  } else if (e.key === "Escape") {
    hideStartSuggestions();
  } else if (e.key === "Enter") {
    e.preventDefault();
    if (startSuggestions.length)
      chooseStartAddress(
        startSuggestions[startSuggestIndex >= 0 ? startSuggestIndex : 0],
      );
    else resolveStartAddress();
  }
});
startAddressInput.addEventListener("focus", () => {
  if (startSuggestions.length) renderStartSuggestions(startSuggestions);
});
startAddressInput.addEventListener("blur", () =>
  setTimeout(() => hideStartSuggestions(), 150),
);
$("#startMode").addEventListener("change", () => {
  if (editingLocked()) {
    $("#startMode").value = startMode;
    return notify("End navigation to change the start.");
  }
  startMode = $("#startMode").value;
  startLocationLocked = false;
  if (startSuggestTimer) {
    clearTimeout(startSuggestTimer);
    startSuggestTimer = null;
  }
  if (startSearchController) {
    startSearchController.abort();
    startSearchController = null;
  }
  startSuggestions = [];
  startSuggestIndex = -1;
  hideStartSuggestions();
  if (startMode === "address") {
    stops[0] = {
      name: "Starting address",
      lat: NaN,
      lon: NaN,
      type: "start",
      pending: true,
    };
    $("#startAddressRow").hidden = false;
    $("#startAddress").value = "";
    draw(false);
    scheduleRouteBuild();
    $("#startAddress").focus();
  } else {
    $("#startAddressRow").hidden = true;
    stops[0] = {
      name: "Current location",
      lat: NaN,
      lon: NaN,
      type: "start",
      pending: true,
    };
    draw(false);
    scheduleRouteBuild();
  }
});
function hideAddressSuggestions() {
  const box = $("#addressSuggestions");
  box.hidden = true;
  box.innerHTML = "";
  $("#address").setAttribute("aria-expanded", "false");
}
function renderAddressSuggestions(items, note = "") {
  const box = $("#addressSuggestions");
  if (note) {
    box.innerHTML = `<div class="suggestion-note">${esc(note)}</div>`;
    box.hidden = false;
    $("#address").setAttribute("aria-expanded", "true");
    return;
  }
  if (!items.length) {
    box.innerHTML =
      '<div class="suggestion-note">No matches yet. Try a place name or street address.</div>';
    box.hidden = false;
    $("#address").setAttribute("aria-expanded", "true");
    return;
  }
  box.innerHTML =
    items
      .map(
        (p, i) =>
          `<button type="button" class="suggestion" role="option" aria-selected="${i === suggestionIndex}" data-suggestion-index="${i}"><span class="suggestionname">${esc(p.name)}</span><span class="suggestiondetail">${esc(p.label)}</span></button>`,
      )
      .join("") +
    '<div class="suggestion-source">Place search · © OpenStreetMap</div>';
  box.hidden = false;
  $("#address").setAttribute("aria-expanded", "true");
}
function addWaypoint(place) {
  if (editingLocked()) return notify("End navigation to add stops.");
  if (suggestTimer) {
    clearTimeout(suggestTimer);
    suggestTimer = null;
  }
  if (searchController) {
    searchController.abort();
    searchController = null;
  }
  stops.push({ ...place, name: place.label || place.name, type: "waypoint" });
  $("#address").value = "";
  suggestions = [];
  suggestionIndex = -1;
  suggestionQuery = "";
  hideAddressSuggestions();
  draw(false);
  scheduleRouteBuild();
  notify("Address added · route recalculating");
}
async function addAddress() {
  const q = $("#address").value.trim();
  if (!q) return;
  $("#addAddress").disabled = true;
  if (suggestTimer) {
    clearTimeout(suggestTimer);
    suggestTimer = null;
  }
  if (searchController) {
    searchController.abort();
    searchController = null;
  }
  try {
    let place =
      suggestionQuery === q && suggestions.length
        ? suggestions[suggestionIndex >= 0 ? suggestionIndex : 0]
        : null;
    if (!place) {
      const controller = new AbortController();
      searchController = controller;
      const matches = await searchPlaces(q, controller.signal);
      if ($("#address").value.trim() !== q) return;
      place = matches[0];
    }
    if (!place) throw Error("No matching address found");
    addWaypoint(place);
  } catch (e) {
    if (e.name !== "AbortError") {
      renderAddressSuggestions([], e.message);
      notify(e.message);
    }
  } finally {
    $("#addAddress").disabled = false;
  }
}
const addressInput = $("#address");
addressInput.addEventListener("input", () => {
  let q = addressInput.value.trim();
  suggestions = [];
  suggestionIndex = -1;
  suggestionQuery = q;
  if (suggestTimer) clearTimeout(suggestTimer);
  if (searchController) {
    searchController.abort();
    searchController = null;
  }
  if (q.length < 3) {
    hideAddressSuggestions();
    return;
  }
  renderAddressSuggestions([], "Searching places…");
  suggestTimer = setTimeout(async () => {
    const controller = new AbortController();
    searchController = controller;
    try {
      const results = await searchPlaces(q, controller.signal);
      if (addressInput.value.trim() !== q) return;
      if (searchController === controller) searchController = null;
      suggestions = results;
      suggestionIndex = -1;
      renderAddressSuggestions(results);
    } catch (e) {
      if (e.name !== "AbortError" && addressInput.value.trim() === q)
        renderAddressSuggestions([], e.message);
      if (searchController === controller) searchController = null;
    }
  }, 400);
});
$("#addressSuggestions").addEventListener("mousedown", (e) =>
  e.preventDefault(),
);
$("#addressSuggestions").addEventListener("click", (e) => {
  const b = e.target.closest("[data-suggestion-index]");
  if (!b) return;
  const place = suggestions[Number(b.dataset.suggestionIndex)];
  if (place) addWaypoint(place);
});
addressInput.addEventListener("keydown", (e) => {
  if (e.key === "ArrowDown" && suggestions.length) {
    e.preventDefault();
    suggestionIndex = Math.min(suggestionIndex + 1, suggestions.length - 1);
    renderAddressSuggestions(suggestions);
  } else if (e.key === "ArrowUp" && suggestions.length) {
    e.preventDefault();
    suggestionIndex = Math.max(suggestionIndex - 1, 0);
    renderAddressSuggestions(suggestions);
  } else if (e.key === "Escape") {
    hideAddressSuggestions();
  } else if (e.key === "Enter") {
    e.preventDefault();
    if (suggestions.length)
      addWaypoint(suggestions[suggestionIndex >= 0 ? suggestionIndex : 0]);
    else addAddress();
  }
});
addressInput.addEventListener("focus", () => {
  if (suggestions.length) renderAddressSuggestions(suggestions);
});
addressInput.addEventListener("blur", () =>
  setTimeout(() => hideAddressSuggestions(), 150),
);
$("#addAddress").onclick = addAddress;
let gpxLabel = "GPX track";
const hasImportedGpxTrack = () =>
  Boolean(gpxTrackPoints?.length >= 2 && stops.some((s) => s.gpx));
// An imported track is converted into a road route (its points become
// waypoints), so it has turn instructions, speed limits and cameras like any
// other route. Only when routing is out of reach is the track itself used, as
// recorded; that route is marked `track`.
const isTrackOnlyRoute = () =>
  Boolean(routeData?.features?.[0]?.properties?.track);
async function importGpx(txt, fileName = "") {
  if (editingLocked())
    throw Error("End navigation before importing a GPX file.");
  $("#mapstatus").textContent = "· READING GPX…";
  // Reading and reducing a big recording happens in a worker.
  let title, pts, sampled;
  try {
    ({ title, points: pts, sampled } = await readGpxOffThread(txt, fileName));
  } finally {
    if ($("#mapstatus").textContent === "· READING GPX…")
      $("#mapstatus").textContent = "";
  }
  if (editingLocked())
    throw Error("End navigation before importing a GPX file.");
  gpxLabel = title;
  gpxTrackPoints = pts;
  // The route starts where the track starts, so it can be calculated (and
  // shown with distance, time and directions) without waiting for GPS.
  const [first, ...rest] = sampled;
  startMode = "address";
  startLocationLocked = true;
  $("#startMode").value = "address";
  $("#startAddressRow").hidden = false;
  $("#startAddress").value = first.name || "Track start";
  stops = [
    {
      name: first.name || "Track start",
      lat: first.lat,
      lon: first.lon,
      type: "start",
      pending: false,
      gpxStart: true,
    },
    ...rest.map((p, i) => ({
      ...p,
      name: p.name || "GPX point " + (i + 2),
      type: i === rest.length - 1 ? "end" : "waypoint",
      gpx: true,
    })),
  ];
  draw(false);
  gpxTraceHidden = false;
  syncGpxTrace();
  // Show the whole track right away.
  map.fitBounds(L.latLngBounds(sampled.map((p) => [p.lat, p.lon])).pad(0.18), {
    animate: false,
  });
  scheduleRouteBuild({ fit: false });
  $("#mapstatus").textContent = "· GPX LOADED";
  notify(
    `${title}: ${pts.length} points imported` +
      (sampled.length < pts.length
        ? `, ${sampled.length} used for routing`
        : "") +
      " · route starts at the track start",
  );
}
$("#gpxBtn").onclick = () => {
  filePickerOpened();
  $("#gpxFile").click();
};
// Cancelling the picker also returns to the app.
$("#gpxFile").addEventListener("cancel", restoreFullscreenAfterPicker);
// ---- GPX export ------------------------------------------------------------
function updateExportBtn() {
  const btn = $("#gpxExportBtn");
  if (btn) btn.disabled = !routeData;
}
function buildGpxBlob(fileName) {
  const gpx = buildGPX({
    name: fileName.replace(/\.gpx$/i, ""),
    stops: stops.filter((s) => !s.pending),
    coords: routeData.features[0].geometry.coordinates,
  });
  return new Blob([gpx], { type: "application/gpx+xml" });
}
function downloadGPX(fileName) {
  const url = URL.createObjectURL(buildGpxBlob(fileName));
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}
$("#gpxExportBtn").onclick = () => {
  if (!routeData) return notify("Plan a route first.");
  const dialog = $("#gpxDialog");
  $("#gpxName").value = "kafferacer-route.gpx";
  dialog.showModal?.();
  $("#gpxName").focus();
  $("#gpxName").select?.();
};
$("#privacyBtn").onclick = () => {
  const dialog = $("#privacyDialog");
  dialog.showModal?.();
  dialog.querySelector(".privacybody")?.scrollTo?.(0, 0);
};
$("#gpxCancel").onclick = () => $("#gpxDialog").close?.();
$("#gpxForm").onsubmit = (e) => {
  e.preventDefault();
  if (!routeData) return;
  const fileName = gpxFileName($("#gpxName").value);
  $("#gpxDialog").close?.();
  downloadGPX(fileName);
  notify(`Saved ${fileName}`);
};
$("#gpxFile").onchange = async (e) => {
  restoreFullscreenAfterPicker();
  let f = e.target.files[0];
  if (!f) return;
  try {
    await importGpx(await f.text(), f.name);
  } catch (err) {
    notify(err.message);
  }
  e.target.value = "";
};
async function requestRoute(stopList) {
  const body = {
    coordinates: stopList.map((s) => [s.lon, s.lat]),
    instructions: true,
    language: speech.lang,
    units: "km",
    geometry_simplify: true,
    // ORS defaults to "recommended", which can leave a main road such as
    // Kehä II for a slightly shorter detour; ask for the fastest route.
    preference: "fastest",
  };
  const avoid = avoidFeatures(routeOptions);
  if (avoid.length) body.options = { avoid_features: avoid };
  const response = await fetch(
    `${ORS_PROXY}/v2/directions/driving-car/geojson`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/geo+json, application/json",
      },
      body: JSON.stringify(body),
    },
  );
  const raw = await response.text();
  let data = null;
  try {
    data = raw ? JSON.parse(raw) : null;
  } catch {}
  if (!response.ok || !data)
    throw Error(
      data?.error?.message ||
        data?.message ||
        `Routing request failed (HTTP ${response.status}).`,
    );
  const f = data.features?.[0];
  if (!f || !f.properties) throw Error("No drivable route returned.");
  return data;
}
// Planning only: grab the route line and drop it somewhere else to add a
// waypoint there. It joins the list between the two stops whose leg was
// grabbed, and the route is rebuilt through it.
// The imported GPX trace stays on the map under the route, narrower and
// brighter, so a route that strays from the recording is easy to spot.
function syncGpxTrace() {
  const pts = hasImportedGpxTrack() && !gpxTraceHidden ? gpxTrackPoints : null;
  if (gpxTraceLayer && gpxTraceLayer.tracePoints === pts) {
    gpxTraceLayer.bringToBack();
    return;
  }
  if (gpxTraceLayer) {
    map.removeLayer(gpxTraceLayer);
    gpxTraceLayer = null;
  }
  if (!pts) return;
  // Every point of the recording, unreduced.
  gpxTraceLayer = L.polyline(
    pts.map((p) => [p.lat, p.lon]),
    {
      color: "#3aa0ff",
      weight: 3,
      opacity: 1,
      lineCap: "round",
      lineJoin: "round",
      interactive: false,
    },
  ).addTo(map);
  gpxTraceLayer.tracePoints = pts;
  gpxTraceLayer.bringToBack();
}
// Above the icon canvas, which covers the whole map and would take the touches.
function hitPane() {
  const pane = map.getPane("hitPane");
  if (pane) return "hitPane";
  map.createPane("hitPane", map._rotatePane || undefined).style.zIndex = 460;
  return "hitPane";
}
function removeRouteDrag() {
  if (routeDragCleanup) routeDragCleanup();
  if (routeHitLayer) {
    map.removeLayer(routeHitLayer);
    routeHitLayer = null;
  }
}
function enableRouteDrag(f) {
  removeRouteDrag();
  const coords = f.geometry?.coordinates;
  if (!Array.isArray(coords) || coords.length < 2) return;
  const segments = f.properties?.segments;
  routeHitLayer = L.polyline(
    coords.map((c) => [c[1], c[0]]),
    {
      weight: 30,
      opacity: 0,
      interactive: true,
      bubblingMouseEvents: false,
      className: "route-hit",
      // The one line that needs a page element to take touches, so it stays SVG.
      renderer: (hitRenderer ??= L.svg({ pane: hitPane(), padding: 0.1 })),
    },
  ).addTo(map);
  const el = routeHitLayer.getElement();
  if (!el) return;
  el.style.touchAction = "none";
  el.style.cursor = "grab";
  const stopEvent = (e) => {
    if (editingLocked() || hasImportedGpxTrack()) return;
    e.stopPropagation();
  };
  el.addEventListener("mousedown", stopEvent);
  el.addEventListener("touchstart", stopEvent, { passive: true });
  el.addEventListener("pointerdown", (e) => {
    if (editingLocked() || hasImportedGpxTrack()) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    if (stops.length < 2) return;
    e.stopPropagation();
    e.preventDefault();
    const grab = map.mouseEventToLatLng(e),
      at = insertPosition(
        legEnds(coords, stops, segments),
        nearestIndex(coords, grab.lat, grab.lng),
      ),
      a = stops[at - 1],
      b = stops[at],
      id = e.pointerId,
      x0 = e.clientX,
      y0 = e.clientY;
    let moved = false,
      target = grab,
      handle = null,
      preview = null;
    try {
      el.setPointerCapture(id);
    } catch {}
    map.dragging.disable();
    const finish = () => {
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      el.removeEventListener("pointercancel", cancel);
      if (handle) map.removeLayer(handle);
      if (preview) map.removeLayer(preview);
      try {
        el.releasePointerCapture(id);
      } catch {}
      map.dragging.enable();
      routeDragCleanup = null;
    };
    const move = (ev) => {
      if (!moved && Math.hypot(ev.clientX - x0, ev.clientY - y0) < 8) return;
      moved = true;
      target = map.mouseEventToLatLng(ev);
      const line = [
        [a.lat, a.lon],
        [target.lat, target.lng],
        [b.lat, b.lon],
      ];
      if (!handle) {
        preview = L.polyline(line, {
          color: "#0719b8",
          weight: 4,
          dashArray: "2 8",
          opacity: 0.9,
          interactive: false,
        }).addTo(map);
        handle = L.circleMarker(target, {
          radius: 12,
          color: "#fff",
          weight: 3,
          fillColor: "#0719b8",
          fillOpacity: 1,
          interactive: false,
        }).addTo(map);
      } else {
        preview.setLatLngs(line);
        handle.setLatLng(target);
      }
    };
    const up = (ev) => {
      finish();
      // A tap, not a drag: whatever icon lies under the line gets it.
      if (!moved) iconMarker.tap(ev.clientX, ev.clientY);
      if (!moved || editingLocked()) return;
      stops = insertStopAt(stops, at, {
        name: "Map waypoint",
        lat: target.lat,
        lon: target.lng,
        type: "waypoint",
      });
      draw(false);
      scheduleRouteBuild({ fit: false });
      notify("Waypoint added · route recalculating");
    };
    const cancel = () => finish();
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", cancel);
    routeDragCleanup = finish;
  });
}
function applyRoute(data, { fit = true } = {}) {
  const f = data.features[0],
    prop = f.properties;
  if (routeLayer) map.removeLayer(routeLayer);
  if (routeCoreLayer) map.removeLayer(routeCoreLayer);
  routeData = data;
  updateExportBtn();
  view3d.setRoute(f);
  routeLayer = L.geoJSON(f, {
    style: {
      color: "#152018",
      weight: 12,
      opacity: 0.18,
      lineCap: "round",
      lineJoin: "round",
      interactive: false,
    },
  }).addTo(map);
  routeCoreLayer = L.geoJSON(f, {
    style: {
      color: "#0719b8",
      weight: 10,
      opacity: 0.98,
      lineCap: "round",
      lineJoin: "round",
      interactive: false,
    },
  }).addTo(map);
  enableRouteDrag(f);
  syncGpxTrace();
  if (fit)
    map.fitBounds(routeCoreLayer.getBounds().pad(0.18), { animate: false });
  const dist = prop.summary.distance,
    time = prop.summary.duration;
  routeDurationSec = time;
  $("#distance").textContent =
    dist >= 100 ? `${Math.round(dist)} km` : `${dist.toFixed(1)} km`;
  $("#duration").textContent = `${prop.track ? "~" : ""}${formatTime(time)}`;
  $("#duration").title = prop.track
    ? "Estimated at 25 km/h from the GPX track distance"
    : "Estimated route time";
  const allSteps = (prop.segments || []).flatMap((x) => x.steps || []),
    steps =
      stops.some((s) => s.gpx) && !prop.track
        ? tidyGpxSteps(allSteps)
        : allSteps;
  $("#turns").textContent = steps.length;
  navSteps = steps;
  rebuildRoadbook();
  $("#mapstatus").textContent =
    `· ${stops.length} STOPS · ${dist.toFixed(0)} KM`;
  if (typeof offlineButtons === "function") offlineButtons();
}
// A bar for the paced passes of an imported track. Each pass takes the pause
// before it plus a request, so the bar creeps towards the end of the pass.
let trackProgressTimer = 0;
function showTrackProgress(done, total) {
  clearTimeout(trackProgressTimer);
  const box = $("#trackProgress"),
    fill = $("#trackProgressFill"),
    from = ((done - 1) / total) * 100,
    to = (done / total) * 100,
    ms = (done > 1 ? TRACK_PASS_GAP_MS : 0) + 4000;
  box.hidden = false;
  box.setAttribute("aria-valuenow", String(Math.round(from)));
  $("#trackProgressText").textContent =
    total > 1 ? `Snapping to roads · ${done}/${total}` : "Snapping to roads";
  fill.style.transitionDuration = "0ms";
  fill.style.width = `${from}%`;
  void fill.offsetWidth; // restart the transition from here
  fill.style.transitionDuration = `${ms}ms`;
  fill.style.width = `${Math.max(from, to - 2)}%`;
}
function finishTrackProgress() {
  const fill = $("#trackProgressFill");
  $("#trackProgress").setAttribute("aria-valuenow", "100");
  fill.style.transitionDuration = "250ms";
  fill.style.width = "100%";
  trackProgressTimer = setTimeout(hideTrackProgress, 500);
}
function hideTrackProgress() {
  clearTimeout(trackProgressTimer);
  $("#trackProgress").hidden = true;
}
const trackPassCache = new Map(); // finished passes of an imported track
async function buildRoute({
  startNavigation = false,
  fit = true,
  serial = ++routeBuildSerial,
} = {}) {
  clearRoute(startNavigation);
  hideTrackProgress();
  if (stops.length < 2 && !hasImportedGpxTrack()) {
    $("#navigateBtn").disabled = !canNavigate();
    if (startNavigation) {
      navStarting = false;
      syncNavButton();
      exitAndroidFullscreen();
      $("#navBanner").hidden = true;
    }
    return notify("Add a waypoint to build a route.");
  }
  if (startMode === "address" && !startLocationLocked) {
    $("#navigateBtn").disabled = true;
    if (startNavigation) {
      navStarting = false;
      syncNavButton();
      exitAndroidFullscreen();
      $("#navBanner").hidden = true;
    }
    return notify("Choose a starting address first.");
  }
  $("#navigateBtn").disabled = true;
  try {
    let p = null;
    // With the live location running the start is already up to date.
    if (
      startMode === "current" &&
      !startLocationLocked &&
      !hasImportedGpxTrack()
    )
      p = await getCurrentPosition();
    if (serial !== routeBuildSerial) return;
    if (p) {
      fixStartLocation(p, true);
      updatePositionMarker(
        p.coords.latitude,
        p.coords.longitude,
        p.coords.heading,
        p.coords.speed,
      );
    }
    draw(false);
    if (startNavigation || (p && fit))
      map.setView([stops[0].lat, stops[0].lon], 15, { animate: false });
    if (startNavigation) {
      $("#navInstruction").textContent = "Finding your route…";
      $("#navDistance").textContent = "Connecting to route service";
    }
    let data;
    try {
      if (hasImportedGpxTrack()) {
        // Snap the track to roads in a few paced passes (one router request
        // each), so a long track follows the recording closely without
        // running into the router's per-minute limit.
        data = await routeTrackPasses(
          await reduceTrackOffThread(gpxTrackPoints, trackRoutePoints()),
          requestRoute,
          {
            cache: trackPassCache,
            keyOf: (piece) =>
              `${speech.lang}|${avoidFeatures(routeOptions).join(",")}|` +
              piece.map((p) => `${p.lon},${p.lat}`).join(";"),
            isStale: () => serial !== routeBuildSerial,
            onPass: showTrackProgress,
          },
        );
        finishTrackProgress();
      } else data = await requestRoute(stops);
    } catch (err) {
      if (serial !== routeBuildSerial) return; // a newer build took over
      hideTrackProgress();
      data = startNavigation ? savedRouteFor(stops, err) : null;
      if (data) notify("Offline · using your saved route");
      else if (hasImportedGpxTrack()) {
        // No routing available: guide along the track as recorded.
        data = routeFromGpxTrack(gpxTrackPoints, speech.lang);
        notify("Routing unavailable · following the track as recorded");
      } else throw err;
    }
    if (serial !== routeBuildSerial) return;
    applyRoute(data, { fit: !startNavigation && fit });
    if (data === savedRoute?.routeData) {
      speedLimits = savedRoute.speedLimits ?? null;
      setCameras(savedRoute.cameras ?? null);
    } else loadCameras();
    if (data !== savedRoute?.routeData)
      notify(
        hasImportedGpxTrack()
          ? `${gpxLabel} · converted to a route`
          : "Route ready · ride safe",
      );
    if (startNavigation) startNavigationMode();
  } catch (e) {
    if (serial === routeBuildSerial) {
      notify(e.message);
      if (startNavigation) {
        navStarting = false;
        syncNavButton();
        exitAndroidFullscreen();
        $("#navBanner").hidden = true;
        $("#navInstruction").textContent = "Navigation not started";
        $("#navDistance").textContent = "Open the menu to retry";
        $("#navArrow").textContent = "!";
      }
    }
  } finally {
    if (serial === routeBuildSerial) {
      $("#navigateBtn").disabled = false;
    }
  }
}
// ---- Offline map: save the map along a planned route, ride without signal ----
const offlineTileUrl = (z, x, y) => `${ORS_PROXY}/tiles/${z}/${x}/${y}.png`;
const offlineStreetTileUrl = (z, x, y) =>
  BASE_MAPS.street.url.replace("{z}", z).replace("{x}", x).replace("{y}", y);
let savedRoute = null; // last saved/loaded route; used when routing is unreachable
let offlineJob = null; // AbortController while a download runs
let offlineTileDownloadActive = false;
const sameRoute = (a, b) =>
  a.length === b.length &&
  Math.abs(a.at(-1).lat - b.at(-1).lat) < 1e-5 &&
  Math.abs(a.at(-1).lon - b.at(-1).lon) < 1e-5;
// The saved route is only used when routing failed because there is no signal
// and the rider asks for the same destination (and waypoints) as saved.
function savedRouteFor(stopList, err) {
  const noSignal = navigator.onLine === false || err instanceof TypeError;
  if (!noSignal || !savedRoute?.routeData) return null;
  return sameRoute(stopList, savedRoute.stops) ? savedRoute.routeData : null;
}
const mb = (bytes) => `${Math.max(1, Math.round(bytes / 1e6))} MB`;
function offlineButtons() {
  const busy = !!offlineJob;
  const canCancel = busy && offlineTileDownloadActive;
  $("#offlineSave").disabled = busy || !routeData || !window.caches;
  $("#offlineCancel").hidden = !canCancel;
  $("#offlineCancel").disabled = !canCancel;
  $("#offlineSave").hidden = busy;
  $("#offlineLoad").hidden = busy || !savedRoute;
  $("#offlineClear").hidden = busy || !savedRoute;
}
async function refreshOfflineState() {
  if (!window.caches) {
    $("#offlineInfo").textContent = "Offline maps are not supported here.";
    return offlineButtons();
  }
  try {
    // caches.open() would create the cache, so look before opening it.
    const exists = await caches.has(OFFLINE_CACHE);
    const cache = exists ? await openOfflineCache() : null;
    const saved = cache ? await readSavedRoute(cache) : null;
    if (saved && !savedRoute) savedRoute = saved;
    if (!saved) savedRoute = null;
    if (saved && !offlineJob) {
      const n = await countSavedTiles(cache);
      $("#offlineInfo").textContent =
        `Saved: ${saved.name} · Maastokartta + 2D street map · ${n} tiles (≈${mb(n * 30000)})${saved.complete ? "" : " · incomplete"}`;
    } else if (!offlineJob) {
      $("#offlineInfo").textContent =
        "Plan a route, then save Maastokartta and 2D street map tiles along it for offline use.";
    }
  } catch {}
  offlineButtons();
}
function setOfflineProgress(done, total) {
  $("#offlineBar").hidden = false;
  $("#offlineBarFill").style.width = `${total ? (done / total) * 100 : 0}%`;
  $("#offlineInfo").textContent = `Saving maps… ${done} / ${total} tiles`;
}
async function saveOfflineMap() {
  if (offlineJob || !routeData) return;
  const coords = routeData.features[0].geometry.coordinates;
  const topoPlan = planOfflineTiles(coords, offlineTileUrl);
  const streetPlan = planOfflineTiles(
    coords,
    offlineStreetTileUrl,
    OFFLINE_STREET_PLAN,
    OFFLINE_STREET_MAX_TILES,
  );
  const plan = {
    urls: [...topoPlan.urls, ...streetPlan.urls],
    count: topoPlan.count + streetPlan.count,
    tooMany: topoPlan.tooMany || streetPlan.tooMany,
  };
  if (plan.tooMany) {
    $("#offlineInfo").textContent =
      "This route is too long to save both maps in one go. Save it in shorter parts.";
    return notify("Route too long to save offline");
  }
  const estimate = plan.count * 30000;
  try {
    const { quota, usage } = await navigator.storage.estimate();
    if (quota && quota - usage < estimate * 1.2) {
      $("#offlineInfo").textContent =
        `Not enough free storage for both maps (need ≈${mb(estimate)}).`;
      return notify("Not enough storage for the offline map");
    }
  } catch {}
  if (estimate > 250e6 && !confirm(`Save about ${mb(estimate)} of map data?`))
    return;
  try {
    await navigator.storage?.persist?.(); // ask the browser not to evict it
  } catch {}
  const ctrl = new AbortController();
  offlineJob = ctrl;
  offlineButtons();
  setOfflineProgress(0, plan.count);
  $("#offlineInfo").textContent = "Preparing offline maps…";
  // A lookup still running has only part of the route: wait for all of it.
  const limits = (await limitsJob) ?? speedLimits ?? (await loadSpeedLimits());
  const cams = (await camerasJob) ?? cameras ?? (await loadCameras());
  const meta = {
    speedLimits: limits,
    cameras: cams,
    gpxLabel: hasImportedGpxTrack() ? gpxLabel : null,
    gpxTrackPoints: hasImportedGpxTrack() ? gpxTrackPoints : null,
    name: `${stops[0].name} → ${stops.at(-1).name}`,
    stops: stops.map(({ name, lat, lon, type, gpx, gpxStart }) => ({
      name,
      lat,
      lon,
      type,
      gpx,
      gpxStart,
    })),
    routeData,
    promptLang: speech.lang,
  };
  let result = null;
  try {
    const cache = await openOfflineCache();
    await writeSavedRoute(cache, { ...meta, complete: false });
    savedRoute = { ...meta, complete: false };
    offlineTileDownloadActive = true;
    offlineButtons();
    result = await downloadTiles({
      urls: plan.urls,
      cache,
      signal: ctrl.signal,
      onProgress: (p) => setOfflineProgress(p.done, p.total),
    });
    offlineTileDownloadActive = false;
    offlineButtons();
    const complete = result.reason === "done" && result.failed === 0;
    savedRoute = { ...meta, complete };
    await writeSavedRoute(cache, savedRoute);
  } catch (e) {
    notify("Offline map failed · " + e.message);
  } finally {
    offlineTileDownloadActive = false;
    offlineJob = null;
    offlineButtons();
    $("#offlineBar").hidden = true;
  }
  await refreshOfflineState();
  if (result?.reason === "quota") notify("Storage full · map partly saved");
  else if (result?.reason === "cancelled") notify("Saving cancelled");
  else if (result?.failed)
    notify(`Map saved, ${result.failed} tiles missing · try again`);
  else if (result) notify("Offline map saved");
}
async function loadSavedRoute() {
  if (!savedRoute?.routeData) return notify("No saved route");
  stopNavigation(false);
  clearRoute();
  stops = savedRoute.stops.map((s) => ({ ...s, pending: false }));
  gpxTrackPoints = savedRoute.gpxTrackPoints ?? null;
  gpxLabel = savedRoute.gpxLabel || "GPX track";
  startLocationLocked = false;
  startMode = "current";
  $("#startMode").value = "current";
  if (navigator.onLine === false && baseMap !== "topo") {
    setBaseMap("topo");
    applyRememberedZoom();
    notify("Offline · switched to the saved topographic map");
  }
  draw(false);
  gpxTraceHidden = false;
  applyRoute(savedRoute.routeData, { fit: true });
  speedLimits = savedRoute.speedLimits ?? null;
  setCameras(savedRoute.cameras ?? null);
  $("#navigateBtn").disabled = false;
  offlineButtons();
  closePlanner();
}
$("#offlineSave").onclick = saveOfflineMap;
$("#offlineCancel").onclick = () => offlineJob?.abort();
$("#offlineLoad").onclick = loadSavedRoute;
$("#offlineClear").onclick = async () => {
  if (!confirm("Delete the saved offline map and route?")) return;
  await clearOffline();
  savedRoute = null;
  await refreshOfflineState();
  notify("Offline map deleted");
};
$("#baseMap").onchange = (e) => {
  setBaseMap(e.target.value);
  applyRememberedZoom();
};
// READY (top right) means the device is online and the proxy answers.
const PROXY_CHECK_MS = 30000,
  PROXY_TIMEOUT_MS = 6000;
let proxyUp = true;
function showReady() {
  const ok = navigator.onLine !== false && proxyUp;
  $("#readyBadge")?.classList.toggle("notready", !ok);
  const text = $("#readyText");
  if (text) text.textContent = ok ? "READY" : "NOT READY";
}
async function checkProxy() {
  if (navigator.onLine === false) {
    proxyUp = false;
    return showReady();
  }
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), PROXY_TIMEOUT_MS);
  try {
    // no-cors: any answer from the Worker counts, only a network failure or
    // a timeout means it cannot be reached.
    await fetch(`${ORS_PROXY}/`, {
      mode: "no-cors",
      cache: "no-store",
      signal: ctl.signal,
    });
    proxyUp = true;
  } catch {
    proxyUp = false;
  }
  clearTimeout(timer);
  showReady();
}
function showConnection() {
  const el = $("#serviceStatus");
  const off = navigator.onLine === false;
  el.classList.toggle("offline", off);
  el.innerHTML = `<i class="dot"></i> ${off ? "OFFLINE · SAVED MAPS" : "MAPS ONLINE"}`;
  checkProxy();
}
window.addEventListener("online", showConnection);
window.addEventListener("offline", showConnection);
showConnection();
setInterval(checkProxy, PROXY_CHECK_MS).unref?.();
refreshOfflineState();
// One button starts and stops navigation.
$("#navigateBtn").onclick = () => {
  speech.intercom.unlock(); // a tap is needed before the browser plays any sound
  if (navActive || navStarting) {
    closePlanner();
    return endRide();
  }
  if (stops.length < 2)
    return notify("Add an address or tap the map to add a waypoint.");
  stopNavigation(false, true);
  enterAndroidFullscreen();
  navStarting = true;
  syncNavButton();
  closePlanner();
  $("#navBanner").hidden = false;
  $("#navArrow").textContent = "…";
  $("#navInstruction").textContent = "Getting your location…";
  $("#navDistance").textContent = "Preparing your ride";
  $("#mapstatus").textContent = "· STARTING NAVIGATION";
  requestScreenWakeLock();
  buildRoute({ startNavigation: true });
};
function getCurrentPosition() {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation)
      return reject(Error("Location is not available in this browser."));
    navigator.geolocation.getCurrentPosition(
      resolve,
      (err) =>
        reject(
          Error(
            err.code === 1
              ? "Allow location access to navigate."
              : "Could not get your location. Check GPS and try again.",
          ),
        ),
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 1000 },
    );
  });
}
// The app always follows the rider's position, also before and after a ride:
// the blue arrow moves with the GPS, and with "Start from current location"
// the route start follows it too (the route is rebuilt once the rider has
// moved a good way from where it was calculated). Navigation has its own
// watch, so this one pauses while a ride is on.
const LIVE_REROUTE_M = 500,
  LIVE_REROUTE_MIN_MS = 60000;
let liveWatchId = null,
  liveLast = null,
  recentreOnFix = false,
  liveFixes = 0,
  liveRouteFrom = null,
  liveRouteAt = 0;
// The "tap anywhere" tip goes away for good once the rider has moved faster
// than 5 km/h for 3 seconds, or when it is clicked.
const TIP_HIDE_KMH = 5,
  TIP_HIDE_MS = 3000;
let tipMovingSince = 0;
function hideTip() {
  const tip = $(".mapbottom");
  if (tip) tip.hidden = true;
}
function watchTipSpeed(speedMs) {
  if (!Number.isFinite(speedMs) || speedMs * 3.6 <= TIP_HIDE_KMH) {
    tipMovingSince = 0;
    return;
  }
  tipMovingSince ||= Date.now();
  if (Date.now() - tipMovingSince >= TIP_HIDE_MS) hideTip();
}
$(".hint").onclick = hideTip;
// Speed limit while idling (no ride on): the roads around the rider are
// fetched (through the same Worker/Overpass path as for a route) and the sign
// shows the limit of the road the rider is on. A new request is only made when
// the road is not in what is already known, which is after moving about 30 m
// off it, or after 400 m; failed requests wait 30 s.
const IDLE_CAMERA_RADIUS_M = 3000,
  IDLE_CAMERA_REFRESH_M = 1500;
let idleCameraAt = null,
  idleCameraBusy = false,
  idleCameraFailedAt = 0,
  idleWays = [],
  idleFetchAt = null, // [lon, lat] of the last request
  idleFetchBusy = false,
  idleFetchFailedAt = 0;
async function fetchIdleWays(lat, lon) {
  idleFetchBusy = true;
  idleFetchAt = [lon, lat];
  try {
    idleWays =
      (await roadData.waysAround(lat, lon, IDLE_WAYS_RADIUS_M)) ??
      (await fetchSpeedWays([[lat, lon]], IDLE_WAYS_RADIUS_M));
    idleFetchFailedAt = 0;
  } catch {
    idleFetchFailedAt = Date.now();
  } finally {
    idleFetchBusy = false;
  }
  if (liveLast && !navActive) updateIdleSpeedLimit(liveLast[1], liveLast[0]);
}
async function fetchIdleCameras(lat, lon) {
  idleCameraBusy = true;
  idleCameraAt = [lon, lat];
  try {
    idleCameras =
      (await roadData.camerasAround(lat, lon, IDLE_CAMERA_RADIUS_M)) ??
      (await fetchCameras([[lat, lon]], IDLE_CAMERA_RADIUS_M));
    idleCameraFailedAt = 0;
    renderCameraIcons();
  } catch {
    idleCameraFailedAt = Date.now();
  } finally {
    idleCameraBusy = false;
  }
}
// Idle camera warnings: the same voice and suggestion box as when navigating,
// for cameras ahead on the road the rider is driving along.
function updateIdleCameras(lat, lon, heading, speedMs) {
  if (
    !idleCameraBusy &&
    Date.now() - idleCameraFailedAt >= IDLE_LIMIT_RETRY_MS &&
    (!idleCameraAt ||
      haversine(idleCameraAt, [lon, lat]) > IDLE_CAMERA_REFRESH_M)
  )
    fetchIdleCameras(lat, lon);
  if (!idleCameras.length || !(Number(speedMs) > 1.5)) return hideCameraBox();
  for (const id of idleCameraFired.keys()) {
    const c = idleCameras.find((x) => x.id === id);
    if (!c || haversine([lon, lat], [c.lon, c.lat]) > 400)
      idleCameraFired.delete(id); // far away again: warn next time too
  }
  const { events, active } = idleCameraAlerts(
    idleCameras,
    [lon, lat],
    heading,
    idleCameraFired,
  );
  showCameraAlerts(events, active);
}
const idleCameraFired = new Map();
function updateIdleSpeedLimit(lat, lon, heading = null, speedMs = null) {
  const moving = Number.isFinite(speedMs) && speedMs > 1.5, // heading is only reliable when moving
    limit = limitNearPoint(idleWays, lat, lon, moving ? heading : null);
  showSpeedLimit(limit, inFinland(lat, lon));
  if (idleFetchBusy || Date.now() - idleFetchFailedAt < IDLE_LIMIT_RETRY_MS)
    return;
  const moved = idleFetchAt ? haversine(idleFetchAt, [lon, lat]) : Infinity;
  if ((!limit && moved > IDLE_LIMIT_NEAR_M) || moved > IDLE_LIMIT_REFRESH_M)
    fetchIdleWays(lat, lon);
}
// Fuel stations of the stretch ahead go into the device while riding (idle or
// navigating); looked at most every 5 s, the fuel module decides the rest.
let fuelAheadAt = 0;
function prefetchFuelAhead(points) {
  if (Date.now() - fuelAheadAt < 5000) return;
  fuelAheadAt = Date.now();
  fuel.prefetch(points).catch(() => {});
}
function onLivePosition(pos) {
  if (navActive || navStarting || stopEditing) return;
  const { latitude: lat, longitude: lon } = pos.coords;
  group.share(lat, lon);
  liveLast = [lon, lat];
  if (recentreOnFix) {
    recentreOnFix = false;
    centreOnRider(lat, lon);
  }
  const previousFix = window.lastFix;
  updatePositionMarker(lat, lon, pos.coords.heading, pos.coords.speed, {
    rotateMap: false,
  });
  followHeading(
    Number(pos.coords.speed) >= 1.5 ||
      (previousFix && haversine(previousFix, [lon, lat]) >= 8),
  );
  updateIdleSpeedLimit(lat, lon, pos.coords.heading, pos.coords.speed);
  updateIdleCameras(lat, lon, pos.coords.heading, pos.coords.speed);
  prefetchFuelAhead(
    positionAhead(lat, lon, pos.coords.heading, pos.coords.speed),
  );
  if (liveFixes++ === 0 && stops.length < 2) centreOnRider(lat, lon);
  watchTipSpeed(pos.coords.speed);
  if (startMode !== "current") return;
  const first = !startLocationLocked;
  fixStartLocation(pos, true);
  if (first && stops.length > 1) {
    liveRouteFrom = [lon, lat];
    liveRouteAt = Date.now();
    return scheduleRouteBuild({ fit: false });
  }
  if (
    stops.length > 1 &&
    liveRouteFrom &&
    Date.now() - liveRouteAt > LIVE_REROUTE_MIN_MS &&
    haversine(liveRouteFrom, [lon, lat]) > LIVE_REROUTE_M
  ) {
    liveRouteFrom = [lon, lat];
    liveRouteAt = Date.now();
    scheduleRouteBuild({ fit: false });
  }
}
// Idle heading-up: while the rider moves the map turns so that the direction of
// travel points up, the same way as when navigating (same smoothing, and the
// rider sits at RIDER_SCREEN_Y). Standing still leaves the map as it is;
// dragging the map pauses the turning for IDLE_PAUSE_MS.
const IDLE_PAUSE_MS = 10000,
  IDLE_FOLLOW_LINGER_MS = 4000;
let idleFollowFrame = 0,
  idleMovingAt = 0,
  idlePausedUntil = 0;
function followHeading(moving) {
  if (navActive || stopEditing || Date.now() < idlePausedUntil) return;
  if (moving) idleMovingAt = Date.now();
  if (!moving || window.navArrowDirection == null) return;
  if (!document.body.classList.contains("heading-up")) {
    document.body.classList.add("heading-up"); // map element grows, see css
    window.lastMapHeading = -(map.getBearing?.() ?? 0);
    // Moving: the default navigation zoom of the chosen map, as when navigating.
    const at = window.riderMarker?.getLatLng();
    if (at && Math.abs(map.getZoom() - navMinZoom()) > 0.01)
      centreOnRider(at.lat, at.lng, navMinZoom());
  }
  const current = window.lastMapHeading ?? window.navArrowDirection,
    delta = ((window.navArrowDirection - current + 540) % 360) - 180;
  if (
    Math.abs(delta) >= HEADING_DEADBAND_DEG ||
    window.navTargetHeading == null
  )
    window.navTargetHeading = window.navArrowDirection;
  if (!idleFollowFrame) {
    headingLastTick = performance.now();
    idleFollowFrame = requestAnimationFrame(idleFollowStep);
  }
}
function idleFollowStep(now) {
  idleFollowFrame = 0;
  if (
    navActive ||
    stopEditing ||
    Date.now() < idlePausedUntil ||
    Date.now() - idleMovingAt > IDLE_FOLLOW_LINGER_MS
  )
    return;
  idleFollowFrame = requestAnimationFrame(idleFollowStep);
  if (now - headingLastApply < HEADING_FRAME_MS) return;
  const dt = Math.min(0.1, (now - headingLastTick) / 1000),
    current = window.lastMapHeading ?? window.navTargetHeading,
    delta = ((window.navTargetHeading - current + 540) % 360) - 180;
  headingLastTick = now;
  headingLastApply = now;
  const eased = delta * (1 - Math.exp(-dt / HEADING_TAU_S)),
    limit = HEADING_MAX_DEG_PER_S * dt,
    step =
      Math.abs(delta) < 0.2 ? delta : Math.max(-limit, Math.min(limit, eased));
  applyHeading((current + step + 360) % 360);
}
function stopIdleFollow() {
  if (idleFollowFrame) cancelAnimationFrame(idleFollowFrame);
  idleFollowFrame = 0;
}
map.on("dragstart", () => {
  if (navActive || navCameraUpdating) return;
  idlePausedUntil = Date.now() + IDLE_PAUSE_MS;
  stopIdleFollow();
});
// Standing still doesn't need a high-accuracy fix every second: see gps-tier.js
// for when the idle watch drops to low accuracy and when it comes back. The
// tier is applied whenever the watch runs; a watch stopped on purpose (ride on,
// stop editing) stays stopped, and starting it again always starts live.
const gpsTier = createGpsTier(haversine);
let liveThrottled = false,
  probeTimer = 0;
function liveWatchOptions() {
  return liveThrottled
    ? { enableHighAccuracy: false, maximumAge: 10000, timeout: 60000 }
    : { enableHighAccuracy: true, maximumAge: 1000, timeout: 20000 };
}
function openLiveWatch() {
  liveWatchId = navigator.geolocation.watchPosition(
    onThrottledPosition,
    () => {},
    liveWatchOptions(),
  );
}
function syncLiveTier(throttled) {
  liveThrottled = throttled;
  clearTimeout(probeTimer);
  probeTimer = 0;
  if (liveWatchId === null) return; // stopped on purpose: stays stopped
  stopLiveLocation();
  openLiveWatch(); // re-registers with the new options
  // low-accuracy fixes may never show that the ride began: look with GNSS
  if (throttled)
    probeTimer = setTimeout(() => {
      gpsTier.reset();
      syncLiveTier(false);
    }, PROBE_MS);
}
function onThrottledPosition(position) {
  const c = position.coords;
  const change = gpsTier.onFix(
    {
      speed: c.speed,
      lat: c.latitude,
      lon: c.longitude,
      accuracy: c.accuracy,
    },
    Date.now(),
  );
  if (change) syncLiveTier(change === "throttle");
  // every fix still reaches the handler, which no-ops while navigating/editing
  onLivePosition(position);
}
function startLiveLocation() {
  if (liveWatchId !== null || !navigator.geolocation) return;
  gpsTier.reset();
  liveThrottled = false;
  clearTimeout(probeTimer);
  openLiveWatch();
}
function stopLiveLocation() {
  if (liveWatchId === null) return;
  navigator.geolocation.clearWatch(liveWatchId);
  liveWatchId = null;
}
$("#locBtn").onclick = async () => {
  try {
    const p = await getCurrentPosition();
    idlePausedUntil = 0;
    onLivePosition(p);
    // Keep the zoom the rider chose (in this mode); a fitted overview or a
    // default is not theirs and falls back to the idle zoom.
    centreOnRider(
      p.coords.latitude,
      p.coords.longitude,
      rememberedZoom(
        document.body.classList.contains("heading-up") ? "nav" : "idle",
      ) ?? idleZoom(),
    );
    notify("Located you");
  } catch (e) {
    notify(e.message);
  }
};
startLiveLocation();
function startNavigationMode() {
  if (!routeData || !navSteps.length)
    return notify("Build a route before navigating.");
  if (!navigator.geolocation)
    return notify("Location is not available in this browser.");
  navStarting = false;
  navActive = true;
  lockRotation(true);
  stopLiveLocation();
  stopIdleFollow();
  document.body.classList.add("navigation-active");
  if (!speedLimits) loadSpeedLimits();
  if (!cameras) loadCameras();
  cameraFired = new Map();
  requestScreenWakeLock();
  // Every ride starts at the map's default navigation zoom; zooming during
  // the ride still sticks until it ends.
  navBaseZoom = BASE_MAPS[baseMap].navMinZoom;
  navProgrammaticZoom = null;
  window.lastFix = null;
  window.lastMapHeading = null;
  stopHeadingEase();
  showSpeedLimit(null);
  prepareNavProgress();
  // The turn box only appears shortly before a turn (see TURN_BANNER_M).
  $("#navBanner").hidden = true;
  showDistanceLeft(null);
  $("#mapstatus").textContent = "· NAVIGATION ACTIVE";
  $("#navigateBtn").innerHTML = NAV_STOP_LABEL;
  speech.speakTurn(
    navPrompt(
      "navStarted",
      speech.lang,
      turnInstruction(navSteps[0], speech.lang),
    ),
  );
  if (navWatchId !== null) navigator.geolocation.clearWatch(navWatchId);
  navWatchId = navigator.geolocation.watchPosition(
    onNavPosition,
    (err) =>
      notify(
        err.code === 1
          ? "Location permission is needed for navigation."
          : "GPS signal lost. Waiting for location…",
      ),
    { enableHighAccuracy: true, maximumAge: 1000, timeout: 15000 },
  );
  if (navigator.vibrate) navigator.vibrate(80);
}
// An installed app (display: fullscreen / standalone in the manifest) already
// has the whole screen. Asking the browser for fullscreen on top of that and
// leaving it again when the ride ends resizes the window without the page
// being told, which pushed the zoom buttons and map credits off screen.
const runsAsInstalledApp = () => {
  try {
    return isStandalone();
  } catch {
    return false;
  }
};
// Full screen is always on: the installed app is full screen by its manifest;
// in a browser tab Android is asked for it on the first tap (the browser needs
// a tap) and again after any tap if it has been left. A ride ending does not
// leave full screen.
// `force` also asks the installed app: the system file picker takes it out of
// full screen (status bar comes back as a white banner) and it must be asked
// again when the rider returns.
async function enterAndroidFullscreen(force = false) {
  if (
    !/Android/i.test(navigator.userAgent) ||
    document.fullscreenElement ||
    (runsAsInstalledApp() && !force) ||
    !document.documentElement.requestFullscreen
  )
    return false;
  try {
    await document.documentElement.requestFullscreen({ navigationUI: "hide" });
    androidFullscreenActive = true;
    return true;
  } catch {
    return false;
  }
}
// Back from a file picker (GPX import): full screen again. The browser may
// refuse until the next touch, so the first tap afterwards asks again.
let fullscreenAfterPicker = false;
function restoreFullscreenAfterPicker() {
  if (!fullscreenAfterPicker) return;
  const tries = [0, 250, 800, 1600];
  tries.forEach((ms) =>
    setTimeout(async () => {
      if (!fullscreenAfterPicker) return;
      if (document.fullscreenElement || (await enterAndroidFullscreen(true)))
        fullscreenAfterPicker = false;
      scheduleMapResize();
    }, ms),
  );
}
function filePickerOpened() {
  fullscreenAfterPicker = true;
}
// Anything in the menu can take Android out of full screen (the on-screen
// keyboard of an input, a dialog, the file picker) and leave the system bars
// showing. Such use is noted, and full screen is asked for again when it ends:
// the planner closes, a dialog closes, or the keyboard goes away.
const markFullscreenPending = filePickerOpened;
document.addEventListener(
  "focusin",
  (e) => {
    if (e.target?.matches?.("input, select, textarea")) markFullscreenPending();
  },
  { passive: true },
);
document.addEventListener(
  "focusout",
  (e) => {
    if (e.target?.matches?.("input, select, textarea"))
      setTimeout(restoreFullscreenAfterPicker, 300); // after the keyboard hides
  },
  { passive: true },
);
for (const dialog of document.querySelectorAll("dialog")) {
  new MutationObserver(() => {
    if (dialog.open) markFullscreenPending();
  }).observe(dialog, { attributes: true, attributeFilter: ["open"] });
  dialog.addEventListener("close", () => restoreFullscreenAfterPicker());
}
// The on-screen keyboard resizes the visual viewport; when it shrinks back,
// ask for full screen again.
let lastViewportH = window.visualViewport?.height ?? window.innerHeight ?? 0;
window.visualViewport?.addEventListener(
  "resize",
  () => {
    const h = window.visualViewport.height;
    if (h > lastViewportH + 80) restoreFullscreenAfterPicker();
    lastViewportH = h;
  },
  { passive: true },
);
function exitAndroidFullscreen() {}
document.addEventListener(
  "pointerup",
  async () => {
    if (await enterAndroidFullscreen(fullscreenAfterPicker))
      fullscreenAfterPicker = false;
  },
  { passive: true },
);
window.addEventListener("focus", restoreFullscreenAfterPicker, {
  passive: true,
});
document.addEventListener(
  "visibilitychange",
  () => {
    if (!document.hidden) restoreFullscreenAfterPicker();
  },
  { passive: true },
);
document.addEventListener("fullscreenchange", () => {
  if (!document.fullscreenElement) androidFullscreenActive = false;
  scheduleMapResize();
  setTimeout(scheduleMapResize, 250);
});
async function requestScreenWakeLock() {
  if (document.visibilityState !== "visible") return;
  if (!("wakeLock" in navigator)) {
    showWakeStatus(
      false,
      "Screen may sleep · browser does not support keep-awake",
    );
    return;
  }
  if ((wakeLockSentinel && !wakeLockSentinel.released) || wakeLockPending)
    return;
  wakeLockPending = true;
  try {
    const sentinel = await navigator.wakeLock.request("screen");
    if (document.visibilityState !== "visible") {
      await sentinel.release();
      return;
    }
    wakeLockSentinel = sentinel;
    showWakeStatus(true, "Screen stays on while RIDEFLOW is open");
    sentinel.addEventListener(
      "release",
      () => {
        if (wakeLockSentinel === sentinel) wakeLockSentinel = null;
        if (document.visibilityState === "visible") requestScreenWakeLock();
      },
      { once: true },
    );
  } catch (e) {
    wakeLockSentinel = null;
    showWakeStatus(false, "Screen may sleep · keep-awake request was blocked");
  } finally {
    wakeLockPending = false;
  }
}
function showWakeStatus(active, title) {
  const badge = $("#wakeBadge");
  badge.hidden = active; // only warn when the screen may go to sleep
  badge.classList.toggle("failed", !active);
  badge.textContent = active ? "SCREEN AWAKE" : "SCREEN MAY SLEEP";
  badge.title = title;
}
// The screen is kept on the whole time the app is open, not only while
// navigating. Browsers drop the lock when the page is hidden, so ask again
// when it comes back, and once more on the first touch in case the request at
// start-up was refused.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "visible") return;
  requestScreenWakeLock();
  if (liveThrottled) {
    gpsTier.reset(); // the phone was picked up: look with GNSS again
    syncLiveTier(false);
  }
});
document.addEventListener(
  "pointerdown",
  () => {
    if (!wakeLockSentinel || wakeLockSentinel.released) requestScreenWakeLock();
  },
  { passive: true },
);
requestScreenWakeLock();
// ---- Speed limit sign -------------------------------------------------------
// Limits come from OpenStreetMap through the Worker (/maxspeed) and are
// matched to the route once; during navigation the sign just looks up the
// rider's distance along the route, so it needs no network and is saved with
// the offline route.
function showSpeedLimit(limit, finland = false) {
  const sign = $("#limitSign"),
    label = $("#speedLimit");
  if (!sign || !label) return;
  label.textContent = limit ? String(limit) : "–";
  sign.classList.toggle("unknown", !limit);
  sign.classList.toggle("fi", finland); // yellow (RAL 1023) in Finland
  sign.classList.toggle("long", String(limit).length > 2);
  // The Finnish C32 sign as a picture where there is one for this limit.
  const src = limit ? limitSignSrc(limit) : null,
    img = $("#limitImg");
  if (img && src) {
    img.src = src;
    img.alt = `Speed limit ${limit}`;
  }
  sign.classList.toggle("svg", !!src);
}
// ---- Speed cameras ----------------------------------------------------------
// The Finnish speed camera road sign (assets/speed-camera.png).
const CAMERA_IMG = "./assets/speed-camera.png";
const CAMERA_SVG = `<img src="${CAMERA_IMG}" width="30" height="30" alt="" draggable="false">`; // the speed box and the 3D view
function setCameras(list) {
  cameras = list;
  cameraLoad++;
  hideCameraBox();
  renderCameraIcons();
}
// Camera icons on the map: the ones along the route plus the ones found around
// the rider while idling (every camera, whichever way it faces).
function renderCameraIcons() {
  if (cameraLayer) {
    map.removeLayer(cameraLayer);
    cameraLayer = null;
  }
  const byId = new Map();
  for (const c of [...idleCameras, ...(cameras || [])]) byId.set(c.id, c);
  const list = [...byId.values()];
  view3d.setCameras(
    list.map((c) => ({
      lat: c.lat,
      lon: c.lon,
      title: c.limit ? `Speed camera · limit ${c.limit}` : "Speed camera",
    })),
  );
  if (!list.length) return;
  cameraLayer = L.layerGroup(
    list.map((c) =>
      iconMarker([c.lat, c.lon], {
        look: "picture",
        size: 30,
        src: CAMERA_IMG,
      }).bindTooltip(
        c.limit ? `Speed camera · limit ${c.limit}` : "Speed camera",
      ),
    ),
  ).addTo(map);
}
// Tapping a fuel station drops any ride and routes there from the rider.
const fuel = createFuelStations({
  map,
  view3d,
  isNavigating: () => navActive || navStarting,
  iconMarker,
  navigateTo(f) {
    speech.intercom.unlock(); // a tap is needed before the browser plays any sound
    endRide(false);
    stops.push({ name: fuelTitle(f), lat: f.lat, lon: f.lon, type: "end" });
    draw(false);
    $("#navigateBtn").onclick();
  },
});

// Lane guidance: the lane layout before the next turn (OpenStreetMap
// turn:lanes through the Worker), shown in the turn banner as the turn nears.
let laneCache = new Map(), // turn step index -> parsed lanes | null (asked)
  laneShown = "";
function resetLanes() {
  laneCache = new Map();
  hideLanes();
}
function hideLanes() {
  const row = $("#laneRow");
  if (row && !row.hidden) row.hidden = true;
  laneShown = "";
  document.body.classList.remove("lanes-on");
}
async function fetchLanes(turnIndex, turnStep) {
  laneCache.set(turnIndex, null);
  const coords = routeData?.features?.[0]?.geometry?.coordinates,
    from =
      coords && approachOnRoute(coords, routeCumulative, turnStep._startMeters);
  if (!from) return;
  try {
    const res = await fetch(`${ORS_PROXY}/lanes`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ points: [from.at], bearing: from.bearing }),
    });
    if (!res.ok) return;
    const { lanes } = await res.json();
    if (lanes) laneCache.set(turnIndex, parseTurnLanes(lanes));
  } catch {
    // Offline or an older Worker: no lane guidance for this turn.
  }
}
function updateLanes(turnIndex, turnStep, remaining) {
  if (!turnStep || remaining > LANE_FETCH_M) return hideLanes();
  if (!laneCache.has(turnIndex)) fetchLanes(turnIndex, turnStep);
  const lanes = laneCache.get(turnIndex),
    use = lanes && recommendedLanes(lanes, turnStep.type);
  if (!use || remaining > LANE_SHOW_M) return hideLanes();
  const row = $("#laneRow"),
    html = laneRowHtml(lanes, use);
  if (laneShown !== html) {
    row.innerHTML = html;
    row.setAttribute("aria-label", laneLabel(lanes, use, speech.lang));
    laneShown = html;
  }
  row.hidden = false;
  document.body.classList.add("lanes-on");
}
// Rally roadbook: the route as tulips, a trip meter in the bottom bar, and the
// first line following the next turn. Off the route (a missed turn) neither the
// list nor the trip meter moves. Junction shapes come from the Worker.
let roadbookEntries = [],
  roadbookTracker = null,
  roadbookShown = "";
const junctionCache = new Map(); // "lat,lon" -> compass bearings | null
try {
  roadbookOn = localStorage.getItem(ROADBOOK_KEY) === "on";
} catch {}
const junctionKey = (e) => e.at?.map((x) => x.toFixed(5)).join(",");
function rebuildRoadbook() {
  const coords = routeData?.features?.[0]?.geometry?.coordinates;
  if (!coords || coords.length < 2 || !navSteps.length) {
    roadbookEntries = [];
    roadbookTracker = null;
  } else {
    const cumulative = buildCumulative(coords);
    annotateStepEnds(navSteps, cumulative);
    roadbookEntries = buildRoadbook(navSteps, coords, cumulative);
    roadbookEntries.forEach((e) => {
      if (junctionCache.has(junctionKey(e)))
        e.branches = junctionCache.get(junctionKey(e));
    });
    roadbookTracker = createRoadbookTracker(roadbookEntries);
    if (roadbookOn) fetchJunctions();
  }
  roadbookShown = "";
  renderRoadbook();
}
async function fetchJunctions() {
  const wanted = roadbookEntries.filter(
    (e) =>
      e.kind === "turn" &&
      !e.roundabout &&
      e.at &&
      !junctionCache.has(junctionKey(e)),
  );
  for (let i = 0; i < wanted.length; i += 25) {
    const chunk = wanted.slice(i, i + 25);
    chunk.forEach((e) => junctionCache.set(junctionKey(e), null));
    try {
      const res = await fetch(`${ORS_PROXY}/junctions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ points: chunk.map((e) => e.at) }),
      });
      if (!res.ok) continue;
      const { junctions } = await res.json();
      chunk.forEach((e, k) => {
        e.branches = junctions?.[k] || null;
        junctionCache.set(junctionKey(e), e.branches);
      });
      roadbookShown = "";
      renderRoadbook();
    } catch {
      // Offline or an older Worker: tulips without the side roads.
    }
  }
}
function renderRoadbook() {
  const panel = $("#roadbook");
  document.body.classList.toggle("roadbook-on", roadbookOn);
  if (!panel) return;
  panel.hidden = !roadbookOn;
  const trip = $("#tripMeter");
  if (trip) trip.hidden = !roadbookOn;
  if (!roadbookOn) return;
  $("#roadbookEmpty").hidden = roadbookEntries.length > 0;
  const key = `${speech.lang}|${roadbookEntries.length}|${roadbookEntries.filter((e) => e.branches).length}`;
  if (key !== roadbookShown) {
    roadbookShown = key;
    roadbookMarked = -2;
    $("#roadbookList").innerHTML = roadbookHtml(
      roadbookEntries,
      -1,
      speech.lang,
    );
  }
  markRoadbook();
}
// Marks the coming line, dims the ones behind it and scrolls the coming one to
// the top of the list. Before navigation starts the list is shown from the top.
let roadbookMarked = -2;
function markRoadbook() {
  const panel = $("#roadbook"),
    next = navActive && roadbookTracker ? roadbookTracker.next : -1;
  if (next === roadbookMarked) return;
  roadbookMarked = next;
  const rows = [...document.querySelectorAll("#roadbookList .rb-row")];
  rows.forEach((li, i) => {
    li.classList.toggle("rb-next", i === next);
    li.classList.toggle("rb-done", i < next);
  });
  const row = rows[next],
    pad = parseFloat(getComputedStyle(panel).paddingTop) || 0,
    top = row ? Math.max(0, row.offsetTop - pad) : 0;
  if (panel.scrollTo) panel.scrollTo({ top, behavior: "smooth" });
  else panel.scrollTop = top;
}
function updateRoadbook(fix) {
  if (!roadbookTracker) return;
  const state = roadbookTracker.update(fix);
  if (!roadbookOn) return;
  markRoadbook();
  const trip = $("#tripValue");
  if (trip) trip.textContent = kmText(state.tripM);
}
{
  const el = $("#roadbookView");
  const showBtn = () => {
    el?.classList.toggle("on", roadbookOn);
    el?.setAttribute("aria-pressed", String(roadbookOn));
  };
  if (el) {
    showBtn();
    el.addEventListener("click", () => {
      roadbookOn = !roadbookOn;
      showBtn();
      try {
        localStorage.setItem(ROADBOOK_KEY, roadbookOn ? "on" : "off");
      } catch {}
      roadbookShown = "";
      if (roadbookOn && "speechSynthesis" in window) speechSynthesis.cancel();
      if (roadbookOn && !roadbookEntries.length) rebuildRoadbook();
      else if (roadbookOn) fetchJunctions();
      renderRoadbook();
      scheduleMapResize({ force: true });
    });
  }
  const tv = $("#tripValue");
  if (tv) tv.textContent = kmText(0);
}

// Traffic messages (Digitraffic): markers, and warnings for the ones on the route.
let trafficPlaced = [],
  trafficFired = new Map();
const traffic = createTrafficMessages({
  map,
  iconMarker,
  view3d,
  getLang: () => speech.lang,
  notify: (m) => notify(m),
  onItems: () => placeTrafficOnRoute_(),
});
function placeTrafficOnRoute_() {
  const coords = routeData?.features?.[0]?.geometry?.coordinates;
  trafficPlaced =
    navActive && coords && traffic.items.length
      ? placeTrafficOnRoute(traffic.items, coords, routeCumulative)
      : [];
  if (!trafficPlaced.length) hideTrafficBox();
}
function hideTrafficBox() {
  const box = $("#trafficBox");
  if (box) box.hidden = true;
}
function updateTrafficWarnings(along) {
  if (!trafficPlaced.length || along == null) return hideTrafficBox();
  const { events, active } = trafficAlerts(
    trafficPlaced,
    along,
    trafficFired,
    speech.rally,
  );
  for (const e of events)
    speech.speak(trafficSpeech(e.item, speech.lang, e.remaining));
  const box = $("#trafficBox"),
    text = $("#trafficText");
  if (!box || !text) return;
  box.hidden = !active;
  if (active)
    text.textContent = trafficBoxText(
      active.item,
      speech.lang,
      active.remaining,
    );
}
traffic.setEnabled(true); // always on

// Group ride: riders of the same group see each other on the map.
let intercomNote = "",
  groupNote = "";
const showGroupStatus = () => {
  const el = $("#groupStatus");
  if (el)
    el.textContent = [groupNote, intercomNote].filter(Boolean).join(" · ");
};
// Intercom: voice frames travel over the group's WebSocket.
const voice = createVoiceChat({
  send: (bytes) => group.sendBinary(bytes),
  onSpeaking: (tag, on) => group.setTalking(tag, on),
  onTransmit: (on) => {
    intercomNote = on ? "Intercom: talking" : "Intercom on";
    showGroupStatus();
  },
});
const group = createGroupRide({
  map,
  view3d,
  workerUrl: ORS_PROXY,
  onStatus: (text) => {
    groupNote = text;
    showGroupStatus();
  },
  onAudio: (frame) => voice.play(frame),
});
{
  const idInput = $("#groupId"),
    nickInput = $("#groupNick"),
    btn = $("#groupBtn");
  const intercomBox = $("#intercomOpt");
  // The microphone runs only while the rider is in a group with the intercom on.
  const syncIntercom = async () => {
    const want = Boolean(intercomBox?.checked && group.joined);
    if (want && !voice.active) {
      try {
        await voice.enable();
        intercomNote = "Intercom on";
      } catch (err) {
        intercomBox.checked = false;
        intercomNote =
          err?.name === "NotAllowedError"
            ? "Microphone blocked: allow it in the browser/site settings"
            : err?.name === "NotFoundError"
              ? "No microphone found"
              : `Microphone not available (${err?.name || "error"})`;
        try {
          localStorage.setItem(INTERCOM_KEY, "0");
        } catch {}
      }
    } else if (!want && voice.active) {
      voice.disable();
      intercomNote = "";
    } else if (!want) intercomNote = "";
    group.setVoice(want && voice.active);
    showGroupStatus();
  };
  const sync = () => {
    voice.setGroup(group.joined ? group.name : null);
    btn.textContent = group.joined ? "Leave" : "Join";
    idInput.disabled = nickInput.disabled = group.joined;
    syncIntercom();
  };
  try {
    if (intercomBox && localStorage.getItem(INTERCOM_KEY) === "1")
      intercomBox.checked = true;
  } catch {}
  intercomBox?.addEventListener("change", () => {
    try {
      localStorage.setItem(INTERCOM_KEY, intercomBox.checked ? "1" : "0");
    } catch {}
    syncIntercom();
  });
  // Browsers keep audio paused until the screen is touched.
  document.addEventListener("pointerdown", () => voice.resume?.(), {
    passive: true,
  });
  const saved = group.saved();
  if (saved) {
    idInput.value = saved.group || "";
    nickInput.value = saved.nick || "";
    if (saved.joined) group.join(saved.group, saved.nick);
  }
  sync();
  // Remember what was typed, even before pressing Join.
  for (const input of [idInput, nickInput])
    input.addEventListener?.("input", () =>
      group.saveDraft(idInput.value, nickInput.value),
    );
  btn.onclick = () => {
    if (group.joined) group.leave();
    else {
      const err = group.join(idInput.value, nickInput.value);
      if (err) $("#groupStatus").textContent = err;
    }
    sync();
  };
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) group.wake();
  });
  // Closing the app leaves the group; opening it again rejoins the saved one.
  window.addEventListener("pagehide", () => group.bye());
}

// Distance to the finish in km, in the box next to the speed (navigation only).
// and the estimated time of arrival under it.
function showDistanceLeft(meters, totalMeters = 0) {
  const el = $("#distLeft"),
    eta = $("#distEta");
  if (!el) return;
  if (!Number.isFinite(meters)) {
    el.textContent = "—";
    if (eta) eta.textContent = "ETA —";
    return;
  }
  el.textContent = formatKmLeft(meters);
  const at = etaDate(new Date(), meters, totalMeters, routeDurationSec);
  if (eta) eta.textContent = at ? `ETA ${formatClock(at)}` : "ETA —";
}
function hideCameraBox() {
  const box = $("#cameraBox");
  if (box) box.hidden = true;
}
// Called with every navigation fix: speaks at 200, 100, 50 and 0 m before a
// camera and keeps the suggestion box up until the camera has been passed.
function updateCameraWarnings(along) {
  if (!cameras?.length || along == null) return hideCameraBox();
  // Only cameras the rider drives towards (right lane), not those facing the
  // other way or standing at the other carriageway.
  const { events, active } = cameraAlerts(
    cameras.filter((c) => c.warn !== false),
    along,
    cameraFired,
  );
  showCameraAlerts(events, active);
}
function showCameraAlerts(events, active) {
  for (const e of events)
    speech.speak(
      navPrompt("cameraSpeech", speech.lang, e.step, e.camera.limit),
    );
  const box = $("#cameraBox"),
    text = $("#cameraText");
  if (!box || !text) return;
  box.hidden = !active;
  if (active)
    text.textContent = navPrompt(
      "cameraBox",
      speech.lang,
      active.remaining,
      active.camera.limit,
    );
}
// Fixed speed cameras within 40 m of the route (OpenStreetMap), through the
// Worker first and the public Overpass servers when that fails.
async function fetchCameras(points, radius = 40) {
  try {
    const res = await timedFetch(`${ORS_PROXY}/cameras`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ points, radius }),
    });
    if (res.ok) {
      const data = await res.json();
      // An older Worker ignores "radius" (and does not echo it): then a wide
      // search must go to Overpass directly instead.
      if (radius === 40 || data.radius === radius)
        return (data.cameras || []).map((c) => ({
          id: c.id,
          lat: c.lat,
          lon: c.lon,
          limit: parseMaxspeed(c.maxspeed) || 0,
          direction: Number.isFinite(c.direction) ? c.direction : null,
        }));
    }
  } catch {}
  for (const endpoint of OVERPASS_DIRECT) {
    try {
      const res = await timedFetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: `data=${encodeURIComponent(overpassCameraQuery(points, radius))}`,
      });
      if (!res.ok) continue;
      const data = JSON.parse(await res.text());
      if (data.remark && !(data.elements || []).length) continue;
      return camerasFromOverpass(data);
    } catch {}
  }
  throw Error("Speed cameras unavailable");
}
let camerasJob = null,
  limitsJob = null; // the lookup in progress (the offline save waits for it)
function loadCameras() {
  return (camerasJob = runLoadCameras());
}
async function runLoadCameras() {
  // A track followed as recorded (no routing) is not on known roads: no cameras.
  if (!routeData || isTrackOnlyRoute()) return null;
  const serial = ++cameraLoad,
    coords = routeData.features[0].geometry.coordinates,
    cumulative = buildCumulative(coords),
    chunks = speedQueryChunks(coords, cumulative),
    found = new Map(),
    place = () => placeCamerasOnRoute(coords, cumulative, [...found.values()]);
  const monthly = await staticRoadData(coords);
  if (serial !== cameraLoad) return null; // route changed meanwhile
  if (monthly) {
    for (const c of monthly.cameras) found.set(c.id, c);
    const placed = place();
    setCameras(placed);
    console.info("[rideflow] speed cameras (monthly data)", {
      found: found.size,
      onRoute: placed.length,
    });
    return placed;
  }
  const failed = await loadRouteParts({
    count: chunks.length,
    isCurrent: () => serial === cameraLoad,
    along: () => lastRouteAlongMeters,
    work: async (i) => {
      for (const c of await fetchCameras(chunks[i])) found.set(c.id, c);
    },
    progress: () => {
      // what has arrived so far already warns (setCameras would restart this)
      if (!found.size) return;
      cameras = place();
      renderCameraIcons();
    },
  });
  if (failed === null) return null;
  if (failed === chunks.length && chunks.length) return null; // try again later
  const placed = place();
  setCameras(placed);
  console.info("[rideflow] speed cameras", {
    found: found.size,
    onRoute: placed.length,
    failedParts: failed,
  });
  return placed;
}

// Roads with speed limits near a polyline. First through the Worker; when that
// fails (Overpass often refuses requests from shared cloud addresses) the
// phone asks the public Overpass servers itself.
async function fetchSpeedWays(points, radius = 25) {
  let viaWorker = "";
  try {
    const res = await timedFetch(`${ORS_PROXY}/maxspeed`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ points, radius }),
    });
    if (res.ok) {
      const data = await res.json();
      // An older Worker ignores "radius" (and does not echo it): a wide search
      // then goes to Overpass directly instead.
      if (radius === 25 || data.radius === radius) return data.ways || [];
      viaWorker = "Worker too old for wide search";
    } else {
      const body = await res.json().catch(() => null);
      viaWorker = body?.error?.message || `HTTP ${res.status}`;
    }
  } catch (err) {
    viaWorker = err instanceof TypeError ? "no connection" : err.message;
  }
  let direct = "";
  for (const endpoint of OVERPASS_DIRECT) {
    try {
      const res = await timedFetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: `data=${encodeURIComponent(overpassSpeedQuery(points, 3000, radius))}`,
      });
      const text = await res.text();
      if (!res.ok) {
        direct = `${new URL(endpoint).host} answered ${res.status}`;
        continue;
      }
      let data;
      try {
        data = JSON.parse(text);
      } catch {
        direct = `${new URL(endpoint).host} sent invalid data: ${text
          .replace(/<[^>]*>/g, " ")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 60)}`;
        continue;
      }
      if (data.remark && !(data.elements || []).length) {
        direct = `${new URL(endpoint).host}: ${String(data.remark).slice(0, 60)}`;
        continue;
      }
      return waysFromOverpass(data);
    } catch (err) {
      direct = `${new URL(endpoint).host}: ${err instanceof TypeError ? "blocked or no connection" : err.message}`;
    }
  }
  throw Error(`Worker: ${viaWorker.slice(0, 90)} · Direct: ${direct}`);
}
let speedLimitNote = "Speed limit unknown"; // shown as the sign's tooltip
function loadSpeedLimits() {
  return (limitsJob = runLoadSpeedLimits());
}
async function runLoadSpeedLimits() {
  if (!routeData || isTrackOnlyRoute()) return null; // see loadCameras
  const serial = ++speedLimitLoad,
    coords = routeData.features[0].geometry.coordinates,
    cumulative = buildCumulative(coords),
    chunks = speedQueryChunks(coords, cumulative),
    ways = [];
  let failed = 0,
    lastError = "";
  const compute = () => matchSpeedLimits(coords, cumulative, ways);
  const setNote = (text) => {
    speedLimitNote = text;
    const sign = $("#limitSign");
    if (sign) sign.title = text;
  };
  setNote("Looking up speed limits…");
  const monthly = await staticRoadData(coords);
  if (serial !== speedLimitLoad) return null; // route changed meanwhile
  if (monthly) {
    ways.push(...monthly.ways);
    speedLimits = compute();
    const covered = speedLimits.some(([, kmh]) => kmh > 0);
    setNote(
      covered
        ? "Speed limit from OpenStreetMap (monthly data)"
        : "No speed limit data (OpenStreetMap) along this route",
    );
    console.info("[rideflow] speed limits (monthly data)", {
      ways: ways.length,
      covered,
    });
    return speedLimits;
  }
  failed = await loadRouteParts({
    count: chunks.length,
    isCurrent: () => serial === speedLimitLoad,
    along: () => lastRouteAlongMeters,
    work: async (i) => {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          ways.push(...(await fetchSpeedWays(chunks[i])));
          return;
        } catch (err) {
          lastError = err instanceof TypeError ? "no connection" : err.message;
          if (attempt === 0) await new Promise((r) => setTimeout(r, 1000));
        }
      }
      throw Error(lastError);
    },
    progress: () => {
      if (ways.length) speedLimits = compute(); // usable while it is loading
    },
  });
  if (failed === null) return null;
  speedLimits = compute();
  const covered = speedLimits.some(([, kmh]) => kmh > 0);
  if (failed === chunks.length && chunks.length) {
    setNote(`Speed limits unavailable: ${lastError}`);
    notify(`Speed limits unavailable: ${lastError}`);
  } else if (!ways.length) {
    setNote("No speed limit data (OpenStreetMap) along this route");
    notify("No speed limit data along this route");
  } else if (!covered) {
    setNote("Speed limit data found, but none matched the route");
    notify("Speed limits found but none match the route");
  } else {
    setNote(
      failed
        ? `Speed limits partly loaded (${failed} of ${chunks.length} parts failed)`
        : "Speed limit from OpenStreetMap",
    );
  }
  console.info("[rideflow] speed limits", {
    parts: chunks.length,
    failed,
    ways: ways.length,
    covered,
    lastError,
  });
  return speedLimits;
}
// Smooth map rotation. The target heading (route bearing or GPS heading) is
// followed by an eased animation, so a corner turns the map over ~1 s instead
// of snapping it. Every animation frame the camera centre is recomputed from
// the current heading, which keeps the rider arrow fixed on the screen while
// the map turns under it.
const HEADING_DEADBAND_DEG = 3; // ignore GPS heading jitter smaller than this
const HEADING_TAU_S = 0.3; // easing time constant
const HEADING_MAX_DEG_PER_S = 110;
const HEADING_FRAME_MS = 33; // ~30 fps is plenty and kinder to phones
let headingFrame = 0,
  headingLastTick = 0,
  headingLastApply = 0;
// How many screen pixels the camera has to move to reach `target`, i.e. how
// far the rider arrow has drifted from its resting place.
function screenDriftPx(target, zoom) {
  if (map.latLngToContainerPoint) {
    const size = map.getSize(),
      p = map.latLngToContainerPoint(target);
    return Math.hypot(p.x - size.x / 2, p.y - size.y / 2);
  }
  const c = map.getCenter();
  return (
    map.distance(c, target) /
    ((156543.03392 * Math.cos((c.lat * Math.PI) / 180)) / Math.pow(2, zoom))
  );
}
function navCameraTarget(lat, lon, heading, zoom) {
  const size = visibleMapSize(),
    targetY = Math.min(size.y * RIDER_SCREEN_Y, size.y - 18),
    metersPerPixel =
      (156543.03392 * Math.cos((lat * Math.PI) / 180)) / Math.pow(2, zoom);
  return offsetCoordinate(
    lat,
    lon,
    heading ?? 0,
    (targetY - size.y / 2) * metersPerPixel,
  );
}
// Centre the map on the rider so the arrow sits at the same place on the
// screen as while navigating (RIDER_SCREEN_Y from the top), at the idle zoom.
function centreOnRider(lat, lon, zoom = idleZoom()) {
  const up = -(map.getBearing?.() ?? 0); // world direction of "up" on screen
  map.setView(navCameraTarget(lat, lon, up, zoom), zoom, { animate: false });
}
function applyHeading(heading) {
  const marker = window.riderMarker;
  if (!marker) return;
  window.lastMapHeading = heading;
  if (map._panAnim?._inProgress || map._animatingZoom || map._flyToFrame)
    map.stop?.();
  const at = marker.getLatLng(),
    zoom = map.getZoom();
  navCameraUpdating = true;
  try {
    map.setView(navCameraTarget(at.lat, at.lng, heading, zoom), zoom, {
      animate: false,
    });
    if (typeof map.setBearing === "function") map.setBearing(-heading);
    else if (typeof map.setHeading === "function") map.setHeading(heading);
    map._commitRotatePan?.();
  } finally {
    navCameraUpdating = false;
  }
  const arrowEl = marker.getElement?.()?.querySelector(".location-arrow");
  if (arrowEl && window.lastFix) {
    const mapBearing = map.getBearing?.() ?? 0;
    const dir = window.navArrowDirection ?? heading;
    arrowEl.style.transform = `rotate(${(dir + mapBearing + 360) % 360}deg)`;
  }
}
function easeHeading() {
  if (headingFrame) return;
  headingLastTick = performance.now();
  headingFrame = requestAnimationFrame(stepHeading);
}
function stepHeading(now) {
  headingFrame = 0;
  const target = window.navTargetHeading,
    current = window.lastMapHeading;
  if (!navActive || target == null || current == null) return;
  const delta = ((target - current + 540) % 360) - 180;
  if (Math.abs(delta) < 0.2) return;
  headingFrame = requestAnimationFrame(stepHeading);
  if (now - headingLastApply < HEADING_FRAME_MS) return;
  const dt = Math.min(0.1, (now - headingLastTick) / 1000);
  headingLastTick = now;
  headingLastApply = now;
  const eased = delta * (1 - Math.exp(-dt / HEADING_TAU_S)),
    limit = HEADING_MAX_DEG_PER_S * dt,
    step = Math.max(-limit, Math.min(limit, eased));
  applyHeading((current + step + 360) % 360);
}
function stopHeadingEase() {
  if (headingFrame) cancelAnimationFrame(headingFrame);
  headingFrame = 0;
  window.navTargetHeading = null;
}
function updatePositionMarker(
  lat,
  lon,
  heading,
  speed,
  { rotateMap = true } = {},
) {
  const speedKmh = Number(speed);
  $("#currentSpeed").textContent =
    Number.isFinite(speedKmh) && speedKmh >= 0
      ? String(Math.round(speedKmh * 3.6))
      : "—";
  let previousFix = window.lastFix,
    direction = window.lastMapHeading ?? 0,
    moved = previousFix ? haversine(previousFix, [lon, lat]) : 0;
  if (
    heading != null &&
    Number.isFinite(Number(heading)) &&
    Number(speed) >= 1.5
  )
    direction = Number(heading);
  else if (previousFix && moved >= 8)
    direction = bearingDegrees(previousFix, [lon, lat]);
  const santa = christmasCursor();
  let icon =
    window.riderIcon ||
    (window.riderIcon = L.divIcon({
      className: "location-icon-wrap",
      html: cursorHtml(santa),
      iconSize: santa ? [44, 88] : [44, 44],
      iconAnchor: santa ? [22, 44] : [22, 22],
    }));
  if (!window.riderMarker) {
    window.riderMarker = L.marker([lat, lon], {
      icon: icon,
      keyboard: false,
      zIndexOffset: 1000,
    }).addTo(map);
    window.riderMarker.bindTooltip("Your current location", {
      direction: "top",
      offset: [0, -18],
    });
  } else {
    const marker = window.riderMarker,
      from = marker.getLatLng(),
      started = performance.now(),
      duration = 900;
    if (window.riderAnimationFrame)
      cancelAnimationFrame(window.riderAnimationFrame);
    const animate = (now) => {
      const t = Math.min(1, (now - started) / duration),
        eased = t * t * (3 - 2 * t);
      marker.setLatLng([
        from.lat + (lat - from.lat) * eased,
        from.lng + (lon - from.lng) * eased,
      ]);
      if (t < 1) window.riderAnimationFrame = requestAnimationFrame(animate);
      else window.riderAnimationFrame = null;
    };
    window.riderAnimationFrame = requestAnimationFrame(animate);
  }
  window.lastFix = [lon, lat];
  window.navArrowDirection = direction;
  let bearingChanged = false,
    nextHeading = null;
  if (navActive) {
    let prior = window.lastMapHeading;
    if (prior == null) {
      nextHeading = direction;
      window.navTargetHeading = direction;
    } else {
      // The map is turned smoothly towards this target by easeHeading().
      const target = window.navTargetHeading ?? prior;
      const delta = ((direction - target + 540) % 360) - 180;
      if (Math.abs(delta) >= HEADING_DEADBAND_DEG)
        window.navTargetHeading = direction;
    }
    if (nextHeading !== null) {
      window.lastMapHeading = nextHeading;
      bearingChanged = true;
      if (rotateMap) {
        if (
          map._panAnim?._inProgress ||
          map._animatingZoom ||
          map._flyToFrame
        ) {
          if (typeof map.stop === "function") map.stop();
        }
        if (typeof map.setBearing === "function") map.setBearing(-nextHeading);
        else if (typeof map.setHeading === "function")
          map.setHeading(nextHeading);
      }
    }
  }
  if (rotateMap || !navActive) {
    const arrowEl = window.riderMarker
      ?.getElement?.()
      ?.querySelector(".location-arrow");
    if (arrowEl) {
      const mapBearing =
        typeof map.getBearing === "function" ? map.getBearing() : 0;
      const arrowRotation =
        (direction + (Number.isFinite(mapBearing) ? mapBearing : 0) + 360) %
        360;
      arrowEl.style.transform = `rotate(${arrowRotation}deg)`;
    }
  }
  if (navActive && !rotateMap) easeHeading();
  return { bearingChanged, direction, nextHeading };
}
function onNavPosition(pos) {
  if (!navActive) return;
  group.share(pos.coords.latitude, pos.coords.longitude);
  const lat = pos.coords.latitude,
    lon = pos.coords.longitude,
    here = [lon, lat],
    coords = routeData.features[0].geometry.coordinates,
    accuracy = Number(pos.coords.accuracy) || 20,
    speed = Math.max(0, Number(pos.coords.speed) || 0),
    timestamp = Number(pos.timestamp) || Date.now(),
    elapsed = lastGpsTimestamp
      ? Math.max(0.25, Math.min(5, (timestamp - lastGpsTimestamp) / 1000))
      : 1,
    expectedAlong = lastRouteAlongMeters + speed * elapsed;
  const best = snapToRoute(
    coords,
    routeCumulative,
    lat,
    lon,
    expectedAlong,
    lastRouteIndex,
    lastRouteAlongMeters,
  );
  const threshold = Math.max(120, accuracy * 2.5);
  if (best.along >= lastRouteAlongMeters - 20) {
    lastRouteAlongMeters = Math.max(lastRouteAlongMeters, best.along);
    lastRouteIndex = best.index;
  }
  lastGpsTimestamp = timestamp;
  if (Date.now() - fuelAheadAt >= 5000)
    prefetchFuelAhead(
      offRouteActive
        ? positionAhead(lat, lon, pos.coords.heading, speed)
        : routePointsAhead(
            coords,
            routeCumulative,
            lastRouteIndex,
            lastRouteAlongMeters,
          ),
    );
  if (best.distance > threshold) {
    offRouteFixes++;
    onRouteFixes = 0;
  } else if (best.distance < threshold * 0.7) {
    onRouteFixes++;
    offRouteFixes = 0;
  } else {
    offRouteFixes = 0;
    onRouteFixes = 0;
  }
  if (!offRouteActive && offRouteFixes >= 3) {
    offRouteActive = true;
    speech.speak(navPrompt("offRouteSpeech", speech.lang));
    notify(navPrompt("offRouteToast", speech.lang));
  } else if (offRouteActive && onRouteFixes >= 2) {
    offRouteActive = false;
    offRouteFixes = 0;
    speech.speakInfo(navPrompt("backOnRouteSpeech", speech.lang));
  }
  if (
    offRouteActive &&
    !rerouting &&
    !isTrackOnlyRoute() &&
    offRouteFixes >= REROUTE_AFTER_FIXES &&
    Date.now() - lastRerouteAt > REROUTE_COOLDOWN_MS
  )
    rerouteFrom(lat, lon);
  const markerCoordinate = best.distance <= threshold ? best.coordinate : here,
    routeBearing =
      best.index < coords.length - 1
        ? bearingDegrees(coords[best.index], coords[best.index + 1])
        : pos.coords.heading,
    displayHeading =
      best.distance <= threshold ? routeBearing : pos.coords.heading;
  const { bearingChanged, direction, nextHeading } = updatePositionMarker(
    markerCoordinate[1],
    markerCoordinate[0],
    displayHeading,
    pos.coords.speed,
    { rotateMap: false },
  );
  const along = lastRouteAlongMeters;
  updateRoadbook({
    along,
    distance: best.distance,
    accuracy,
    offRoute: offRouteActive,
    lat,
    lon,
  });
  if (offRouteActive) {
    // Off the route the route data says nothing: look the roads and cameras
    // up around the rider, as when riding without navigation.
    updateIdleSpeedLimit(lat, lon, pos.coords.heading, pos.coords.speed);
    updateIdleCameras(lat, lon, pos.coords.heading, pos.coords.speed);
  } else {
    showSpeedLimit(
      speedLimitAt(speedLimits, along),
      inFinland(markerCoordinate[1], markerCoordinate[0]),
    );
    updateCameraWarnings(along);
  }
  updateTrafficWarnings(offRouteActive ? null : along);
  updatePaceNotes(offRouteActive ? null : along, pos.coords.speed);
  const routeLength = routeCumulative[routeCumulative.length - 1] || 0;
  showDistanceLeft(arrived ? 0 : routeLength - along, routeLength);
  if (arrived || (!offRouteActive && routeLength - along <= ARRIVAL_M)) {
    if (!arrived) {
      arrived = true;
      $("#navBanner").hidden = false;
      $("#navArrow").textContent = "🏁";
      $("#navInstruction").textContent = navPrompt(
        "arrivedBanner",
        speech.lang,
      );
      $("#navDistance").textContent = navPrompt("arrivedSub", speech.lang);
      speech.speakInfo(navPrompt("arrivedSpeech", speech.lang));
      arrivalTimer = setTimeout(() => {
        arrivalTimer = null;
        if (navActive && arrived) endRide();
      }, 6000);
    }
    return;
  }
  while (
    navIndex < navSteps.length - 1 &&
    (navSteps[navIndex]._endMeters || 0) - along < 15
  )
    navIndex++;
  const step = navSteps[navIndex];
  if (!step) return;
  // An ORS step's instruction applies where the step STARTS, so the distance
  // to a turn is measured to its start (not to the end of the road after it).
  const turnIndex = navSteps.findIndex(
      (s, i) =>
        i >= navIndex &&
        TURN_TYPES.includes(Number(s.type)) &&
        (s._startMeters || 0) >= along - 15,
    ),
    turnStep = turnIndex >= 0 ? navSteps[turnIndex] : null,
    remaining = turnStep
      ? Math.max(0, (turnStep._startMeters ?? along) - along)
      : 0,
    turnIsClose =
      Boolean(turnStep) &&
      (remaining <= 150 || (navZoomedStep >= 0 && remaining <= 400));
  if (turnIsClose) navZoomedStep = turnIndex;
  else navZoomedStep = -1;
  const targetZoom =
      navZoomedStep === turnIndex && turnStep
        ? Math.min(Math.max(navBaseZoom + TURN_ZOOM_DELTA, 1), 19)
        : navBaseZoom,
    mapSize = visibleMapSize(),
    cameraTarget = navCameraTarget(
      markerCoordinate[1],
      markerCoordinate[0],
      window.lastMapHeading ?? 0,
      targetZoom,
    );
  const zoomChanged = Math.abs(map.getZoom() - targetZoom) > 0.01;
  if (bearingChanged || zoomChanged) {
    if (map._panAnim?._inProgress || map._animatingZoom || map._flyToFrame) {
      if (typeof map.stop === "function") map.stop();
    }
    if (zoomChanged) navProgrammaticZoom = targetZoom;
    navCameraUpdating = true;
    try {
      map.setView(cameraTarget, targetZoom, { animate: false });
      if (bearingChanged) {
        if (typeof map.setBearing === "function") map.setBearing(-nextHeading);
        else if (typeof map.setHeading === "function")
          map.setHeading(nextHeading);
      }
      if (typeof map._commitRotatePan === "function") {
        map._commitRotatePan();
      }
    } finally {
      navCameraUpdating = false;
    }
  } else if (
    // Not tied to the heading animation: that one is restarted by every fix, so
    // waiting for it to be idle meant the map hardly ever scrolled on a straight
    // road. If a turn is easing at the same time, its per-frame camera takes over.
    screenDriftPx(cameraTarget, targetZoom) >
    mapSize.y *
      (Number(pos.coords.speed) >= 1 ? NAV_FOLLOW_MOVING : NAV_FOLLOW_STILL)
  ) {
    const panePos =
      typeof map._getMapPanePos === "function" ? map._getMapPanePos() : null;
    const maxPaneDrift = Math.max(128, Math.min(mapSize.x, mapSize.y) * 0.45);
    if (
      panePos &&
      !map._panAnim?._inProgress &&
      !map._animatingZoom &&
      Math.max(Math.abs(panePos.x), Math.abs(panePos.y)) > maxPaneDrift &&
      typeof map._commitRotatePan === "function"
    ) {
      map._commitRotatePan();
    }
    // Linear over about one fix interval: the map scrolls steadily instead of
    // jumping every time the arrow has drifted.
    map.panTo(cameraTarget, {
      animate: true,
      duration: NAV_PAN_MS / 1000,
      easeLinearity: 1,
    });
  }
  const arrowEl = window.riderMarker
    ?.getElement?.()
    ?.querySelector(".location-arrow");
  if (arrowEl) {
    const mapBearing =
      typeof map.getBearing === "function" ? map.getBearing() : 0;
    const arrowRotation =
      (direction + (Number.isFinite(mapBearing) ? mapBearing : 0) + 360) % 360;
    arrowEl.style.transform = `rotate(${arrowRotation}deg)`;
  }
  const spokenTurnText = turnStep ? turnInstruction(turnStep, speech.lang) : "";
  $("#navArrow").textContent = turnStep ? getTurnArrow(turnStep.type) : "↑";
  $("#navInstruction").textContent = turnStep
    ? spokenTurnText
    : navPrompt("continueRoute", speech.lang);
  $("#navDistance").textContent = turnStep
    ? navPrompt("distanceToTurn", speech.lang, remaining)
    : navPrompt("noMoreTurns", speech.lang);
  // The box is only up within TURN_BANNER_M of a turn (or when off the route)
  // and goes away once the turn is behind.
  $("#navBanner").hidden = !(
    offRouteActive ||
    (turnStep && remaining <= TURN_BANNER_M)
  );
  updateLanes(turnIndex, offRouteActive ? null : turnStep, remaining);
  const band = turnStep ? distanceBand(remaining) : "none";
  if (lastSpokenStep !== turnIndex || lastSpokenBand !== band) {
    if (turnStep && band !== "far")
      speech.speakTurn(bandPhrase(band, speech.lang) + ", " + spokenTurnText);
    lastSpokenStep = turnIndex;
    lastSpokenBand = band;
  }
  if (offRouteActive)
    $("#navDistance").textContent = navPrompt(
      "offRouteBanner",
      speech.lang,
      best.distance,
      remaining,
      Boolean(turnStep),
    );
}
// Resets per-route navigation progress and derives the geometry helpers.
function prepareNavProgress() {
  navIndex = 0;
  navZoomedStep = -1;
  lastRouteIndex = 0;
  lastRouteAlongMeters = 0;
  lastGpsTimestamp = 0;
  offRouteFixes = 0;
  onRouteFixes = 0;
  offRouteActive = false;
  lastSpokenStep = -1;
  lastSpokenBand = "";
  arrived = false;
  const coords = routeData.features[0].geometry.coordinates;
  routeCumulative = buildCumulative(coords);
  trafficFired = new Map();
  resetLanes();
  placeTrafficOnRoute_();
  annotateStepEnds(navSteps, routeCumulative);
  rebuildRoadbook();
  paceList = mergeTurnPaceNotes(
    paceNotes(coords, routeCumulative, speech.lang),
    navSteps,
    coords,
    routeCumulative,
  );
  paceFired = new Set();
  pendingPaceNotes = [];
  return coords;
}
// Builds a new route from the rider's current position to the remaining
// stops. The old route stays active until the new one has arrived, so a
// failed request never leaves the rider without guidance.
async function rerouteFrom(lat, lon) {
  lastRerouteAt = Date.now();
  if (navigator.onLine === false) {
    // No signal: a new route is impossible, so say how to get back instead.
    notify(navPrompt("offlineNoReroute", speech.lang));
    speech.speak(navPrompt("offlineNoReroute", speech.lang));
    return;
  }
  rerouting = true;
  const previous = routeData;
  notify(navPrompt("rerouteToast", speech.lang));
  speech.speakInfo(navPrompt("rerouteSpeech", speech.lang));
  try {
    const here = {
      name: "My location",
      lat,
      lon,
      type: "start",
      pending: false,
    };
    const kept = routeStopsForReroute(
      stops,
      previous.features[0].geometry.coordinates,
      routeCumulative,
      lastRouteAlongMeters,
    );
    const newStops = [here, ...kept];
    const data = await requestRoute(newStops);
    if (!navActive || routeData !== previous) return;
    stops = newStops;
    startLocationLocked = true;
    applyRoute(data, { fit: false });
    speedLimits = null; // limits belong to the old route: look them up again
    loadSpeedLimits();
    cameraFired = new Map();
    loadCameras();
    draw(false);
    prepareNavProgress();
    speech.speakInfo(navPrompt("newRouteSpeech", speech.lang));
    notify(navPrompt("newRouteToast", speech.lang));
  } catch (e) {
    notify(
      e instanceof TypeError
        ? navPrompt("offlineNoReroute", speech.lang)
        : "Reroute failed · " + e.message,
    );
  } finally {
    rerouting = false;
  }
}
function stopNavigation(showToast = true, keepFullscreen = false) {
  const finishedRide = arrived;
  // Navigation over: the imported trace has done its job and leaves the map.
  if (navActive || navStarting) {
    gpxTraceHidden = true;
    syncGpxTrace();
  }
  navActive = false;
  rebuildRoadbook();
  lockRotation(false);
  hideCameraBox();
  trafficPlaced = [];
  hideTrafficBox();
  navStarting = false;
  arrived = false;
  rerouting = false;
  if (arrivalTimer !== null) {
    clearTimeout(arrivalTimer);
    arrivalTimer = null;
  }
  document.body.classList.remove("navigation-active", "heading-up");
  idlePausedUntil = 0;
  if (navZoomedStep >= 0 && map.getZoom() !== navBaseZoom)
    map.setZoom(navBaseZoom, { animate: false });
  navZoomedStep = -1;
  if (!keepFullscreen) exitAndroidFullscreen();
  // The oversized navigation map shrinks back and the browser bars return:
  // refit the map a few times as the screen settles.
  [0, 300, 900, 2000].forEach((ms) =>
    setTimeout(() => {
      syncAppHeight();
      scheduleMapResize({ force: true });
    }, ms),
  );
  if (map._panAnim?._inProgress || map._animatingZoom || map._flyToFrame) {
    if (typeof map.stop === "function") map.stop();
  }
  if (typeof map.stopHeadingUp === "function") map.stopHeadingUp();
  if (
    typeof map.setBearing === "function" &&
    (typeof map.getBearing !== "function" || map.getBearing() !== 0)
  ) {
    map.setBearing(0);
  }
  if (typeof map._commitRotatePan === "function") map._commitRotatePan();
  window.lastMapHeading = null;
  stopHeadingEase();
  showSpeedLimit(null);
  const arrowEl = window.riderMarker
    ?.getElement?.()
    ?.querySelector(".location-arrow");
  if (arrowEl) arrowEl.style.transform = "";
  if (navWatchId !== null) {
    navigator.geolocation.clearWatch(navWatchId);
    navWatchId = null;
  }
  if ("speechSynthesis" in window) speechSynthesis.cancel();
  $("#navBanner").hidden = true;
  showDistanceLeft(null);
  $("#mapstatus").textContent = routeData
    ? `· ${stops.length} STOPS · ${$("#distance").textContent}`
    : "· TAP MAP TO ADD A STOP";
  $("#navigateBtn").innerHTML = NAV_START_LABEL;
  // A finished ride leaves no track behind; the location keeps updating.
  if (finishedRide) clearRoute(true);
  startLiveLocation();
  if (showToast) notify(navPrompt("navEnded", speech.lang));
}
// A ride is over (finish reached or the rider stopped navigation):
// no track and no waypoints are left, and the map returns to the rider.
function endRide(showToast = true) {
  stopNavigation(showToast);
  clearRoute(true);
  startMode = "current";
  startLocationLocked = false;
  $("#startMode").value = "current";
  $("#startAddressRow").hidden = true;
  $("#startAddress").value = "";
  const here = liveLast;
  stops = [
    {
      name: "Current location",
      lat: here ? here[1] : NaN,
      lon: here ? here[0] : NaN,
      type: "start",
      pending: !here,
    },
  ];
  draw(false);
  $("#navigateBtn").disabled = !canNavigate();
  $("#mapstatus").textContent = "· TAP MAP TO ADD A STOP";
  recentreOnFix = true;
  if (here) {
    recentreOnFix = false;
    centreOnRider(here[1], here[0]);
  }
}
$("#voiceBtn").onclick = () => {
  navMuted = !navMuted;
  $("#voiceBtn").textContent = navMuted ? "🔇" : "🔊";
  $("#voiceBtn").title = navMuted
    ? "Enable voice prompts"
    : "Mute voice prompts";
  if (navMuted && "speechSynthesis" in window) speechSynthesis.cancel();
  else if (navActive)
    speech.speakTurn(
      navSteps[navIndex]
        ? turnInstruction(navSteps[navIndex], speech.lang)
        : navPrompt("voiceOn", speech.lang),
    );
};
// The app is always dark (the maps keep their own colours).
document.body.classList.add("dark");
view3d.setNight(false); // maps stay in daylight colours

// ---- Home: one saved address, one tap to navigate there ---------------------
const homeStore = {
  load() {
    try {
      const h = JSON.parse(localStorage.getItem(HOME_KEY) || "null");
      return h && Number.isFinite(h.lat) && Number.isFinite(h.lon) ? h : null;
    } catch {
      return null;
    }
  },
  save(h) {
    try {
      localStorage.setItem(HOME_KEY, JSON.stringify(h));
    } catch {}
  },
};
{
  const dialog = $("#homeDialog"),
    input = $("#homeAddress"),
    box = $("#homeSuggestions"),
    go = $("#homeGo");
  let home = homeStore.load(), // saved
    choice = null, // the address Navigate would go to
    found = [],
    timer = null,
    controller = null;
  const hide = () => {
    box.hidden = true;
    box.innerHTML = "";
    input.setAttribute("aria-expanded", "false");
  };
  const show = (items, note = "") => {
    box.innerHTML = note
      ? `<div class="suggestion-note">${esc(note)}</div>`
      : items
          .map(
            (p, i) =>
              `<button type="button" class="suggestion" role="option" data-home-index="${i}"><span class="suggestionname">${p === home ? "⌂ " : ""}${esc(p.name)}</span><span class="suggestiondetail">${esc(p.label)}</span></button>`,
          )
          .join("");
    box.hidden = false;
    input.setAttribute("aria-expanded", "true");
  };
  const pick = (p) => {
    if (!p) return;
    choice = home = {
      name: p.name,
      label: p.label || p.name,
      lat: p.lat,
      lon: p.lon,
    };
    homeStore.save(home); // remembered for next time
    input.value = home.label;
    go.disabled = false;
    hide();
  };
  const savedSuggestion = () => {
    found = home ? [home] : [];
    if (found.length) show(found);
    else hide();
  };
  $("#homeBtn").onclick = () => {
    home = homeStore.load();
    choice = home;
    input.value = home ? home.label : "";
    go.disabled = !choice;
    $("#homeHint").textContent = home
      ? "Navigate to your home address, or search another one to change it."
      : "Search your home address. It is saved on this device.";
    // With a saved address the focus goes to Navigate (no keyboard); the
    // keyboard comes up only when the rider taps the search box. With none,
    // the search box gets the focus to type in.
    go.toggleAttribute("autofocus", !!choice);
    input.toggleAttribute("autofocus", !choice);
    dialog.showModal?.();
    if (choice && document.activeElement === input) go.focus();
    // the saved address is always on offer
    savedSuggestion();
  };
  $("#homeCancel").onclick = () => {
    hide();
    dialog.close?.();
  };
  go.onclick = () => {
    if (!choice) return;
    hide();
    dialog.close?.();
    // from where the rider is now, straight to home
    endRide(false);
    stops.push({
      name: choice.name,
      lat: choice.lat,
      lon: choice.lon,
      type: "waypoint",
    });
    draw(false);
    $("#navigateBtn").onclick();
  };
  input.addEventListener("input", () => {
    const q = input.value.trim();
    choice = null;
    go.disabled = true;
    if (timer) clearTimeout(timer);
    controller?.abort();
    controller = null;
    if (q.length < 3) return savedSuggestion();
    show([], "Searching places…");
    timer = setTimeout(async () => {
      const c = (controller = new AbortController());
      try {
        const results = await searchPlaces(q, c.signal);
        if (input.value.trim() !== q) return;
        found = results;
        results.length
          ? show(results)
          : show([], "No matches yet. Try a place name or street address.");
      } catch (e) {
        if (e.name !== "AbortError" && input.value.trim() === q)
          show([], e.message);
      }
    }, 400);
  });
  input.addEventListener("focus", () => {
    if (!input.value.trim()) savedSuggestion();
    else if (found.length) show(found);
  });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      if (choice) go.onclick();
      else if (found.length) pick(found[0]);
    }
  });
  box.addEventListener("mousedown", (e) => e.preventDefault());
  box.addEventListener("click", (e) => {
    const b = e.target.closest("[data-home-index]");
    if (b) pick(found[Number(b.dataset.homeIndex)]);
  });
}
function closePlanner() {
  $("#sidebar").classList.add("menu-hidden");
  restoreFullscreenAfterPicker(); // back on the map: full screen
  $("#menuBtn").setAttribute("aria-expanded", "false");
  $("#menuBtn").setAttribute("aria-label", "Open route planner");
}
function togglePlanner() {
  let open = $("#sidebar").classList.toggle("menu-hidden") === false;
  if (open) markFullscreenPending();
  else restoreFullscreenAfterPicker(); // back on the map: full screen
  $("#menuBtn").setAttribute("aria-expanded", String(open));
  $("#menuBtn").setAttribute(
    "aria-label",
    open ? "Close route planner" : "Open route planner",
  );
}
$("#menuBtn").onclick = togglePlanner;
draw();
initInstallPrompt();
if ("serviceWorker" in navigator && location.protocol.startsWith("http"))
  navigator.serviceWorker
    .register("./sw.js", { updateViaCache: "none" })
    .catch(() => {});
