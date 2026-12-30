import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const css = readFileSync(new URL("../css/app.css", import.meta.url), "utf8");
const html = readFileSync(new URL("../rideflow.html", import.meta.url), "utf8");
const app = readFileSync(new URL("../js/app.js", import.meta.url), "utf8");

test("locate me is hidden while navigating, so the compass takes its place", () => {
  assert.match(css, /body\.navigation-active #locBtn\s*\{[^}]*display:\s*none/);
  // locate me is the first of the stack, the compass sits right under it
  const stack = html.match(/class="loc-compass-stack">([\s\S]*?)<\/div>/)[1];
  assert.ok(stack.indexOf('id="locBtn"') < stack.indexOf('id="compassBtn"'));
  assert.match(css, /\.loc-compass-stack\s*\{[^}]*flex-direction:\s*column/);
});

test("navigation-active is set when navigation starts and removed when it ends", () => {
  assert.match(app, /classList\.add\("navigation-active"\)/);
  assert.match(app, /classList\.remove\("navigation-active"/);
});
