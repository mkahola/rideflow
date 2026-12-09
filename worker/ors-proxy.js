// Reference Cloudflare Worker for RIDEFLOW (UNTESTED: review before deploying).
//
// The app calls three endpoints on this Worker:
//   POST /v2/directions/driving-car/geojson
//   GET  /geocode/autocomplete
//   GET  /geocode/search
//   POST /maxspeed                (speed limits near a route, from OpenStreetMap)
//   POST /cameras                 (fixed speed cameras near a route, OpenStreetMap)
//   GET  /tiles/{z}/{x}/{y}.png   (National Land Survey of Finland map tiles)
//
// What it adds over a plain pass-through:
//   - Only the configured origins may call it (ALLOWED_ORIGINS, comma separated).
//   - Only those three paths and only whitelisted query parameters are forwarded.
//   - Directions bodies are size- and waypoint-limited.
//   - Optional rate limiting through a Workers Rate Limiting binding named
//     RATE_LIMITER (see Cloudflare's docs for the wrangler configuration).
//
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
async function askOverpass(query) {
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

const linePoints = (points) =>
  points.map(([la, lo]) => `${la.toFixed(5)},${lo.toFixed(5)}`).join(",");

// Roads with a maxspeed tag within 25 m of a polyline of points, from the
// public Overpass API. Returns { ways: [{ s: "50", g: [[lat, lon], ...] }] }.
async function maxSpeed(request, origin) {
  const { points, error } = await readPoints(request, origin);
  if (error) return error;
  // Tag filters first, `around` last: Overpass then uses its tag index. (A key
  // regex like [~"maxspeed"~"."] scans everything and times out.)
  const near = `(around:25,${linePoints(points)})`;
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
  return json(200, { ways }, origin);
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
async function speedCameras(request, origin) {
  const { points, body, error } = await readPoints(request, origin);
  if (error) return error;
  const radius = Math.min(
    5000,
    Math.max(40, Math.round(Number(body?.radius) || 40)),
  );
  const near = `(around:${radius},${linePoints(points)})`;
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

    if (env.RATE_LIMITER) {
      const key = request.headers.get("CF-Connecting-IP") || "anon";
      const { success } = await env.RATE_LIMITER.limit({ key });
      if (!success)
        return json(429, { error: { message: "Too many requests." } }, origin);
    }

    if (request.method === "POST" && url.pathname === "/maxspeed")
      return maxSpeed(request, origin);
    if (request.method === "POST" && url.pathname === "/cameras")
      return speedCameras(request, origin);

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
