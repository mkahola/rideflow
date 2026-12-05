// Pure navigation helpers: no DOM, no Leaflet, no globals.
// Everything here is unit-tested in tests/nav-core.test.js.
// Coordinates are [lon, lat] pairs (GeoJSON order) unless stated otherwise.

const EARTH_RADIUS_M = 6371000;
const rad = (x) => (x * Math.PI) / 180;
const deg = (x) => (x * 180) / Math.PI;

// OpenRouteService step types that deserve a voice prompt:
// left, right, sharp left/right, slight left/right, roundabout enter/exit,
// u-turn, keep left/right. (Straight, depart and goal are excluded.)
export const TURN_TYPES = [0, 1, 2, 3, 4, 5, 7, 8, 9, 12, 13];

export function haversine(a, b) {
  const dLat = rad(b[1] - a[1]),
    dLon = rad(b[0] - a[0]),
    lat1 = rad(a[1]),
    lat2 = rad(b[1]);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.sqrt(h));
}

export function bearingDegrees(from, to) {
  const lon1 = rad(from[0]),
    lat1 = rad(from[1]),
    lon2 = rad(to[0]),
    lat2 = rad(to[1]),
    y = Math.sin(lon2 - lon1) * Math.cos(lat2),
    x =
      Math.cos(lat1) * Math.sin(lat2) -
      Math.sin(lat1) * Math.cos(lat2) * Math.cos(lon2 - lon1);
  return (deg(Math.atan2(y, x)) + 360) % 360;
}

// Returns [lat, lon] (note: lat first, as Leaflet expects).
export function offsetCoordinate(lat, lon, bearing, distance) {
  const theta = rad(bearing),
    d = distance / EARTH_RADIUS_M,
    phi1 = rad(lat),
    lambda1 = rad(lon),
    phi2 = Math.asin(
      Math.sin(phi1) * Math.cos(d) +
        Math.cos(phi1) * Math.sin(d) * Math.cos(theta),
    ),
    lambda2 =
      lambda1 +
      Math.atan2(
        Math.sin(theta) * Math.sin(d) * Math.cos(phi1),
        Math.cos(d) - Math.sin(phi1) * Math.sin(phi2),
      );
  return [deg(phi2), ((deg(lambda2) + 540) % 360) - 180];
}

export function formatTime(seconds) {
  const m = Math.round(seconds / 60),
    h = Math.floor(m / 60);
  return h ? `${h}h ${m % 60}m` : `${m}m`;
}

// One mapping for both the banner arrow and the step list, so they can't drift.
// ORS types: 0 left, 1 right, 2 sharp left, 3 sharp right, 4 slight left,
// 5 slight right, 6 straight, 7 enter roundabout, 8 exit roundabout,
// 9 u-turn, 10 goal, 11 depart, 12 keep left, 13 keep right.
function turnArrow(type, fallback) {
  const t = Number(type);
  if ([0, 2, 4, 12].includes(t)) return "↰";
  if ([1, 3, 5, 13].includes(t)) return "↱";
  if (t === 6) return "↑";
  if (t === 7 || t === 8) return "⟳";
  if (t === 9) return "↶";
  if (t === 10) return "🏁";
  return fallback;
}
export const getTurnArrow = (type) => turnArrow(type, "↑");
export const stepIcon = (type) =>
  Number(type) === 11 ? "➤" : turnArrow(type, "·");

export function normalizePromptLang(lang) {
  return lang === "fi" ? "fi" : "en";
}

export function speechLocale(lang = "en") {
  return normalizePromptLang(lang) === "fi" ? "fi-FI" : "en-US";
}

export function turnInstruction(step, lang = "en") {
  const fi = normalizePromptLang(lang) === "fi";
  const raw = (step.instruction || (fi ? "Jatka" : "Continue"))
    .trim()
    .replace(/[.!?]+$/, "");
  const road = (step.name || "").trim();
  const instruction = fi
    ? raw
        .replace(/\bSuntaa\b/g, "Suuntaa")
        .replace(/\bsuntaa\b/g, "suuntaa")
        .replace(/\bvasemalle\b/g, "vasemmalle")
        .replace(/\bluoteseen\b/g, "luoteeseen")
        .replace(/\blounaseen\b/g, "lounaaseen")
        .replace(/\{way_?name\}/gi, road && road !== "-" ? road : "")
        .replace(/\s+/g, " ")
        .replace(/\s+(tielle|kadulle)\s*$/i, "")
        .trim()
    : raw;
  if (
    !road ||
    road === "-" ||
    Number(step.type) === 10 ||
    instruction.toLowerCase().includes(road.toLowerCase())
  )
    return instruction;
  if (fi) {
    if (/\b(tielle|kadulle|tiellä|tietä|reitille)\s*$/i.test(instruction))
      return instruction + " " + road;
    if (/\b(tielle|kadulle|tiellä|tietä|reitille)\s+\S/i.test(instruction))
      return instruction;
    return instruction + " tielle " + road;
  }
  if (/\bonto\s*$/i.test(instruction)) return instruction + " " + road;
  if (/\b(on|onto)\s+\S/i.test(instruction)) return instruction;
  return instruction + " onto " + road;
}

// Cumulative distance in metres at every vertex of the route line.
export function buildCumulative(coords) {
  const out = [0];
  for (let i = 1; i < coords.length; i++)
    out.push(out[i - 1] + haversine(coords[i - 1], coords[i]));
  return out;
}

// Sets, for every step, the distance along the route (metres) where it starts
// and ends. An ORS step's instruction ("Turn right onto X") applies at the
// START of the step, so _startMeters is where the maneuver happens.
// Prefers ORS `way_points` ([startIdx, endIdx] into the geometry), which stays
// consistent with the snapping maths even when the geometry is simplified.
// Falls back to summing the reported step distances (km) when it is missing.
export function annotateStepEnds(steps, cumulative) {
  let total = 0,
    previousEnd = 0;
  const at = (idx) =>
    Number.isInteger(idx) && cumulative && cumulative[idx] !== undefined
      ? cumulative[idx]
      : undefined;
  steps.forEach((s) => {
    total += (s.distance || 0) * 1000;
    const wp = Array.isArray(s.way_points) ? s.way_points : [];
    s._startMeters = at(wp[0]) ?? previousEnd;
    s._endMeters = at(wp[1]) ?? total;
    previousEnd = s._endMeters;
  });
  return steps;
}

// Projects (lat, lon) onto the route line.
// With `expectedAlong` the score also penalises candidates far from where the
// rider should be, which stops the position jumping to a later/earlier pass of
// the same road. Pass null to rank by distance only.
export function snapToRoute(
  coords,
  cumulative,
  lat,
  lon,
  expectedAlong = null,
  fallbackIndex = 0,
  fallbackAlong = 0,
) {
  let best = {
    score: Infinity,
    distance: Infinity,
    index: fallbackIndex,
    along: fallbackAlong,
    coordinate: [lon, lat],
  };
  const metersPerLat = 111320,
    metersPerLon = 111320 * Math.cos(rad(lat));
  for (let i = 0; i < coords.length - 1; i++) {
    const a = coords[i],
      b = coords[i + 1],
      ax = (a[0] - lon) * metersPerLon,
      ay = (a[1] - lat) * metersPerLat,
      bx = (b[0] - lon) * metersPerLon,
      by = (b[1] - lat) * metersPerLat,
      vx = bx - ax,
      vy = by - ay,
      length2 = vx * vx + vy * vy,
      t = length2
        ? Math.max(0, Math.min(1, -(ax * vx + ay * vy) / length2))
        : 0,
      px = ax + vx * t,
      py = ay + vy * t,
      distance = Math.hypot(px, py),
      coordinate = [lon + px / metersPerLon, lat + py / metersPerLat],
      along = (cumulative[i] || 0) + haversine(a, coordinate),
      penalty =
        expectedAlong === null
          ? 0
          : Math.min(Math.abs(along - expectedAlong) * 0.08, 120),
      score = distance + penalty;
    if (score < best.score)
      best = { score, distance, index: i, along, coordinate };
  }
  return best;
}

// Distance band used to decide when to speak a prompt.
export function distanceBand(remaining) {
  if (remaining > 200) return "far";
  if (remaining > 100) return "200m";
  if (remaining > 50) return "100m";
  if (remaining > 0) return "50m";
  return "now";
}

// "200m" -> "In 200 meters" / "200 metrin päässä"; "now" -> "Now" / "Nyt".
export function bandPhrase(band, lang = "en") {
  const fi = normalizePromptLang(lang) === "fi";
  if (band === "now") return fi ? "Nyt" : "Now";
  const meters = parseInt(band, 10);
  return fi ? `${meters} metrin päässä` : `In ${meters} meters`;
}

export function navPrompt(key, lang = "en", a, b, c) {
  const fi = normalizePromptLang(lang) === "fi";
  switch (key) {
    case "navStarted":
      return fi ? `Navigointi aloitettu. ${a}` : `Navigation started. ${a}`;
    case "arrivedBanner":
      return fi ? "Olet saapunut perille" : "You have arrived";
    case "arrivedSub":
      return fi ? "Navigointi päättyy pian" : "Navigation will end shortly";
    case "arrivedSpeech":
      return fi
        ? "Olet saapunut määränpäähäsi."
        : "You have arrived at your destination.";
    case "offRouteSpeech":
      return fi
        ? "Olet ehkä poissa reitiltä. Palaa korostetulle reitille."
        : "You may be off route. Follow the highlighted route back.";
    case "offRouteToast":
      return fi
        ? "GPS näyttää että olet poissa reitiltä"
        : "GPS shows you may be off route";
    case "backOnRouteSpeech":
      return fi ? "Takaisin reitillä." : "Back on route.";
    case "rerouteToast":
      return fi
        ? "Poissa reitiltä · etsitään uutta reittiä"
        : "Off route · finding a new route";
    case "offlineNoReroute":
      return fi
        ? "Ei verkkoyhteyttä, uutta reittiä ei voi laskea. Palaa korostetulle reitille."
        : "No signal, so I can't find a new route. Follow the highlighted route back.";
    case "rerouteSpeech":
      return fi ? "Lasketaan uutta reittiä." : "Rerouting.";
    case "newRouteSpeech":
      return fi ? "Uusi reitti löydetty." : "New route found.";
    case "newRouteToast":
      return fi ? "Uusi reitti valmis" : "New route ready";
    case "continueRoute":
      return fi ? "Jatka reittiä pitkin" : "Continue along the route";
    case "distanceToTurn":
      return a > 1000
        ? fi
          ? `${(a / 1000).toFixed(1)} km seuraavaan käännökseen`
          : `${(a / 1000).toFixed(1)} km to next turn`
        : fi
          ? `${Math.round(a)} m seuraavaan käännökseen`
          : `${Math.round(a)} m to next turn`;
    case "noMoreTurns":
      return fi ? "Ei enää käännöksiä" : "No more turns";
    case "offRouteBanner": {
      const dist = Math.round(a);
      if (fi) {
        return (
          `Poissa reitiltä · ${dist} m reitistä` +
          (c ? ` · ${Math.round(b)} m seuraavaan käännökseen` : "")
        );
      }
      return (
        `Off route · ${dist} m from route` +
        (c ? ` · ${Math.round(b)} m to next turn` : "")
      );
    }
    case "voiceOn":
      return fi ? "Puheopastus käytössä" : "Voice prompts on";
    case "simFinished":
      return fi ? "Reittisimulaatio valmis" : "Route simulation finished";
    case "navEnded":
      return fi ? "Navigointi päättyi" : "Navigation ended";
    case "langLocked":
      return fi
        ? "Lopeta navigointi vaihtaaksesi opastuksen kielen."
        : "End navigation to change prompt language.";
    case "langChanged":
      return fi ? "Opastuksen kieli: Suomi" : "Prompt language: English";
    default:
      return "";
  }
}

// Reduce a long GPX point list to something the router accepts.
// Always keeps the first and last point; never returns more than `max`.
export function sampleGpxPoints(points, max = 48) {
  if (points.length <= max) return points.slice();
  const step = Math.max(1, Math.floor(points.length / 18));
  const picked = points.filter(
    (p, i) => i === 0 || i === points.length - 1 || i % step === 0,
  );
  if (picked.length <= max) return picked;
  // Too many even after sampling: thin evenly but keep both ends.
  const out = [];
  for (let k = 0; k < max; k++)
    out.push(picked[Math.round((k * (picked.length - 1)) / (max - 1))]);
  return out;
}

// Stops to keep when rerouting from the rider's current position:
// intermediate waypoints already passed (behind `alongMeters`) are dropped,
// the final destination is always kept. `stops` includes the old start at [0],
// which is replaced by the caller.
export function routeStopsForReroute(
  stops,
  coords,
  cumulative,
  alongMeters,
  passedMargin = 60,
) {
  const out = [];
  for (let i = 1; i < stops.length; i++) {
    const s = stops[i];
    if (i === stops.length - 1) {
      out.push(s);
      continue;
    }
    const snap = snapToRoute(coords, cumulative, s.lat, s.lon, null);
    if (snap.along + passedMargin >= alongMeters) out.push(s);
  }
  return out;
}

// ORS `options.avoid_features` for the driving-car profile.
export function avoidFeatures({ highways, tollways, ferries }) {
  const out = [];
  if (highways) out.push("highways");
  if (tollways) out.push("tollways");
  if (ferries) out.push("ferries");
  return out;
}

// ---- Offline map tiles ------------------------------------------------------

// Web-Mercator (XYZ) tile containing a point at zoom z. y grows southwards.
export function lonLatToTile(lon, lat, z) {
  const n = 2 ** z;
  const clampLat = Math.max(-85.0511, Math.min(85.0511, lat));
  const x = Math.floor(((lon + 180) / 360) * n);
  const latRad = rad(clampLat);
  const y = Math.floor(
    ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n,
  );
  const clamp = (v) => Math.max(0, Math.min(n - 1, v));
  return [clamp(x), clamp(y)];
}

// Ground size of one tile edge in metres at a latitude. Web-Mercator tiles are
// defined on the WGS84 equatorial radius, not the mean radius used elsewhere.
const WEB_MERCATOR_RADIUS_M = 6378137;
export function tileSizeMeters(z, lat) {
  return (2 * Math.PI * WEB_MERCATOR_RADIUS_M * Math.cos(rad(lat))) / 2 ** z;
}

// All tiles within `bufferM` metres (a square buffer, so slightly generous) of
// a route line, for each zoom in `zooms`. Stops early when more than `maxTiles`
// would be needed so the caller can ask for a narrower corridor.
// Returns { tiles: [[z,x,y],...] (lowest zoom first), count, tooMany }.
export function tilesForCorridor(
  coords,
  { zooms, bufferM = 2000, maxTiles = Infinity },
) {
  const keys = new Set();
  const tiles = [];
  let tooMany = false;
  const add = (z, x, y) => {
    const k = `${z}/${x}/${y}`;
    if (keys.has(k)) return;
    keys.add(k);
    tiles.push([z, x, y]);
  };
  const sortedZooms = [...zooms].sort((a, b) => a - b);
  outer: for (const z of sortedZooms) {
    const visit = (lon, lat) => {
      const dLat = bufferM / 111320,
        dLon = bufferM / (111320 * Math.max(0.01, Math.cos(rad(lat))));
      const [x0, y0] = lonLatToTile(lon - dLon, lat + dLat, z);
      const [x1, y1] = lonLatToTile(lon + dLon, lat - dLat, z);
      for (let x = x0; x <= x1; x++)
        for (let y = y0; y <= y1; y++) add(z, x, y);
      return tiles.length > maxTiles;
    };
    for (let i = 0; i < coords.length; i++) {
      const a = coords[i];
      if (visit(a[0], a[1])) {
        tooMany = true;
        break outer;
      }
      if (i + 1 === coords.length) break;
      const b = coords[i + 1];
      // Sample long segments so no gap is wider than half a buffer or tile.
      const stepM = Math.max(
        25,
        Math.min(bufferM, tileSizeMeters(z, a[1]) / 2),
      );
      const parts = Math.ceil(haversine(a, b) / stepM);
      for (let k = 1; k < parts; k++) {
        const f = k / parts;
        if (visit(a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f)) {
          tooMany = true;
          break outer;
        }
      }
    }
  }
  return { tiles, count: tiles.length, tooMany };
}

// Rough size of a saved corridor, for the confirmation line. Real tiles vary,
// so the UI shows this with a "≈".
export const APPROX_TILE_BYTES = 30000;
export const estimateTileBytes = (count) => count * APPROX_TILE_BYTES;
