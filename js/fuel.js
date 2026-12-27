// Fuel stations on the map. Fetched from Overpass for the area on screen (plus
// a margin) and drawn with the brand's logo; every other station gets the
// generic fuel station sign. Tapping one asks whether to navigate there.
import {
  FUEL_BRAND_NAMES,
  ORS_PROXY,
  FUEL_LOGOS,
  FUEL_MAX_SHOWN,
  FUEL_MIN_ZOOM,
  IDLE_LIMIT_RETRY_MS,
  OVERPASS_DIRECT,
} from "./config.js";
import { $ } from "./dom.js";
import { timedFetch } from "./net.js";
import { fuelFromOverpass, overpassFuelQuery } from "./nav-core.js";

export function fuelTitle(f) {
  const brand = FUEL_BRAND_NAMES[f.brand];
  return f.name || (brand ? `${brand} fuel station` : "Fuel station");
}
function fuelHtml(f) {
  return `<img src="${FUEL_LOGOS[f.brand] || FUEL_LOGOS.other}" width="34" height="34" alt="" draggable="false">`;
}
async function fetchFuelStations(bounds) {
  // The Worker keeps the answer for a day; an older Worker (no /fuel) or a
  // failure falls back to asking Overpass directly.
  try {
    const res = await timedFetch(`${ORS_PROXY}/fuel`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        south: bounds.getSouth(),
        west: bounds.getWest(),
        north: bounds.getNorth(),
        east: bounds.getEast(),
      }),
    });
    if (res.ok) return fuelFromOverpass(await res.json());
  } catch {}
  const body = `data=${encodeURIComponent(
    overpassFuelQuery({
      south: bounds.getSouth(),
      west: bounds.getWest(),
      north: bounds.getNorth(),
      east: bounds.getEast(),
    }),
  )}`;
  for (const endpoint of OVERPASS_DIRECT) {
    try {
      const res = await timedFetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body,
      });
      if (!res.ok) continue;
      const data = JSON.parse(await res.text());
      if (data.remark && !(data.elements || []).length) continue;
      return fuelFromOverpass(data);
    } catch {}
  }
  throw Error("Fuel stations unavailable");
}

// map: the Leaflet map, view3d: the 3D view (setStations),
// isNavigating(): a ride is on, navigateTo(station): drop any ride and route
// to the station from where the rider is.
export function createFuelStations({ map, view3d, isNavigating, navigateTo }) {
  const stations = new Map();
  let layer = null,
    key = "",
    fetched = null,
    busy = false,
    failedAt = 0,
    choice = null;

  function render() {
    const b = map.getBounds().pad(0.2),
      list = [];
    for (const f of stations.values())
      if (b.contains([f.lat, f.lon])) list.push(f);
    const shown = list.slice(0, FUEL_MAX_SHOWN),
      shownKey = shown.map((f) => f.id).join();
    if (shownKey === key) return;
    key = shownKey;
    if (layer) {
      map.removeLayer(layer);
      layer = null;
    }
    view3d.setStations(
      shown.map((f) => ({
        id: f.id,
        lat: f.lat,
        lon: f.lon,
        title: fuelTitle(f),
        html: fuelHtml(f),
      })),
    );
    if (!shown.length) return;
    layer = L.layerGroup(
      shown.map((f) =>
        L.marker([f.lat, f.lon], {
          icon: L.divIcon({
            className: "fuel-pin",
            html: fuelHtml(f),
            iconSize: [34, 34],
            iconAnchor: [17, 17],
          }),
          zIndexOffset: 200,
          keyboard: false,
        })
          .bindTooltip(fuelTitle(f))
          .on("click", () => ask(f)),
      ),
    ).addTo(map);
  }

  // Any ride or route in progress is dropped when the rider says yes.
  function ask(f) {
    const dialog = $("#fuelDialog");
    if (!f || !dialog?.showModal) return;
    choice = f;
    $("#fuelName").textContent = fuelTitle(f);
    const note = $("#fuelNote");
    note.hidden = !isNavigating();
    note.textContent =
      "The current navigation will be replaced by a route to this station.";
    dialog.showModal();
  }
  $("#fuelCancel").onclick = () => $("#fuelDialog").close?.();
  $("#fuelGo").onclick = () => {
    $("#fuelDialog").close?.();
    if (choice) navigateTo(choice);
  };

  async function update() {
    if (map.getZoom() < FUEL_MIN_ZOOM) {
      key = "";
      if (layer) map.removeLayer(layer);
      layer = null;
      view3d.setStations([]);
      return;
    }
    render();
    const view = map.getBounds();
    if (busy || Date.now() - failedAt < IDLE_LIMIT_RETRY_MS) return;
    if (fetched?.contains(view)) return;
    busy = true;
    const want = view.pad(0.5);
    try {
      for (const f of await fetchFuelStations(want)) stations.set(f.id, f);
      fetched = want;
      failedAt = 0;
      render();
    } catch {
      failedAt = Date.now();
    } finally {
      busy = false;
    }
  }
  map.on("moveend zoomend", update);
  setTimeout(update, 800);

  return { ask, get: (id) => stations.get(id), update };
}
