// Reference Cloudflare Worker for RIDEFLOW (UNTESTED: review before deploying).
//
// The app calls three endpoints on this Worker:
//   POST /v2/directions/driving-car/geojson
//   GET  /geocode/autocomplete
//   GET  /geocode/search
//
// What it adds over a plain pass-through:
//   - Only the configured origins may call it (ALLOWED_ORIGINS, comma separated).
//   - Only those three paths and only whitelisted query parameters are forwarded.
//   - Directions bodies are size- and waypoint-limited.
//   - Optional rate limiting through a Workers Rate Limiting binding named
//     RATE_LIMITER (see Cloudflare's docs for the wrangler configuration).
//
// Secrets / vars:  ORS_API_KEY (secret), ALLOWED_ORIGINS (var)
//   e.g. ALLOWED_ORIGINS = "https://your-user.github.io,http://localhost:8080"
//
// Note: the Origin header is set by browsers and can be forged by other
// clients, so this stops casual reuse of your key from other websites, not a
// determined abuser. Pair it with the rate limit and ORS quota alerts.

const ORS = "https://api.openrouteservice.org";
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

    if (env.RATE_LIMITER) {
      const key = request.headers.get("CF-Connecting-IP") || "anon";
      const { success } = await env.RATE_LIMITER.limit({ key });
      if (!success)
        return json(429, { error: { message: "Too many requests." } }, origin);
    }

    const url = new URL(request.url);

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
      const target = new URL(`${ORS}${url.pathname}`);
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
