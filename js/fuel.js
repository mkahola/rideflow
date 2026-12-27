// Fuel stations on the map, drawn with the brand's logo; every other station
// gets the generic fuel station sign. Tapping one asks whether to navigate
// there. The stations are kept per map tile on the device (js/fuel-cache.js):
// what is on screen is shown from there at once, tiles never seen (or older
// than 30 days) are fetched from the Worker / OpenStreetMap as the map is
// scrolled, and the tiles ahead of the rider are fetched while driving, idle
// or navigating, so the next stretch is already in the phone.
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
import {
  createFuelTileStore,
  fuelBlockBox,
  fuelBlockOf,
  fuelBlockTiles,
  fuelTileId,
  fuelTilesAround,
  fuelTilesInBox,
} from "./fuel-cache.js";

export function fuelTitle(f) {
  const brand = FUEL_BRAND_NAMES[f.brand];
  return f.name || (brand ? `${brand} fuel station` : "Fuel station");
}
function fuelHtml(f) {
  return `<img src="${FUEL_LOGOS[f.brand] || FUEL_LOGOS.other}" width="34" height="34" alt="" draggable="false">`;
}
// box: { south, west, north, east }
async function fetchFuelStations(box) {
  // The Worker keeps the answer for a day; an older Worker (no /fuel) or a
  // failure falls back to asking Overpass directly.
  try {
    const res = await timedFetch(`${ORS_PROXY}/fuel`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(box),
    });
    if (res.ok) return fuelFromOverpass(await res.json());
  } catch {}
  const body = `data=${encodeURIComponent(overpassFuelQuery(box))}`;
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
export function createFuelStations({
  map,
  view3d,
  isNavigating,
  navigateTo,
  store = createFuelTileStore(),
  fetchBox = fetchFuelStations,
}) {
  const tiles = new Map(), // tile id -> stations, for every tile loaded so far
    stations = new Map(), // station id -> station
    pending = new Map(), // block -> the request in progress
    blockFailedAt = new Map();
  let layer = null,
    key = "",
    choice = null,
    lastAhead = { key: "", at: 0 };

  function setTile(id, list) {
    for (const f of tiles.get(id) ?? []) stations.delete(f.id);
    tiles.set(id, list);
    for (const f of list) stations.set(f.id, f);
  }

  function render() {
    const b = map.getBounds().pad(0.2),
      list = [];
    for (const id of fuelTilesInBox(
      b.getSouth(),
      b.getWest(),
      b.getNorth(),
      b.getEast(),
    ))
      for (const f of tiles.get(id) ?? [])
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

  // Tiles from the device first; the ones never fetched (or too old) are asked
  // for, a block of 16 tiles per request, two requests at a time.
  async function ensure(ids) {
    const have = await store.load(ids);
    for (const [id, tile] of have)
      if (tiles.get(id) !== tile.stations) setTile(id, tile.stations);
    const blocks = [
      ...new Set(
        ids.filter((id) => !store.isFresh(have.get(id))).map(fuelBlockOf),
      ),
    ]
      .filter(
        (b) =>
          !pending.has(b) &&
          Date.now() - (blockFailedAt.get(b) ?? 0) >= IDLE_LIMIT_RETRY_MS,
      )
      .slice(0, 12); // never a storm of requests, the rest follows on the next move
    for (let i = 0; i < blocks.length; i += 2)
      await Promise.all(blocks.slice(i, i + 2).map(fetchBlock));
  }
  function fetchBlock(block) {
    const job = (async () => {
      try {
        const list = await fetchBox(fuelBlockBox(block)),
          byTile = new Map(fuelBlockTiles(block).map((id) => [id, []]));
        for (const f of list) byTile.get(fuelTileId(f.lat, f.lon))?.push(f);
        for (const [id, stationsInTile] of byTile) {
          setTile(id, stationsInTile);
          await store.save(id, stationsInTile);
        }
        blockFailedAt.delete(block);
        render();
      } catch {
        blockFailedAt.set(block, Date.now());
      } finally {
        pending.delete(block);
      }
    })();
    pending.set(block, job);
    return job;
  }

  async function update() {
    if (map.getZoom() < FUEL_MIN_ZOOM) {
      key = "";
      if (layer) map.removeLayer(layer);
      layer = null;
      view3d.setStations([]);
      return;
    }
    const want = map.getBounds().pad(0.5),
      ids = fuelTilesInBox(
        want.getSouth(),
        want.getWest(),
        want.getNorth(),
        want.getEast(),
      );
    const have = await store.load(ids);
    for (const [id, tile] of have)
      if (tiles.get(id) !== tile.stations) setTile(id, tile.stations);
    render(); // what the device already knows shows at once
    await ensure(ids);
  }
  map.on("moveend zoomend", update);
  setTimeout(update, 800);

  // Driving: get the tiles of the stretch ahead ([[lat, lon], ...], the rider
  // first) into the device. Asked at most every 20 s for the same tiles.
  async function prefetch(points, ring = 1) {
    const ids = fuelTilesAround(points, ring),
      k = ids.slice(0, 6).join();
    if (
      !ids.length ||
      (k === lastAhead.key && Date.now() - lastAhead.at < 20000)
    )
      return;
    lastAhead = { key: k, at: Date.now() };
    await ensure(ids.slice(0, 120));
    render();
  }

  return { ask, get: (id) => stations.get(id), update, prefetch };
}
