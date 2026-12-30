// Reference Cloudflare Worker for RIDEFLOW (UNTESTED: review before deploying).
//
// The app calls three endpoints on this Worker:
//   POST /v2/directions/driving-car/geojson
//   GET  /geocode/autocomplete
//   GET  /geocode/search
//   POST /maxspeed                (speed limits near a route, from OpenStreetMap)
//   POST /cameras                 (fixed speed cameras near a route, OpenStreetMap)
//   POST /lanes                   (turn:lanes of the road before a turn, OpenStreetMap)
//   POST /junctions               (roads meeting at each turn, for the rally roadbook tulips)
//   POST /fuel                    (fuel stations in a map box, OpenStreetMap; cached)
//   GET  /traffic?lang=fi|en      (accidents, closures and hazards, Digitraffic / Fintraffic)
//   GET  /roaddata/manifest.json  (speed limits and cameras of Finland, built monthly,
//   GET  /roaddata/cells/{id}.json.gz   served from the R2 bucket bound as ROADDATA)
//   GET  /tiles/{z}/{x}/{y}.png   (National Land Survey of Finland map tiles)
//
// What it adds over a plain pass-through:
//   - Only the configured origins may call it (ALLOWED_ORIGINS, comma separated).
//   - Only those three paths and only whitelisted query parameters are forwarded.
//   - Directions bodies are size- and waypoint-limited.
//   - Overpass answers (limits, cameras, fuel, lanes, junctions) are cached for a day.
//   - Optional rate limiting through a Workers Rate Limiting binding named
//     RATE_LIMITER (see Cloudflare's docs for the wrangler configuration).
//
// Group ride also needs the GROUPS Durable Object binding (wrangler.jsonc).
// Secrets / vars:  ORS_API_KEY (secret), ALLOWED_ORIGINS (var),
//   NLS_API_KEY (secret, for the tile route), NLS_LAYER (var, optional)
//   e.g. ALLOWED_ORIGINS = "https://route.example.org,http://localhost:8080"
//   NLS_LAYER defaults to "maastokartta"; "taustakartta" and "selkokartta" also
//   exist in the open NLS WMTS service.
//
// The NLS key is added here, server side, so it never reaches the browser.
// Tile requests must come from <img crossorigin> or fetch() so that the browser
// sends an Origin header (the app does this). The rate limiter is skipped for
// tiles on purpose: a map view or an offline download needs hundreds of them.
//
// Note: the Origin header is set by browsers and can be forged by other
// clients, so this stops casual reuse of your key from other websites, not a
// determined abuser. Pair it with the rate limit and ORS quota alerts.

// api.openrouteservice.org was shut down in Nov 2026 (it answers 410 Gone).
// HeiGIT moved the services: directions to .../openrouteservice, geocoding
// (Pelias) to .../pelias/v1. Our /geocode/* paths map onto /pelias/v1/*.
const ORS = "https://api.heigit.org/openrouteservice";
const PELIAS = "https://api.heigit.org/pelias/v1";
const NLS_WMTS =
  "https://avoin-karttakuva.maanmittauslaitos.fi/avoin/wmts/1.0.0";
const NLS_MAX_ZOOM = 16; // open WMTS, WGS84 Pseudo-Mercator
const TILE_PATH = /^\/tiles\/(\d{1,2})\/(\d{1,7})\/(\d{1,7})\.png$/;
const LAYER_NAME = /^[a-z_]{3,40}$/;
// Public Overpass servers, tried in order: one of them is often busy or
// refuses requests coming from shared cloud addresses.
const OVERPASS = [
  "https://overpass-api.de/api/interpreter",
  "https://overpass.kumi.systems/api/interpreter",
  "https://overpass.private.coffee/api/interpreter",
  "https://overpass.openstreetmap.fr/api/interpreter",
  "https://maps.mail.ru/osm/tools/overpass/api/interpreter",
];
const MAX_SPEED_POINTS = 60;
const MAX_SPEED_WAYS = 3000;
const MAX_BODY_BYTES = 16 * 1024;
const MAX_WAYPOINTS = 50;
const GEOCODE_PARAMS = [
  "text",
  "size",
  "focus.point.lat",
  "focus.point.lon",
  "boundary.country",
  "lang",
  "layers", // e.g. address: the house numbers of a street
];

function corsHeaders(origin) {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Accept",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

function json(status, body, origin) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders(origin) },
  });
}

// Monthly road data (speed limits and cameras of Finland) from R2. The files
// are put there by .github/workflows/road-data.yml; cells are stored gzipped.
// Like tiles this skips the rate limiter: a long route needs dozens of cells.
const ROADDATA_PATH =
  /^\/roaddata\/(manifest\.json|cells\/\d{1,3}_\d{1,3}\.json\.gz)$/;
async function roadData(match, env, origin) {
  if (!env.ROADDATA)
    return json(
      404,
      { error: { message: "Road data is not set up." } },
      origin,
    );
  const name = match[1],
    object = await env.ROADDATA.get(`roaddata/${name}`);
  if (!object)
    return json(404, { error: { message: "No such road data." } }, origin);
  const headers = {
    "Content-Type": "application/json",
    // a cell changes once a month, the manifest decides which cells are current
    "Cache-Control": `public, max-age=${name === "manifest.json" ? 3600 : 86400}`,
    ...corsHeaders(origin),
  };
  if (name.endsWith(".gz")) headers["Content-Encoding"] = "gzip";
  if (object.httpEtag) headers.ETag = object.httpEtag;
  return new Response(object.body, { headers });
}

function tileError(status, message, origin) {
  const res = json(status, { error: { message } }, origin);
  res.headers.set("Cache-Control", "no-store");
  return res;
}

async function nlsTile(match, env, origin) {
  const [z, x, y] = match.slice(1).map(Number);
  const layer = env.NLS_LAYER || "maastokartta";
  if (!LAYER_NAME.test(layer))
    return tileError(
      500,
      `NLS_LAYER "${layer}" is not valid: use only lowercase letters and _, with no quotes or spaces.`,
      origin,
    );
  if (!env.NLS_API_KEY)
    return json(
      503,
      { error: { message: "Tile service not configured." } },
      origin,
    );
  if (z > NLS_MAX_ZOOM || x >= 2 ** z || y >= 2 ** z)
    return json(404, { error: { message: "No such tile." } }, origin);
  // WMTS REST order is {z}/{row=y}/{col=x}.
  const target = new URL(
    `${NLS_WMTS}/${layer}/default/WGS84_Pseudo-Mercator/${z}/${y}/${x}.png`,
  );
  target.searchParams.set("api-key", env.NLS_API_KEY);
  let upstream;
  try {
    upstream = await fetch(target, {
      headers: { Accept: "image/png" },
      // Cloudflare edge cache: fewer requests to the (rate-limited) open service.
      cf: { cacheEverything: true, cacheTtl: 86400 },
    });
  } catch (err) {
    return tileError(
      502,
      `Could not reach the NLS tile service: ${err.message}`,
      origin,
    );
  }
  if (!upstream.ok) {
    // Say what NLS answered, so a wrong key or layer is visible in the browser's
    // Network tab. The key is never part of the message.
    const text = (await upstream.text().catch(() => "")).slice(0, 200);
    return tileError(
      upstream.status === 404 ? 404 : 502,
      `NLS answered ${upstream.status} for layer "${layer}": ${text.replace(/api-key=[^&\s"]+/gi, "api-key=***")}`,
      origin,
    );
  }
  // Only whitelisted headers go back: never the upstream's, and never the key.
  return new Response(upstream.body, {
    status: 200,
    headers: {
      "Content-Type": upstream.headers.get("Content-Type") || "image/png",
      "Cache-Control": "public, max-age=86400",
      ...corsHeaders(origin),
    },
  });
}

// Reads { points: [[lat, lon], ...] } from a POST body. Returns { points } or
// { error: Response }.
async function readPoints(request, origin) {
  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES)
    return {
      error: json(413, { error: { message: "Request too large." } }, origin),
    };
  let points, body;
  try {
    body = JSON.parse(raw);
    points = body.points;
  } catch {
    return {
      error: json(400, { error: { message: "Invalid JSON." } }, origin),
    };
  }
  const ok =
    Array.isArray(points) &&
    points.length >= 1 &&
    points.length <= MAX_SPEED_POINTS &&
    points.every(
      (p) =>
        Array.isArray(p) &&
        p.length === 2 &&
        Math.abs(p[0]) <= 90 &&
        Math.abs(p[1]) <= 180 &&
        p.every(Number.isFinite),
    );
  if (!ok)
    return {
      error: json(
        400,
        {
          error: {
            message: `Need 1 to ${MAX_SPEED_POINTS} [lat, lon] points.`,
          },
        },
        origin,
      ),
    };
  return { points, body };
}

// Runs an Overpass query. Tries each server until one sends usable JSON: a
// server can answer 200 with an HTML/XML error page or a JSON "remark" (e.g.
// query timed out); both count as a failure and the next server is tried.
// Returns { data } or { failure }.
//
// Answers are kept for a day (Cloudflare's Cache API, per data centre): road
// data hardly changes, and the same stretch is asked for again by the same
// rider next time or by a group on the same road. Failures are never cached.
const OVERPASS_CACHE_S = 86400;
async function overpassCacheKey(query) {
  const hash = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(query),
  );
  const hex = [...new Uint8Array(hash)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return new Request(`https://overpass-cache.invalid/${hex}`);
}
async function askOverpass(query) {
  const cache = globalThis.caches?.default;
  let key = null;
  if (cache) {
    try {
      key = await overpassCacheKey(query);
      const hit = await cache.match(key);
      if (hit) return { data: await hit.json() };
    } catch {
      key = null; // the cache must never break a lookup
    }
  }
  const result = await askOverpassLive(query);
  if (cache && key && result.data) {
    try {
      await cache.put(
        key,
        new Response(JSON.stringify(result.data), {
          headers: {
            "Content-Type": "application/json",
            "Cache-Control": `public, max-age=${OVERPASS_CACHE_S}`,
          },
        }),
      );
    } catch {}
  }
  return result;
}
async function askOverpassLive(query) {
  let failure = "";
  for (const endpoint of OVERPASS) {
    const host = new URL(endpoint).host;
    try {
      const res = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
          "User-Agent": "rideflow-proxy (https://route.planroute.fi)",
        },
        body: `data=${encodeURIComponent(query)}`,
      });
      const text = await res.text();
      // An Overpass XML error carries its reason in <remark>
      const remark = /<remark>([\s\S]*?)<\/remark>/.exec(text)?.[1];
      const snippet = (remark ?? text.replace(/<[^>]*>/g, " "))
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 160);
      if (!res.ok) {
        failure = `${host} answered ${res.status}: ${snippet}`;
        continue;
      }
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        failure = `${host} sent invalid data: ${snippet}`;
        continue;
      }
      if (parsed.remark && !(parsed.elements || []).length) {
        failure = `${host}: ${String(parsed.remark).slice(0, 120)}`;
        continue;
      }
      return { data: parsed };
    } catch (err) {
      failure = `${host} unreachable: ${err.message}`;
    }
  }
  return { failure };
}

// A wide search around the rider is snapped to a grid and widened by the most
// the snapping can move it, so riders on the same road ask the very same
// question and share one cached answer. Returns { points, radius }.
function snapSearch(points, radius, stepDeg) {
  if (radius <= 100) return { points, radius };
  const snap = (v) => Math.round(v / stepDeg) * stepDeg;
  return {
    points: points.map(([la, lo]) => [snap(la), snap(lo)]),
    radius: radius + Math.ceil((stepDeg / 2) * 111320 * Math.SQRT2),
  };
}
const linePoints = (points) =>
  points.map(([la, lo]) => `${la.toFixed(5)},${lo.toFixed(5)}`).join(",");

// Roads with a maxspeed tag within 25 m of a polyline of points, from the
// public Overpass API. Returns { ways: [{ s: "50", g: [[lat, lon], ...] }] }.
async function maxSpeed(request, origin) {
  const { points, body, error } = await readPoints(request, origin);
  if (error) return error;
  // "radius" (default 25 m, at most 3000) lets a phone ask for every road
  // around the rider; it is echoed so an older app/Worker pair is detectable.
  const radius = Math.min(
    3000,
    Math.max(25, Math.round(Number(body?.radius) || 25)),
  );
  // Tag filters first, `around` last: Overpass then uses its tag index. (A key
  // regex like [~"maxspeed"~"."] scans everything and times out.)
  const wide = snapSearch(points, radius, 0.005);
  const near = `(around:${wide.radius},${linePoints(wide.points)})`;
  const query = `[out:json][timeout:25];(way["highway"]["maxspeed"]${near};way["highway"]["zone:maxspeed"]${near};);out tags geom ${MAX_SPEED_WAYS};`;
  const { data, failure } = await askOverpass(query);
  if (!data)
    return json(
      502,
      { error: { message: `Overpass failed. ${failure}` } },
      origin,
    );
  const ways = (data.elements || [])
    .filter(
      (e) =>
        e.type === "way" &&
        (e.tags?.maxspeed || e.tags?.["zone:maxspeed"]) &&
        Array.isArray(e.geometry),
    )
    .map((e) => ({
      s: String(e.tags.maxspeed ?? e.tags["zone:maxspeed"]).slice(0, 20),
      g: e.geometry.map((n) => [+n.lat.toFixed(5), +n.lon.toFixed(5)]),
    }));
  return json(200, { radius, ways }, origin);
}

// Fixed speed cameras (OpenStreetMap highway=speed_camera or
// enforcement=maxspeed) within `radius` metres (default 40, at most 5000) of
// a polyline of points.
// Returns { radius, cameras: [{ id, lat, lon, maxspeed, direction }] }:
// "maxspeed" as tagged, "direction" in degrees the camera faces (or null).
const CARDINALS = {
  N: 0,
  NNE: 22.5,
  NE: 45,
  ENE: 67.5,
  E: 90,
  ESE: 112.5,
  SE: 135,
  SSE: 157.5,
  S: 180,
  SSW: 202.5,
  SW: 225,
  WSW: 247.5,
  W: 270,
  WNW: 292.5,
  NW: 315,
  NNW: 337.5,
};
function cameraDirection(tags = {}) {
  const raw = String(tags.direction ?? tags["camera:direction"] ?? "")
    .trim()
    .toUpperCase();
  if (raw in CARDINALS) return CARDINALS[raw];
  const n = Number(raw);
  return raw !== "" && Number.isFinite(n) && n >= 0 && n <= 360
    ? n % 360
    : null;
}
// ---- Traffic messages (Digitraffic, Fintraffic; open data, CC BY 4.0) -------
// Accidents, closures, hazards and disruptions on Finnish roads. The upstream
// message is large; the app gets a compact list. No location is sent to anyone:
// the whole country is returned and the app picks what lies on the route.
const TRAFFIC_URL =
  "https://tie.digitraffic.fi/api/traffic-message/v2/traffic-announcements";
const TRAFFIC_MAX_ITEMS = 400,
  TRAFFIC_LINE_POINTS = 12,
  TRAFFIC_START_AHEAD_MS = 2 * 3600 * 1000;
const roundCoord = (n) => Math.round(n * 1e5) / 1e5;
const firstNumbers = (c) => {
  // The first [lon, lat] of any GeoJSON coordinates.
  while (Array.isArray(c) && Array.isArray(c[0])) c = c[0];
  return Array.isArray(c) && Number.isFinite(c[0]) && Number.isFinite(c[1])
    ? [c[0], c[1]]
    : null;
};
const lineOf = (geometry) => {
  // LineString or the first line of a MultiLineString, thinned out.
  let c = geometry?.coordinates;
  if (geometry?.type === "MultiLineString") c = c?.[0];
  else if (geometry?.type !== "LineString") return null;
  if (!Array.isArray(c) || c.length < 2) return null;
  const step = Math.max(
    1,
    Math.ceil((c.length - 1) / (TRAFFIC_LINE_POINTS - 1)),
  );
  const out = [];
  for (let i = 0; i < c.length; i += step)
    if (Number.isFinite(c[i]?.[0]) && Number.isFinite(c[i]?.[1]))
      out.push([roundCoord(c[i][0]), roundCoord(c[i][1])]);
  const last = c[c.length - 1];
  if (Number.isFinite(last?.[0]) && out.at(-1)?.[0] !== roundCoord(last[0]))
    out.push([roundCoord(last[0]), roundCoord(last[1])]);
  return out.length > 1 ? out : null;
};
export function trafficKind(type, text) {
  const t = String(text || "");
  if (
    /ACCIDENT/i.test(type || "") ||
    /onnettomuu|kolari|accident|collision/i.test(t)
  )
    return "accident";
  if (
    /(tie|tiet|tieosuus|silta|tunneli|ramppi)\s+(on\s+)?(suljettu|suljetaan)|road\s+(is\s+)?closed|closed\s+to\s+traffic|tukossa|blocked/i.test(
      t,
    )
  )
    return "closure";
  if (
    /UNCONFIRMED/i.test(type || "") ||
    /vaara|hazard|eläin|elain|animal|poro|hirvi|moose|reindeer|esine|object|liukas|slippery|tulva|flood|kaatunut|fallen/i.test(
      t,
    )
  )
    return "hazard";
  return "disruption";
}
// One upstream GeoJSON feature -> compact item, or null when it is not worth
// showing (ended, withdrawn, far in the future, no position).
export function trafficItem(feature, lang = "fi", now = Date.now()) {
  const p = feature?.properties || {};
  const type = String(p.trafficAnnouncementType || "");
  if (/^(ENDED|RETRACTED)$/i.test(type)) return null;
  const all = Array.isArray(p.announcements) ? p.announcements : [];
  const want = String(lang).toLowerCase() === "en" ? "EN" : "FI";
  const a =
    all.find((x) => String(x?.language || "").toUpperCase() === want) ||
    all.find((x) => String(x?.language || "").toUpperCase() === "FI") ||
    all[0];
  if (!a) return null;
  const start = Date.parse(a.timeAndDuration?.startTime || ""),
    end = Date.parse(a.timeAndDuration?.endTime || "");
  if (Number.isFinite(end) && end < now) return null;
  if (Number.isFinite(start) && start > now + TRAFFIC_START_AHEAD_MS)
    return null;
  const at = firstNumbers(feature?.geometry?.coordinates);
  if (!at) return null;
  const features = (Array.isArray(a.features) ? a.features : [])
    .map((f) => f?.name)
    .filter(Boolean);
  const title = String(a.title || "").slice(0, 160),
    place = String(a.location?.description || "").slice(0, 160),
    comment = String(a.comment || "").slice(0, 300);
  return {
    id: String(p.situationId || ""),
    kind: trafficKind(type, [title, place, comment, ...features].join(" ")),
    title,
    place,
    text: [features.join(", "), comment]
      .filter(Boolean)
      .join(". ")
      .slice(0, 300),
    start: Number.isFinite(start) ? new Date(start).toISOString() : null,
    end: Number.isFinite(end) ? new Date(end).toISOString() : null,
    lon: roundCoord(at[0]),
    lat: roundCoord(at[1]),
    line: lineOf(feature.geometry),
  };
}
export function trafficItems(data, lang = "fi", now = Date.now()) {
  const features = Array.isArray(data?.features) ? data.features : [];
  const items = [];
  for (const f of features) {
    const item = trafficItem(f, lang, now);
    if (item?.id) items.push(item);
    if (items.length >= TRAFFIC_MAX_ITEMS) break;
  }
  return items;
}
async function trafficMessages(url, origin) {
  const lang = url.searchParams.get("lang") === "en" ? "en" : "fi";
  let upstream;
  try {
    upstream = await fetch(TRAFFIC_URL, {
      headers: {
        Accept: "application/json",
        "Digitraffic-User": "Kafferacer/route.planroute.fi",
      },
      cf: { cacheTtl: 60, cacheEverything: true },
    });
  } catch {
    return json(
      502,
      { error: { message: "Traffic messages unavailable." } },
      origin,
    );
  }
  if (!upstream.ok)
    return json(
      502,
      { error: { message: "Traffic messages unavailable." } },
      origin,
    );
  let data;
  try {
    data = await upstream.json();
  } catch {
    return json(
      502,
      { error: { message: "Traffic messages unreadable." } },
      origin,
    );
  }
  const res = json(
    200,
    { updated: new Date().toISOString(), items: trafficItems(data, lang) },
    origin,
  );
  res.headers.set("Cache-Control", "public, max-age=30");
  return res;
}

// ---- Lane guidance (OpenStreetMap turn:lanes) -------------------------------
const rad = (x) => (x * Math.PI) / 180;
const angDiff = (a, b) => Math.abs(((a - b + 540) % 360) - 180);
// Distance (m) from p to segment a-b and the bearing of a->b; points are
// {lat, lon}. A flat approximation is plenty over a few tens of metres.
function segmentInfo(p, a, b) {
  const k = Math.cos(rad(p.lat)),
    ax = (a.lon - p.lon) * k * 111320,
    ay = (a.lat - p.lat) * 110540,
    bx = (b.lon - p.lon) * k * 111320,
    by = (b.lat - p.lat) * 110540,
    dx = bx - ax,
    dy = by - ay,
    len2 = dx * dx + dy * dy,
    t = len2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2)) : 0;
  return {
    dist: Math.hypot(ax + t * dx, ay + t * dy),
    bearing: ((Math.atan2(dx, dy) * 180) / Math.PI + 360) % 360,
  };
}
// The turn:lanes value for travelling at `bearing` on the way nearest to
// `at` ({lat, lon}); null when no suitable way carries the tag.
export function pickTurnLanes(elements, at, bearing) {
  let best = null;
  for (const way of elements || []) {
    const g = way?.geometry,
      tags = way?.tags || {};
    if (!Array.isArray(g) || g.length < 2) continue;
    let near = null;
    for (let i = 1; i < g.length; i++) {
      const info = segmentInfo(at, g[i - 1], g[i]);
      if (!near || info.dist < near.dist) near = info;
    }
    if (
      !near ||
      near.dist > 25 ||
      (angDiff(near.bearing, bearing) > 45 &&
        angDiff(near.bearing, bearing) < 135)
    )
      continue;
    const forward = angDiff(near.bearing, bearing) < 90,
      oneway = String(tags.oneway || ""),
      oneWayFwd =
        /^(yes|true|1)$/.test(oneway) || tags.junction === "roundabout";
    let value;
    if (oneWayFwd) value = forward ? tags["turn:lanes"] : undefined;
    else if (oneway === "-1") value = forward ? undefined : tags["turn:lanes"];
    else value = tags[forward ? "turn:lanes:forward" : "turn:lanes:backward"];
    if (!value || !/[|]/.test(value)) continue;
    if (!best || near.dist < best.dist)
      best = { dist: near.dist, value: String(value).slice(0, 200) };
  }
  return best ? best.value : null;
}
async function turnLanes(request, origin) {
  const { points, body, error } = await readPoints(request, origin);
  if (error) return error;
  const bearing = Number(body?.bearing);
  if (points.length !== 1 || !Number.isFinite(bearing))
    return json(
      400,
      { error: { message: "One point and a bearing." } },
      origin,
    );
  const [lat, lon] = points[0];
  const query = `[out:json][timeout:10];way(around:25,${lat},${lon})[highway][~"^turn:lanes"~"."];out tags geom;`;
  const { data, failure } = await askOverpass(query);
  if (!data)
    return json(
      502,
      { error: { message: `Overpass failed. ${failure}` } },
      origin,
    );
  return json(
    200,
    { lanes: pickTurnLanes(data.elements, { lat, lon }, bearing) },
    origin,
  );
}

// ---- Roadbook junctions (OpenStreetMap roads at each turn) ------------------
const JUNCTION_WAYS =
  "motorway|trunk|primary|secondary|tertiary|unclassified|residential|living_street|service|track|road|motorway_link|trunk_link|primary_link|secondary_link|tertiary_link";
const JUNCTION_NODE_M = 18; // a way "meets" the turn when a vertex is this close
const JUNCTION_ARM_M = 15; // the branch direction is taken this far out
const bearingOf = (a, b) => {
  const k = Math.cos(rad(a.lat)),
    dx = (b.lon - a.lon) * k,
    dy = b.lat - a.lat;
  return ((Math.atan2(dx, dy) * 180) / Math.PI + 360) % 360;
};
const metresBetween = (a, b) => {
  const k = Math.cos(rad(a.lat));
  return Math.hypot((b.lon - a.lon) * k * 111320, (b.lat - a.lat) * 110540);
};
// Directions (degrees, compass) of every road that leaves `at` ({lat, lon}),
// including the road the route itself uses; the app tells those apart.
export function junctionBranches(elements, at) {
  const out = [];
  const add = (b) => {
    if (!out.some((o) => angDiff(o, b) < 25)) out.push(Math.round(b));
  };
  for (const way of elements || []) {
    const g = way?.geometry;
    if (!Array.isArray(g) || g.length < 2) continue;
    let node = -1,
      nodeDist = JUNCTION_NODE_M;
    g.forEach((v, i) => {
      const d = metresBetween(at, v);
      if (d <= nodeDist) {
        nodeDist = d;
        node = i;
      }
    });
    if (node < 0) continue;
    for (const step of [1, -1]) {
      let j = node + step;
      while (
        j + step >= 0 &&
        j + step < g.length &&
        metresBetween(g[node], g[j]) < JUNCTION_ARM_M
      )
        j += step;
      if (j < 0 || j >= g.length) continue;
      if (metresBetween(g[node], g[j]) < 3) continue;
      add(bearingOf(g[node], g[j]));
    }
  }
  return out;
}
async function roadbookJunctions(request, origin) {
  const { points, error } = await readPoints(request, origin);
  if (error) return error;
  const near = points
    .map(
      ([lat, lon]) =>
        `way(around:${JUNCTION_NODE_M + 4},${lat},${lon})["highway"~"^(${JUNCTION_WAYS})$"];`,
    )
    .join("");
  const { data, failure } = await askOverpass(
    `[out:json][timeout:20];(${near});out tags geom;`,
  );
  if (!data)
    return json(
      502,
      { error: { message: `Overpass failed. ${failure}` } },
      origin,
    );
  const junctions = points.map(([lat, lon]) => {
    const found = junctionBranches(data.elements, { lat, lon });
    return found.length ? found : null;
  });
  return json(200, { junctions }, origin);
}

// Fuel stations in the map box { south, west, north, east }. The box is grown
// outwards to a 0.05° grid (about 5 km) so everyone looking at the same area
// asks the same question and shares one cached answer; the app only ever gets
// a bigger box than it asked for. Same query as overpassFuelQuery in the app.
const FUEL_GRID_DEG = 0.05,
  FUEL_MAX_LAT_DEG = 1.5,
  FUEL_MAX_LON_DEG = 3;
async function fuelStations(request, origin) {
  const raw = await request.text();
  let box;
  try {
    box = JSON.parse(raw);
  } catch {}
  const { south, west, north, east } = box ?? {};
  const ok =
    raw.length <= MAX_BODY_BYTES &&
    [south, west, north, east].every(Number.isFinite) &&
    Math.abs(south) <= 90 &&
    Math.abs(north) <= 90 &&
    Math.abs(west) <= 180 &&
    Math.abs(east) <= 180 &&
    north > south &&
    east > west &&
    north - south <= FUEL_MAX_LAT_DEG &&
    east - west <= FUEL_MAX_LON_DEG;
  if (!ok)
    return json(
      400,
      { error: { message: "Provide a map box { south, west, north, east }." } },
      origin,
    );
  const down = (v) => Math.floor(v / FUEL_GRID_DEG) * FUEL_GRID_DEG,
    up = (v) => Math.ceil(v / FUEL_GRID_DEG) * FUEL_GRID_DEG;
  const b = [down(south), down(west), up(north), up(east)]
    .map((v) => +v.toFixed(5))
    .join(",");
  const abc = `["amenity"="fuel"][~"^(name|brand|operator)$"~"(^|[^a-z0-9])(abc|seo|neste|st[ ._-]?1|teboil|gulf)([^a-z0-9]|$)",i]`;
  const query = `[out:json][timeout:25];(nwr["amenity"="fuel"]["fuel:octane_95"="yes"]["fuel:octane_98"="yes"]["fuel:diesel"="yes"](${b});nwr${abc}["fuel:octane_95"!="no"](${b});nwr${abc}["fuel:octane_98"!="no"](${b}););out center tags 600;`;
  const { data, failure } = await askOverpass(query);
  if (!data)
    return json(
      502,
      { error: { message: `Overpass failed. ${failure}` } },
      origin,
    );
  return json(200, { elements: data.elements || [] }, origin);
}

async function speedCameras(request, origin) {
  const { points, body, error } = await readPoints(request, origin);
  if (error) return error;
  const radius = Math.min(
    5000,
    Math.max(40, Math.round(Number(body?.radius) || 40)),
  );
  const wide = snapSearch(points, radius, 0.01);
  const near = `(around:${Math.min(5000, wide.radius)},${linePoints(wide.points)})`;
  const query = `[out:json][timeout:25];(node["highway"="speed_camera"]${near};node["enforcement"="maxspeed"]${near};);out;`;
  const { data, failure } = await askOverpass(query);
  if (!data)
    return json(
      502,
      { error: { message: `Overpass failed. ${failure}` } },
      origin,
    );
  const seen = new Set();
  const cameras = (data.elements || [])
    .filter(
      (e) =>
        e.type === "node" &&
        Number.isFinite(e.lat) &&
        Number.isFinite(e.lon) &&
        !seen.has(e.id) &&
        seen.add(e.id),
    )
    .map((e) => ({
      id: e.id,
      lat: +e.lat.toFixed(5),
      lon: +e.lon.toFixed(5),
      maxspeed: e.tags?.maxspeed ? String(e.tags.maxspeed).slice(0, 20) : "",
      direction: cameraDirection(e.tags),
    }));
  return json(200, { radius, cameras }, origin);
}

// ---- Group ride -------------------------------------------------------------
// One Durable Object (GroupRoom) per group id keeps each rider's latest
// position: { rider, nick, group, lat, lon, ts }. Riders connect over a
// WebSocket to /group/<id>/ws?rider=<uuid>&nick=<name>. On connecting a rider
// is pushed every other rider of the group, after that every position update.
// Needs the Durable Object binding GROUPS (see wrangler.jsonc).
// Letters and digits of any alphabet (ä, ö, å, ...) and hyphens, 3-32
// characters. The group name travels percent-encoded (UTF-8) in the URL path.
export const GROUP_ID_RE = /^[\p{L}\p{N}][\p{L}\p{N}\p{M}-]{2,31}$/u;
// "s%C3%A4%C3%A4" -> "sää" in canonical form (NFC, lower case); "" if the
// segment is not valid UTF-8 or not a valid group name.
export function groupFromSegment(segment) {
  let id;
  try {
    id = decodeURIComponent(String(segment ?? "")).normalize("NFC");
  } catch {
    return "";
  }
  id = id.toLowerCase();
  return GROUP_ID_RE.test(id) ? id : "";
}
const RIDER_ID_RE = /^[A-Za-z0-9-]{8,64}$/;
export const GROUP_MAX_RIDERS = 30;
export const GROUP_STALE_MS = 30 * 60 * 1000; // dropped after 30 min of silence
const GROUP_MAX_MESSAGE = 300;
// A rider whose connection is gone is removed after this, unless it comes
// back (a tunnel, a bad cell); closing the app or pressing Leave is faster.
export const GROUP_LEAVE_GRACE_MS = 20 * 1000;
const open = (ws) => ws.readyState !== 2 && ws.readyState !== 3;

export function cleanNick(s) {
  const nick = String(s ?? "")
    .normalize("NFC")
    .replace(/[\u0000-\u001f<>&"']/g, "")
    .trim();
  return Array.from(nick).slice(0, 20).join("");
}

// The riders of one group, in memory.
export class GroupStore {
  constructor(records = []) {
    this.riders = new Map(records.map((r) => [r.rider, r]));
  }
  // Returns the stored record, or null when the position is not valid or the
  // group is full.
  update({ rider, nick, group, lat, lon }, now = Date.now()) {
    if (
      !Number.isFinite(lat) ||
      !Number.isFinite(lon) ||
      Math.abs(lat) > 90 ||
      Math.abs(lon) > 180
    )
      return null;
    if (!this.riders.has(rider) && this.riders.size >= GROUP_MAX_RIDERS)
      return null;
    const rec = {
      rider,
      nick,
      group,
      lat: +lat.toFixed(6),
      lon: +lon.toFixed(6),
      ts: now,
    };
    this.riders.set(rider, rec);
    return rec;
  }
  remove(rider) {
    return this.riders.delete(rider);
  }
  // Riders that have been silent too long; they are removed and returned.
  prune(now = Date.now()) {
    const gone = [];
    for (const [id, r] of this.riders)
      if (now - r.ts > GROUP_STALE_MS) {
        this.riders.delete(id);
        gone.push(id);
      }
    return gone;
  }
  snapshot(exceptRider) {
    return [...this.riders.values()].filter((r) => r.rider !== exceptRider);
  }
}

// ---- Group ride intercom -----------------------------------------------------
// Voice frames arrive as binary WebSocket messages: [0x01] + a frame the app
// has encrypted (16 kHz mono, 40 ms of mu-law, sealed with AES-GCM using a key
// made from the group name, js/voice-crypto.js). The server cannot read it. It
// is sent on as [0x02] + 8 bytes of the speaker's rider id + the same bytes to
// every OTHER rider of the group who has the intercom on. The source never gets
// its own voice back. Levelling the volume is done by the listener's app.
export const VOICE_TO_SERVER = 1,
  VOICE_FROM_SERVER = 2,
  VOICE_TAG_LEN = 8,
  VOICE_FRAME = 640,
  VOICE_FRAME_MS = 40,
  VOICE_MAX_FRAMES_PER_S = 40; // 25 are normal; extra is abuse or a bug

const MU_BIAS = 0x84;
export function linearToMu(sample) {
  let s = Math.max(-32768, Math.min(32767, Math.round(sample)));
  const sign = s < 0 ? 0x80 : 0;
  if (sign) s = -s;
  if (s > 32635) s = 32635;
  s += MU_BIAS;
  let exp = 7;
  for (let mask = 0x4000; (s & mask) === 0 && exp > 0; mask >>= 1) exp--;
  return ~(sign | (exp << 4) | ((s >> (exp + 3)) & 0x0f)) & 0xff;
}
export function muToLinear(byte) {
  const u = ~byte & 0xff,
    s = ((((u & 0x0f) << 3) + MU_BIAS) << ((u >> 4) & 7)) - MU_BIAS;
  return u & 0x80 ? -s : s;
}

export class GroupRoom {
  constructor(state) {
    this.state = state;
    this.store = new GroupStore();
    this.voiceRate = new Map(); // rider -> { second, frames }
    state.blockConcurrencyWhile(async () => {
      const saved = await state.storage.list({ prefix: "r:" });
      this.store = new GroupStore([...saved.values()]);
      this.store.prune();
    });
  }
  async fetch(request) {
    if (request.headers.get("Upgrade") !== "websocket")
      return new Response("Expected a WebSocket", { status: 426 });
    const url = new URL(request.url);
    const group = groupFromSegment(url.pathname.split("/")[2]);
    const rider = url.searchParams.get("rider") || "";
    const nick = cleanNick(url.searchParams.get("nick"));
    if (!group || !RIDER_ID_RE.test(rider) || !nick)
      return new Response("Bad request", { status: 400 });
    const [client, server] = Object.values(new WebSocketPair());
    this.state.acceptWebSocket(server);
    server.serializeAttachment({ rider, nick, group, voice: false });
    await this.state.storage.delete(`d:${rider}`); // back within the grace time
    for (const id of this.store.prune()) await this.#forget(id);
    server.send(
      JSON.stringify({ t: "snapshot", riders: this.store.snapshot(rider) }),
    );
    return new Response(null, { status: 101, webSocket: client });
  }
  async webSocketMessage(ws, message) {
    if (message instanceof ArrayBuffer) return this.#voice(ws, message);
    if (typeof message !== "string" || message.length > GROUP_MAX_MESSAGE)
      return;
    let msg;
    try {
      msg = JSON.parse(message);
    } catch {
      return;
    }
    const who = ws.deserializeAttachment();
    if (!who) return;
    if (msg.t === "pos") {
      const rec = this.store.update({
        ...who,
        lat: Number(msg.lat),
        lon: Number(msg.lon),
      });
      if (!rec) return;
      await this.state.storage.put(`r:${who.rider}`, rec);
      this.#broadcast({ t: "pos", ...rec }, who.rider);
      for (const id of this.store.prune()) await this.#forget(id);
    } else if (msg.t === "voice") {
      // The intercom is on for this rider: voice is accepted from and sent to
      // them. Off again: neither.
      ws.serializeAttachment({ ...who, voice: msg.on === true });
    } else if (msg.t === "bye") {
      await this.#forget(who.rider);
    }
  }
  // One voice frame from a rider: level it and pass it on to the others.
  #voice(ws, buffer) {
    const who = ws.deserializeAttachment(),
      data = new Uint8Array(buffer);
    if (
      !who?.voice ||
      data[0] !== VOICE_TO_SERVER ||
      data.length < 41 ||
      data.length > 1 + VOICE_FRAME * 2
    )
      return;
    const now = Date.now(),
      second = Math.floor(now / 1000),
      rate = this.voiceRate.get(who.rider);
    if (rate?.second === second) {
      if (++rate.frames > VOICE_MAX_FRAMES_PER_S) return;
    } else this.voiceRate.set(who.rider, { second, frames: 1 });
    // The voice is encrypted between the riders: pass it on untouched.
    const voice = data.subarray(1),
      out = new Uint8Array(1 + VOICE_TAG_LEN + voice.length);
    out[0] = VOICE_FROM_SERVER;
    for (let i = 0; i < VOICE_TAG_LEN; i++)
      out[1 + i] = who.rider.charCodeAt(i);
    out.set(voice, 1 + VOICE_TAG_LEN);
    for (const other of this.state.getWebSockets()) {
      const to = other.deserializeAttachment();
      // never back to the speaker (any of the speaker's connections)
      if (!to?.voice || to.rider === who.rider || !open(other)) continue;
      try {
        other.send(out.buffer);
      } catch {}
    }
  }
  webSocketClose(ws, code) {
    try {
      ws.close(code || 1000);
    } catch {}
    return this.#dropped(ws);
  }
  webSocketError(ws) {
    return this.#dropped(ws);
  }
  // The app was closed or lost its connection: the rider leaves the group
  // after a short grace time, unless it connects again by then.
  async #dropped(ws) {
    const who = ws.deserializeAttachment();
    if (!who || this.#connected(who.rider, ws)) return;
    const due = Date.now() + GROUP_LEAVE_GRACE_MS;
    await this.state.storage.put(`d:${who.rider}`, due);
    await this.state.storage.setAlarm(due);
  }
  #connected(rider, except) {
    return this.state
      .getWebSockets()
      .some(
        (w) =>
          w !== except && open(w) && w.deserializeAttachment()?.rider === rider,
      );
  }
  async alarm() {
    const now = Date.now();
    let next = 0;
    for (const [key, due] of await this.state.storage.list({ prefix: "d:" })) {
      const rider = key.slice(2);
      if (this.#connected(rider)) {
        await this.state.storage.delete(key);
      } else if (due <= now) {
        await this.state.storage.delete(key);
        await this.#forget(rider);
      } else next = next ? Math.min(next, due) : due;
    }
    if (next) await this.state.storage.setAlarm(next);
  }
  async #forget(rider) {
    this.store.remove(rider);
    this.voiceRate.delete(rider);
    await this.state.storage.delete(`r:${rider}`);
    this.#broadcast({ t: "left", rider }, rider);
  }
  #broadcast(msg, exceptRider) {
    const text = JSON.stringify(msg);
    for (const ws of this.state.getWebSockets()) {
      if (ws.deserializeAttachment()?.rider === exceptRider) continue;
      try {
        ws.send(text);
      } catch {}
    }
  }
}

const GROUP_PATH = /^\/group\/([^/]+)\/ws$/;
function groupRide(request, env, url, origin) {
  const m = GROUP_PATH.exec(url.pathname);
  const group = m ? groupFromSegment(m[1]) : "";
  if (!group) return json(400, { error: { message: "Bad group." } }, origin);
  if (!env.GROUPS)
    return json(
      503,
      { error: { message: "Group rides are not set up." } },
      origin,
    );
  if (request.headers.get("Upgrade") !== "websocket")
    return json(426, { error: { message: "Expected a WebSocket." } }, origin);
  return env.GROUPS.get(env.GROUPS.idFromName(group)).fetch(request);
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    const allowed = (env.ALLOWED_ORIGINS || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (!allowed.includes(origin))
      return new Response("Forbidden", { status: 403 });

    if (request.method === "OPTIONS")
      return new Response(null, { status: 204, headers: corsHeaders(origin) });

    const url = new URL(request.url);

    const tile = request.method === "GET" && TILE_PATH.exec(url.pathname);
    if (tile) return nlsTile(tile, env, origin);

    const road = request.method === "GET" && ROADDATA_PATH.exec(url.pathname);
    if (road) return roadData(road, env, origin);

    if (env.RATE_LIMITER) {
      const key = request.headers.get("CF-Connecting-IP") || "anon";
      const { success } = await env.RATE_LIMITER.limit({ key });
      if (!success)
        return json(429, { error: { message: "Too many requests." } }, origin);
    }

    if (request.method === "GET" && url.pathname.startsWith("/group/"))
      return groupRide(request, env, url, origin);

    if (request.method === "POST" && url.pathname === "/maxspeed")
      return maxSpeed(request, origin);
    if (request.method === "POST" && url.pathname === "/cameras")
      return speedCameras(request, origin);
    if (request.method === "POST" && url.pathname === "/fuel")
      return fuelStations(request, origin);
    if (request.method === "POST" && url.pathname === "/lanes")
      return turnLanes(request, origin);
    if (request.method === "POST" && url.pathname === "/junctions")
      return roadbookJunctions(request, origin);
    if (request.method === "GET" && url.pathname === "/traffic")
      return trafficMessages(url, origin);

    if (
      request.method === "POST" &&
      url.pathname === "/v2/directions/driving-car/geojson"
    ) {
      const raw = await request.text();
      if (raw.length > MAX_BODY_BYTES)
        return json(413, { error: { message: "Request too large." } }, origin);
      let body;
      try {
        body = JSON.parse(raw);
      } catch {
        return json(400, { error: { message: "Invalid JSON." } }, origin);
      }
      const n = Array.isArray(body.coordinates) ? body.coordinates.length : 0;
      if (n < 2 || n > MAX_WAYPOINTS)
        return json(
          400,
          { error: { message: `Need 2 to ${MAX_WAYPOINTS} coordinates.` } },
          origin,
        );
      const upstream = await fetch(`${ORS}${url.pathname}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/geo+json, application/json",
          Authorization: env.ORS_API_KEY,
        },
        body: JSON.stringify(body),
      });
      return new Response(upstream.body, {
        status: upstream.status,
        headers: {
          "Content-Type":
            upstream.headers.get("Content-Type") || "application/json",
          ...corsHeaders(origin),
        },
      });
    }

    if (
      request.method === "GET" &&
      (url.pathname === "/geocode/autocomplete" ||
        url.pathname === "/geocode/search")
    ) {
      const target = new URL(
        `${PELIAS}${url.pathname.replace(/^\/geocode/, "")}`,
      );
      for (const name of GEOCODE_PARAMS)
        if (url.searchParams.has(name))
          target.searchParams.set(name, url.searchParams.get(name));
      target.searchParams.set("api_key", env.ORS_API_KEY);
      const upstream = await fetch(target, {
        headers: { Accept: "application/geo+json, application/json" },
      });
      return new Response(upstream.body, {
        status: upstream.status,
        headers: {
          "Content-Type":
            upstream.headers.get("Content-Type") || "application/json",
          ...corsHeaders(origin),
        },
      });
    }

    return json(404, { error: { message: "Not found." } }, origin);
  },
};
