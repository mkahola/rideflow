#!/usr/bin/env node
// Puts the shares made by build-road-data.mjs --part I/N together:
//   node scripts/merge-road-data.mjs --in shards/a,shards/b,... --out road-data
// Fails unless every share is present once and all cells of Finland are covered.
import { readdir } from "node:fs/promises";
import path from "node:path";
import { mergeRoadData } from "./lib/roaddata-build.mjs";

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};
try {
  // --in a,b,c or --dir D (every folder inside D is a share)
  let inputs = opt("in")?.split(",");
  if (!inputs) {
    const dir = opt("dir", "shards");
    inputs = (await readdir(dir, { withFileTypes: true }))
      .filter((e) => e.isDirectory())
      .map((e) => path.join(dir, e.name));
  }
  const m = await mergeRoadData({ inputs, out: opt("out", "road-data") });
  const bytes = Object.values(m.cells).reduce((s, c) => s + c.bytes, 0);
  console.log(
    `Merged ${inputs.length} parts: ${m.covered.length} cells covered, ${Object.keys(m.cells).length} with data, ${(bytes / 1e6).toFixed(1)} MB`,
  );
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
