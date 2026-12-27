#!/usr/bin/env node
// Precomputes the speed limits and speed cameras of Finland as static files
// (see js/roaddata.js). Run monthly by .github/workflows/road-data.yml.
//
//   node scripts/build-road-data.mjs --out road-data
//   node scripts/build-road-data.mjs --out /tmp/rd --cells 300_55,300_56   # a few cells to try it
//   node scripts/build-road-data.mjs --overpass https://my.overpass/api/interpreter
//
// Options: --out DIR (default road-data), --cells ID,ID (default: all of
// Finland, about 700), --overpass URL[,URL] (default the public servers),
// --delay MS between requests (default 1000), --date YYYY-MM-DD (the season
// to resolve; default today).
import { buildRoadData } from "./lib/roaddata-build.mjs";

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};
const endpoints = opt(
  "overpass",
//  "https://overpass-api.de/api/interpreter,https://overpass.kumi.systems/api/interpreter",
  "https://overpass-api.de/api/interpreter,https://overpass.private.coffee/api/interpreter",
"
).split(",");
const date = opt("date") ? new Date(`${opt("date")}T03:00:00Z`) : new Date();
const only = opt("cells")?.split(",");

try {
  const m = await buildRoadData({
    out: opt("out", "road-data"),
    date,
    endpoints,
    delayMs: Number(opt("delay", 1000)),
    ...(only ? { cells: only } : {}),
    log: (line) => console.log(line),
  });
  const bytes = Object.values(m.cells).reduce((s, c) => s + c.bytes, 0);
  console.log(
    `Done: ${m.covered.length} cells covered, ${Object.keys(m.cells).length} with data, ${(bytes / 1e6).toFixed(1)} MB`,
  );
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
