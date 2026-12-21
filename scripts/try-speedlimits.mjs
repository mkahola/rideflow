#!/usr/bin/env node
// Try the speed limit lookup on a real road, outside the app.
//
//   node scripts/try-speedlimits.mjs                    # Kehä III (Kt 50), west to east
//   node scripts/try-speedlimits.mjs --reverse          # east to west
//   node scripts/try-speedlimits.mjs --route my.geojson # any GeoJSON LineString / ORS route
//   node scripts/try-speedlimits.mjs --direct           # skip the Worker, ask Overpass directly
//   node scripts/try-speedlimits.mjs --speed 100        # ride speed (km/h) for the speed camera warnings
//   node scripts/try-speedlimits.mjs --no-cameras       # speed limits only
//
// It also finds the fixed speed cameras (OpenStreetMap) along the route and
// replays a ride past them, printing every warning the app would give: 200 m
// before each camera and again at it, with the voice prompt text.
//
// It does what the app does (js/nav-core.js: speedQueryChunks -> /maxspeed ->
// matchSpeedLimits) and prints where the limit changes and how much of the road
// has a limit at all. It also writes <out>/limits.geojson and <out>/limits.html
// (open it in a browser to see the road coloured by limit). Needs internet.
// Options: --proxy URL (default your Worker)  --origin URL (must be in the
// Worker's ALLOWED_ORIGINS, default http://localhost:8080)  --out DIR
// --min-coverage 0.8 (exit code 1 when less of the road has a known limit).
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import {
  buildCumulative,
  cameraAlerts,
  camerasFromOverpass,
  matchSpeedLimits,
  navPrompt,
  overpassCameraQuery,
  parseMaxspeed,
  placeCamerasOnRoute,
  speedLimitAt,
  overpassSpeedQuery,
  speedQueryChunks,
  waysFromOverpass,
} from "../js/nav-core.js";
import {
  chainRoad,
  limitsGeoJSON,
  limitsHtml,
  summarizeLimits,
} from "./lib/speedlimit-report.mjs";

const OVERPASS = [
  "https://overpass-api.de/api/interpreter",
  "https://overpass.kumi.systems/api/interpreter",
  "https://overpass.private.coffee/api/interpreter",
  "https://overpass.openstreetmap.fr/api/interpreter",
  "https://maps.mail.ru/osm/tools/overpass/api/interpreter",
];
// Kantatie 50 is Kehä III, from Vuosaari to Kauklahti.
const KEHA3_QUERY =
  '[out:json][timeout:90];way["highway"]["ref"~"(^|;)50(;|$)"](60.10,24.50,60.40,25.30);out body geom;';

function parseArgs(argv) {
  const a = {
    proxy: "https://ors-proxy.mika-kahola.workers.dev",
    origin: "http://localhost:8080",
    out: "speedlimit-out",
    minCoverage: 0,
    speed: 80,
    cameras: true,
  };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === "--reverse") a.reverse = true;
    else if (k === "--direct") a.direct = true;
    else if (k === "--route") a.route = argv[++i];
    else if (k === "--proxy") a.proxy = argv[++i];
    else if (k === "--origin") a.origin = argv[++i];
    else if (k === "--out") a.out = argv[++i];
    else if (k === "--min-coverage") a.minCoverage = Number(argv[++i]);
    else if (k === "--speed") a.speed = Number(argv[++i]);
    else if (k === "--no-cameras") a.cameras = false;
    else throw new Error(`Unknown option ${k}`);
  }
  return a;
}

// Overpass refuses clients without a proper User-Agent (overpass-api.de answers
// 406 to Node's default one), and rate limits (429) or times out (504) when it
// is busy: so identify ourselves and go through the servers a few rounds,
// waiting a little between rounds.
const HEADERS = {
  "Content-Type": "application/x-www-form-urlencoded",
  Accept: "application/json",
  "User-Agent":
    "rideflow-try-speedlimits/1.0 (https://github.com/mkahola/rideflow)",
};
const RETRY_STATUS = new Set([429, 502, 503, 504]);

async function overpass(
  query,
  fetchFn,
  {
    rounds = 3,
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
    log = () => {},
  } = {},
) {
  let problems = [];
  for (let round = 0; round < rounds; round++) {
    problems = [];
    let busy = false;
    for (const endpoint of OVERPASS) {
      const host = new URL(endpoint).host;
      try {
        const res = await fetchFn(endpoint, {
          method: "POST",
          headers: HEADERS,
          body: `data=${encodeURIComponent(query)}`,
        });
        const text = await res.text();
        if (!res.ok) {
          problems.push(`${host} answered ${res.status}`);
          if (RETRY_STATUS.has(res.status)) busy = true;
          continue;
        }
        let data;
        try {
          data = JSON.parse(text);
        } catch {
          const remark = /<remark>([\s\S]*?)<\/remark>/.exec(text)?.[1];
          problems.push(
            `${host} sent invalid data: ${(remark ?? text)
              .replace(/<[^>]*>/g, " ")
              .replace(/\s+/g, " ")
              .trim()
              .slice(0, 120)}`,
          );
          busy = true;
          continue;
        }
        if (data.remark && !(data.elements || []).length) {
          problems.push(`${host}: ${data.remark}`);
          busy = true;
          continue;
        }
        return data;
      } catch (err) {
        problems.push(`${host}: ${err.message}`);
      }
    }
    if (!busy || round === rounds - 1) break;
    const wait = 5000 * (round + 1);
    log(
      `  Overpass is busy (${problems.join(" | ")}); trying again in ${wait / 1000} s…`,
    );
    await sleep(wait);
  }
  throw new Error(`Overpass failed. ${problems.join(" | ")}`);
}

async function speedWays(points, args, fetchFn, log, ctx) {
  if (!args.direct) {
    try {
      const res = await fetchFn(`${args.proxy}/maxspeed`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: args.origin,
          "User-Agent": HEADERS["User-Agent"],
        },
        body: JSON.stringify({ points }),
      });
      if (res.ok) return (await res.json()).ways || [];
      const body = await res.json().catch(() => null);
      log(
        `  Worker: ${body?.error?.message || "HTTP " + res.status} (asking Overpass directly)`,
      );
    } catch (err) {
      log(`  Worker: ${err.message} (asking Overpass directly)`);
    }
  }
  return waysFromOverpass(
    await overpass(overpassSpeedQuery(points), fetchFn, ctx),
  );
}

// Speed cameras near one part of the route: the Worker first, then Overpass.
async function cameraNodes(points, args, fetchFn, log, ctx) {
  if (!args.direct) {
    try {
      const res = await fetchFn(`${args.proxy}/cameras`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: args.origin,
          "User-Agent": HEADERS["User-Agent"],
        },
        body: JSON.stringify({ points }),
      });
      if (res.ok)
        return ((await res.json()).cameras || []).map((c) => ({
          id: c.id,
          lat: c.lat,
          lon: c.lon,
          limit: parseMaxspeed(c.maxspeed) || 0,
        }));
      const body = await res.json().catch(() => null);
      log(
        `  Worker /cameras: ${body?.error?.message || "HTTP " + res.status} (asking Overpass directly)`,
      );
    } catch (err) {
      log(`  Worker /cameras: ${err.message} (asking Overpass directly)`);
    }
  }
  return camerasFromOverpass(
    await overpass(overpassCameraQuery(points), fetchFn, ctx),
  );
}

// Replays a ride along the route and returns every warning the app would give.
export function rideWarnings(placed, total, speedKmh, lang = "en") {
  const out = [],
    fired = new Map();
  for (let along = 0; along <= total; along += 2) {
    const { events } = cameraAlerts(placed, along, fired);
    for (const e of events)
      out.push({
        along,
        cameraAlong: e.camera.along,
        step: e.step,
        seconds: along / (speedKmh / 3.6),
        speech: navPrompt("cameraSpeech", lang, e.step, e.camera.limit),
      });
  }
  return out;
}

async function loadRoute(args, fetchFn, log, ctx) {
  if (args.route) {
    const json = JSON.parse(await readFile(args.route, "utf8"));
    const geom =
      json.type === "FeatureCollection"
        ? json.features[0].geometry
        : json.type === "Feature"
          ? json.geometry
          : json;
    if (geom?.type !== "LineString")
      throw new Error("The route file needs a LineString.");
    return { name: args.route, coords: geom.coordinates };
  }
  log("Fetching Kehä III (Kt 50) from OpenStreetMap…");
  const data = await overpass(KEHA3_QUERY, fetchFn, ctx);
  const ways = (data.elements || []).filter((e) => e.type === "way");
  log(`  ${ways.length} road pieces`);
  const coords = chainRoad(ways);
  if (coords.length < 2)
    throw new Error("Could not chain Kehä III from the OSM data.");
  return { name: "Kehä III (Kt 50)", coords };
}

export async function run(argv, io = {}) {
  const fetchFn = io.fetch ?? globalThis.fetch,
    log = io.log ?? console.log,
    write = io.writeFile ?? writeFile,
    makeDir = io.mkdir ?? mkdir,
    args = parseArgs(argv),
    ctx = { log, sleep: io.sleep };

  const route = await loadRoute(args, fetchFn, log, ctx);
  let coords = route.coords;
  if (args.reverse) coords = [...coords].reverse();
  const cumulative = buildCumulative(coords),
    total = cumulative[cumulative.length - 1];
  log(
    `${route.name}: ${(total / 1000).toFixed(1)} km, ${coords.length} points`,
  );

  const chunks = speedQueryChunks(coords, cumulative);
  log(
    `Looking up speed limits in ${chunks.length} parts via ${args.direct ? "Overpass" : "the Worker"}…`,
  );
  const ways = [];
  let failedParts = 0;
  for (let i = 0; i < chunks.length; i++) {
    try {
      ways.push(...(await speedWays(chunks[i], args, fetchFn, log, ctx)));
    } catch (err) {
      failedParts++;
      log(`  part ${i + 1}/${chunks.length} failed: ${err.message}`);
    }
    if ((i + 1) % 5 === 0 || i + 1 === chunks.length)
      log(
        `  ${i + 1}/${chunks.length} parts, ${ways.length} tagged roads so far`,
      );
    if (io.pauseMs !== 0)
      await new Promise((r) => setTimeout(r, io.pauseMs ?? 300));
  }

  const limits = matchSpeedLimits(coords, cumulative, ways),
    summary = summarizeLimits(limits, total);
  log("\nSpeed limit along the route (km from the start):");
  for (const r of summary.runs)
    log(
      `  ${(r.from / 1000).toFixed(1).padStart(6)} – ${(r.to / 1000).toFixed(1).padStart(6)}  ${r.kmh ? String(r.kmh).padStart(3) + " km/h" : "  unknown"}`,
    );
  log("\nTotals:");
  for (const [kmh, m] of Object.entries(summary.perLimit).sort(
    (a, b) => b[1] - a[1],
  ))
    log(
      `  ${kmh === "0" ? "unknown" : kmh + " km/h"}: ${(m / 1000).toFixed(1)} km`,
    );
  log(`  limit changes: ${summary.changes}`);
  log(
    `  coverage: ${(summary.coverage * 100).toFixed(0)} % of the route has a known limit`,
  );
  if (summary.gaps.length)
    log(
      `  gaps of 200 m or more: ${summary.gaps.map((g) => `${(g.from / 1000).toFixed(1)}–${(g.to / 1000).toFixed(1)} km`).join(", ")}`,
    );
  if (failedParts)
    log(`  ${failedParts} of ${chunks.length} parts could not be fetched`);

  // ---- speed cameras ----
  let placed = [],
    warnings = [],
    cameraFailures = 0;
  if (args.cameras) {
    log(`\nLooking up speed cameras in ${chunks.length} parts…`);
    const found = new Map();
    for (let i = 0; i < chunks.length; i++) {
      try {
        for (const c of await cameraNodes(chunks[i], args, fetchFn, log, ctx))
          found.set(c.id, c);
      } catch (err) {
        cameraFailures++;
        log(`  part ${i + 1}/${chunks.length} failed: ${err.message}`);
      }
      if (io.pauseMs !== 0)
        await new Promise((r) => setTimeout(r, io.pauseMs ?? 300));
    }
    placed = placeCamerasOnRoute(coords, cumulative, [...found.values()]);
    log(
      `Speed cameras on the route: ${placed.length} (${found.size} found near it)`,
    );
    for (const c of placed) {
      const road = speedLimitAt(limits, c.along);
      log(
        `  km ${(c.along / 1000).toFixed(2).padStart(6)}  ${c.lat.toFixed(5)}, ${c.lon.toFixed(5)}  camera limit ${c.limit || "–"}  road limit ${road || "–"}  ${c.dist.toFixed(0)} m off the line`,
      );
    }
    warnings = rideWarnings(placed, total, args.speed);
    if (placed.length) {
      log(`\nRide at ${args.speed} km/h, warnings the app gives:`);
      for (const w of warnings)
        log(
          `  km ${(w.along / 1000).toFixed(2).padStart(6)}  ${String(w.step).padStart(3)} m  "${w.speech}"`,
        );
      const expected = placed.length * 4;
      if (warnings.length !== expected)
        log(
          `  (${warnings.length} of ${expected} warnings: cameras closer than 200 m to the start give fewer)`,
        );
    }
  }

  const geojson = limitsGeoJSON(coords, limits);
  await makeDir(args.out, { recursive: true });
  await write(`${args.out}/limits.geojson`, JSON.stringify(geojson));
  await write(
    `${args.out}/limits.html`,
    limitsHtml(geojson, route.name, placed),
  );
  log(
    `\nWrote ${args.out}/limits.html (open it in a browser) and limits.geojson`,
  );

  const ok =
    summary.coverage >= args.minCoverage && failedParts < chunks.length;
  if (!ok)
    log("\nResult: FAIL (coverage below --min-coverage, or every part failed)");
  return {
    summary,
    ok,
    failedParts,
    chunks: chunks.length,
    cameras: placed,
    warnings,
    cameraFailures,
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  run(process.argv.slice(2))
    .then((r) => process.exit(r.ok ? 0 : 1))
    .catch((err) => {
      console.error(`\nError: ${err.message}`);
      process.exit(2);
    });
}
