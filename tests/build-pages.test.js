import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("Cloudflare Pages build publishes the app and nothing else", () => {
  const out = mkdtempSync(join(tmpdir(), "pages-"));
  try {
    execFileSync("node", ["scripts/build-pages.mjs", out], { stdio: "pipe" });
    for (const f of [
      "rideflow.html",
      "sw.js",
      "manifest.webmanifest",
      "_headers",
      "js/app.js",
      "css/app.css",
      "assets/rideflow-icon-192.png",
    ])
      assert.ok(existsSync(join(out, f)), f);
    for (const f of ["tests", "worker", "scripts", "README.md", "package.json"])
      assert.ok(!existsSync(join(out, f)), `${f} must not be published`);
    assert.match(
      readFileSync(join(out, "_headers"), "utf8"),
      /\/sw\.js\n\s+Cache-Control: no-cache/,
    );
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});
