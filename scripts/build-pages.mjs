// Builds the static site for Cloudflare Pages into dist/ (or the folder given
// as the first argument): only what the app needs, none of the tests, Worker
// or scripts. Fails if a file the service worker caches is missing.
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const out = resolve(process.argv[2] || join(root, "dist"));
const PUBLISH = [
  "index.html",
  "rideflow.html",
  "manifest.webmanifest",
  "sw.js",
  "_headers",
  "css",
  "js",
  "assets",
  "vendor",
];

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
for (const item of PUBLISH)
  cpSync(join(root, item), join(out, item), { recursive: true });

// Every file listed in the service worker's SHELL_FILES must be published.
const sw = readFileSync(join(root, "sw.js"), "utf8");
const shell = /SHELL_FILES = \[([\s\S]*?)\];/.exec(sw)?.[1] ?? "";
const missing = [...shell.matchAll(/"\.\/([^"]+)"/g)]
  .map((m) => m[1])
  .filter((f) => !existsSync(join(out, f)));
if (missing.length) {
  console.error("Missing from the build:", missing.join(", "));
  process.exit(1);
}
console.log(`Built ${out}`);
