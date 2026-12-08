// Helpers for scripts/try-speedlimits.mjs: build a road's centre line from OSM
// ways, summarise matched speed limits, and write a GeoJSON/HTML view of them.
// Pure functions (no network), covered by tests/try-speedlimits.test.js.
import { buildCumulative } from "../../js/nav-core.js";

const R = 6371008.8;
const rad = (d) => (d * Math.PI) / 180;
const dist = (a, b) => {
  const dLat = rad(b[1] - a[1]),
    dLon = rad(b[0] - a[0]),
    h =
      Math.sin(dLat / 2) ** 2 +
      Math.cos(rad(a[1])) * Math.cos(rad(b[1])) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
};

// OSM ways ({ nodes: [ids], geometry: [{lat, lon}] }, e.g. all ways of one
// road with ref=50) -> [lon, lat] points from the westernmost to the
// easternmost node, following the shortest path over the ways' nodes. On a
// dual carriageway that is one of the two carriageways, which is all the speed
// limit matching needs.
export function chainRoad(ways) {
  const coord = new Map(),
    edges = new Map();
  const link = (a, b, w) => {
    if (!edges.has(a)) edges.set(a, []);
    edges.get(a).push([b, w]);
  };
  for (const way of ways) {
    const { nodes, geometry } = way;
    if (!nodes || !geometry || nodes.length !== geometry.length) continue;
    nodes.forEach((id, i) => coord.set(id, [geometry[i].lon, geometry[i].lat]));
    for (let i = 0; i + 1 < nodes.length; i++) {
      const w = dist(coord.get(nodes[i]), coord.get(nodes[i + 1]));
      link(nodes[i], nodes[i + 1], w);
      link(nodes[i + 1], nodes[i], w);
    }
  }
  if (coord.size < 2) return [];
  let start = null,
    end = null;
  for (const [id, c] of coord) {
    if (!start || c[0] < coord.get(start)[0]) start = id;
    if (!end || c[0] > coord.get(end)[0]) end = id;
  }
  // Dijkstra with a small binary heap
  const best = new Map([[start, 0]]),
    prev = new Map(),
    heap = [[0, start]];
  const push = (item) => {
    heap.push(item);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heap[p][0] <= heap[i][0]) break;
      [heap[p], heap[i]] = [heap[i], heap[p]];
      i = p;
    }
  };
  const pop = () => {
    const top = heap[0],
      last = heap.pop();
    if (heap.length) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1,
          r = l + 1;
        let m = i;
        if (l < heap.length && heap[l][0] < heap[m][0]) m = l;
        if (r < heap.length && heap[r][0] < heap[m][0]) m = r;
        if (m === i) break;
        [heap[m], heap[i]] = [heap[i], heap[m]];
        i = m;
      }
    }
    return top;
  };
  while (heap.length) {
    const [d, id] = pop();
    if (d > (best.get(id) ?? Infinity)) continue;
    if (id === end) break;
    for (const [to, w] of edges.get(id) || []) {
      const nd = d + w;
      if (nd < (best.get(to) ?? Infinity)) {
        best.set(to, nd);
        prev.set(to, id);
        push([nd, to]);
      }
    }
  }
  if (!best.has(end)) return []; // the ways do not connect west to east
  const path = [];
  for (let id = end; id !== undefined; id = prev.get(id))
    path.push(coord.get(id));
  return path.reverse();
}

// limits ([[startMeters, kmh | 0], ...]) + route length -> runs and coverage
export function summarizeLimits(limits, totalMeters) {
  const runs = [];
  for (let i = 0; i < limits.length; i++) {
    const from = limits[i][0],
      to = i + 1 < limits.length ? limits[i + 1][0] : totalMeters;
    if (to > from) runs.push({ from, to, kmh: limits[i][1] });
  }
  if (!runs.length && totalMeters > 0)
    runs.push({ from: 0, to: totalMeters, kmh: 0 });
  const known = runs
    .filter((r) => r.kmh > 0)
    .reduce((s, r) => s + r.to - r.from, 0);
  const perLimit = {};
  for (const r of runs)
    perLimit[r.kmh] = (perLimit[r.kmh] || 0) + r.to - r.from;
  return {
    runs,
    totalMeters,
    coverage: totalMeters ? known / totalMeters : 0,
    perLimit,
    changes: runs.filter((r, i) => i > 0 && r.kmh !== runs[i - 1].kmh).length,
    gaps: runs.filter((r) => r.kmh === 0 && r.to - r.from >= 200),
  };
}

export const limitColor = (kmh) =>
  ({
    30: "#8e44ad",
    40: "#c0392b",
    50: "#e67e22",
    60: "#f1c40f",
    70: "#27ae60",
    80: "#2980b9",
    90: "#16a085",
    100: "#1e8449",
    120: "#145a32",
  })[kmh] || (kmh ? "#34495e" : "#9aa0a6");

// One LineString feature per run of equal limit.
export function limitsGeoJSON(coords, limits) {
  const cum = buildCumulative(coords),
    total = cum[cum.length - 1] || 0,
    features = [];
  for (const run of summarizeLimits(limits, total).runs) {
    const pts = [];
    for (let i = 0; i < coords.length; i++)
      if (cum[i] >= run.from && cum[i] <= run.to) pts.push(coords[i]);
    if (pts.length < 2) {
      const i = Math.max(
        0,
        cum.findIndex((m) => m >= run.from),
      );
      pts.splice(
        0,
        pts.length,
        coords[Math.max(0, i - 1)],
        coords[Math.min(coords.length - 1, i + 1)],
      );
    }
    features.push({
      type: "Feature",
      properties: {
        speedLimit: run.kmh || null,
        fromKm: +(run.from / 1000).toFixed(2),
        toKm: +(run.to / 1000).toFixed(2),
        stroke: limitColor(run.kmh),
      },
      geometry: { type: "LineString", coordinates: pts },
    });
  }
  return { type: "FeatureCollection", features };
}

// A standalone page (Leaflet from unpkg, OSM tiles) that shows the result.
export function limitsHtml(geojson, rawTitle, cameras = []) {
  const title = String(rawTitle).replace(
    /[&<>"]/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c],
  );
  const data = JSON.stringify(geojson).replace(/</g, "\\u003c");
  const cams = JSON.stringify(
    cameras.map((c) => ({
      lat: c.lat,
      lon: c.lon,
      limit: c.limit || 0,
      km: +(c.along / 1000).toFixed(2),
    })),
  ).replace(/</g, "\\u003c");
  const legend = [30, 40, 50, 60, 70, 80, 100, 120, 0]
    .map(
      (k) =>
        `<span><i style="background:${limitColor(k)}"></i>${k || "unknown"}</span>`,
    )
    .join("");
  return `<!doctype html><meta charset="utf-8"><title>${title}</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css">
<style>html,body,#map{height:100%;margin:0}.legend{position:absolute;z-index:1000;left:10px;bottom:10px;background:#fff;padding:6px 10px;border-radius:8px;font:12px sans-serif}.legend span{margin-right:10px;white-space:nowrap}.legend i{display:inline-block;width:14px;height:5px;margin-right:4px;vertical-align:middle}</style>
<div id="map"></div><div class="legend"><b>${title}</b><br>${legend}</div>
<script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"></script>
<script>
const data=${data};
const map=L.map("map");
L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png",{maxZoom:19,attribution:"© OpenStreetMap"}).addTo(map);
const layer=L.geoJSON(data,{style:f=>({color:f.properties.stroke,weight:6,opacity:.9}),onEachFeature:(f,l)=>l.bindTooltip((f.properties.speedLimit||"unknown")+" km/h · km "+f.properties.fromKm+"–"+f.properties.toKm)}).addTo(map);
for(const c of ${cams})L.marker([c.lat,c.lon],{icon:L.divIcon({className:"",html:'<div style="width:26px;height:26px;border-radius:50%;background:#fff;border:3px solid #e32636;text-align:center;line-height:20px;font-size:14px">📷</div>',iconSize:[26,26],iconAnchor:[13,13]})}).bindTooltip("Speed camera km "+c.km+(c.limit?" · limit "+c.limit:"")).addTo(map);
map.fitBounds(layer.getBounds());
</script>`;
}
