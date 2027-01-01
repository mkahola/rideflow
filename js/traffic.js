// Traffic messages (Digitraffic / Fintraffic, through the Worker's /traffic):
// accidents, closures, hazards and disruptions on Finnish roads. They are
// drawn on the map and, while navigating, announced like speed cameras when
// they lie on the route ahead. Everything here is plain logic except
// createTrafficMessages (the map layer and the refresh timer).
import { ORS_PROXY } from "./config.js";
import { timedFetch } from "./net.js";
import { cameraAlerts, formatKmLeft, placeCamerasOnRoute } from "./nav-core.js";

export const TRAFFIC_REFRESH_MS = 60_000;
export const TRAFFIC_MIN_ZOOM = 8;
export const TRAFFIC_MAX_SHOWN = 150;
export const TRAFFIC_ROUTE_M = 100; // a message this close to the route is on it
export const TRAFFIC_STEPS = [3000, 1000]; // metres before the message
export const TRAFFIC_KINDS = ["accident", "closure", "hazard", "disruption"];
// What is spoken: everything but plain disruptions (roadworks and the like are
// only shown in the box). Rally modes keep to the serious ones.
const SPOKEN = new Set(["accident", "closure", "hazard"]);
const SERIOUS = new Set(["accident", "closure"]);
const LABEL = {
  fi: {
    accident: "Onnettomuus",
    closure: "Tie suljettu",
    hazard: "Vaara",
    disruption: "Häiriö",
  },
  en: {
    accident: "Accident",
    closure: "Road closed",
    hazard: "Hazard",
    disruption: "Disruption",
  },
};
const SYMBOL = { accident: "!", closure: "✕", hazard: "▲", disruption: "◆" };

// The dot colours of the map pins (also in the stylesheet, for the 3D view).
const TRAFFIC_COLOR = {
  accident: "#d7263d",
  closure: "#7a1020",
  hazard: "#f08a00",
  disruption: "#6b7280",
};

const lang2 = (lang) => (String(lang).startsWith("fi") ? "fi" : "en");
export const trafficLabel = (kind, lang) =>
  LABEL[lang2(lang)][kind] || LABEL[lang2(lang)].disruption;
export const trafficSpoken = (kind, rally = false) =>
  (rally ? SERIOUS : SPOKEN).has(kind);

function distanceWords(meters, lang) {
  const km = Math.round(meters / 1000);
  if (lang2(lang) === "fi")
    return meters >= 1500
      ? `${km} kilometrin päässä`
      : `${Math.round(meters / 100) * 100} metrin päässä`;
  return meters >= 1500
    ? `in ${km} kilometres`
    : meters >= 950
      ? "in 1 kilometre"
      : `in ${Math.round(meters / 100) * 100} metres`;
}
// "Onnettomuus edessä 3 kilometrin päässä" / "Accident ahead in 3 kilometres"
export function trafficSpeech(item, lang, meters) {
  const head = trafficLabel(item.kind, lang);
  return lang2(lang) === "fi"
    ? `${head} edessä ${distanceWords(meters, lang)}`
    : `${head} ahead ${distanceWords(meters, lang)}`;
}
// Text of the box on screen.
export function trafficBoxText(item, lang, meters) {
  const km =
    meters >= 1000
      ? `${formatKmLeft(meters)} km`
      : `${Math.max(0, Math.round(meters / 10) * 10)} m`;
  return `${trafficLabel(item.kind, lang)} · ${km}`;
}

// Messages lying on the route: [{ ...item, along }] sorted along the route.
// A message with a line (closure of a stretch) counts from its first point on
// the route.
export function placeTrafficOnRoute(
  items,
  coords,
  cumulative,
  maxDistM = TRAFFIC_ROUTE_M,
) {
  const out = [];
  for (const item of items || []) {
    const points = (item.line?.length ? item.line : [[item.lon, item.lat]]).map(
      ([lon, lat], i) => ({ id: `${item.id}#${i}`, lon, lat }),
    );
    const hits = placeCamerasOnRoute(coords, cumulative, points, maxDistM);
    if (!hits.length) continue;
    out.push({ ...item, along: Math.min(...hits.map((h) => h.along)) });
  }
  return out.sort((a, b) => a.along - b.along);
}

// What to announce at `along` metres into the route; `fired` remembers it.
// Returns { events: [{ item, step, remaining }], active: { item, remaining } }.
export function trafficAlerts(placed, along, fired = new Map(), rally = false) {
  const { events, active } = cameraAlerts(placed, along, fired, TRAFFIC_STEPS);
  return {
    events: events
      .filter((e) => trafficSpoken(e.camera.kind, rally))
      .map((e) => ({ item: e.camera, step: e.step, remaining: e.remaining })),
    active: active && { item: active.camera, remaining: active.remaining },
  };
}

const esc = (s) =>
  String(s ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
const when = (iso) => {
  const d = iso ? new Date(iso) : null;
  return d && !isNaN(d)
    ? d.toLocaleString("fi-FI", { dateStyle: "short", timeStyle: "short" })
    : "";
};
export function trafficPopupHtml(item, lang) {
  const until = when(item.end);
  return (
    `<b>${esc(trafficLabel(item.kind, lang))}</b>` +
    (item.title ? `<br>${esc(item.title)}` : "") +
    (item.place ? `<br><i>${esc(item.place)}</i>` : "") +
    (item.text ? `<br>${esc(item.text)}` : "") +
    (until
      ? `<br><small>${lang2(lang) === "fi" ? "Päättyy" : "Until"} ${esc(until)}</small>`
      : "")
  );
}
export const trafficPinHtml = (kind) =>
  `<span class="traffic-dot ${esc(kind)}">${SYMBOL[kind] || SYMBOL.disruption}</span>`;

// map: the Leaflet map, view3d: the 3D view (setTraffic), getLang(): prompt
// language, onItems(items): called after every successful refresh.
export function createTrafficMessages({
  map,
  view3d,
  getLang,
  onItems,
  notify,
  iconMarker,
}) {
  let items = [],
    layer = null,
    on = false,
    timer = null,
    busy = false;

  function render() {
    if (layer) {
      map.removeLayer(layer);
      layer = null;
    }
    if (!on || !items.length || map.getZoom() < TRAFFIC_MIN_ZOOM) {
      view3d.setTraffic([]);
      return;
    }
    const b = map.getBounds().pad(0.2),
      lang = getLang();
    const shown = items
      .filter((i) => b.contains([i.lat, i.lon]))
      .sort(
        (a, c) => TRAFFIC_KINDS.indexOf(a.kind) - TRAFFIC_KINDS.indexOf(c.kind),
      )
      .slice(0, TRAFFIC_MAX_SHOWN);
    view3d.setTraffic(
      shown.map((i) => ({
        id: i.id,
        lat: i.lat,
        lon: i.lon,
        title: `${trafficLabel(i.kind, lang)}: ${i.title || ""}`,
        html: trafficPinHtml(i.kind),
      })),
    );
    layer = L.layerGroup(
      shown.map((i) =>
        iconMarker([i.lat, i.lon], {
          look: "dot",
          size: 28,
          color: TRAFFIC_COLOR[i.kind] || TRAFFIC_COLOR.disruption,
          glyph: SYMBOL[i.kind] || SYMBOL.disruption,
        }).bindPopup(trafficPopupHtml(i, lang)),
      ),
    ).addTo(map);
  }
  async function refresh() {
    if (!on || busy) return;
    busy = true;
    try {
      const res = await timedFetch(
        `${ORS_PROXY}/traffic?lang=${lang2(getLang())}`,
      );
      if (!res.ok) throw Error(String(res.status));
      const data = await res.json();
      items = Array.isArray(data.items) ? data.items : [];
      render();
      onItems?.(items);
    } catch {
      // Offline or the Worker is older: keep what we have, try again later.
    } finally {
      busy = false;
    }
  }
  map.on("moveend zoomend", render);
  // Back in the app (or the screen on again): the timer was asleep meanwhile.
  globalThis.document?.addEventListener?.("visibilitychange", () => {
    if (!document.hidden) refresh();
  });
  return {
    get items() {
      return items;
    },
    get(id) {
      return items.find((i) => i.id === id);
    },
    show(id) {
      const i = items.find((x) => x.id === id);
      if (i)
        notify?.(
          `${trafficLabel(i.kind, getLang())}: ${i.title || i.text || ""}`,
        );
    },
    refresh,
    render,
    setEnabled(value) {
      on = Boolean(value);
      clearInterval(timer);
      timer = null;
      if (on) {
        refresh();
        timer = setInterval(
          () => !document.hidden && refresh(),
          TRAFFIC_REFRESH_MS,
        );
        timer.unref?.(); // lets a test process exit
      } else {
        items = [];
        render();
        onItems?.(items);
      }
    },
  };
}
