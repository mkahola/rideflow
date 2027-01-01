import test from "node:test";
import assert from "node:assert/strict";
import {
  ICON_DRAWERS,
  fixCanvasRotate,
  iconMarkerFactory,
} from "../js/canvas-icons.js";

const recorder = () => {
  const calls = [];
  return new Proxy(
    { calls },
    {
      get: (t, k) => (k in t ? t[k] : (...a) => calls.push([k, ...a])),
      set: (t, k, v) => (calls.push(["set " + String(k), v]), true),
    },
  );
};

test("a logo is a white rounded square with the picture inside", () => {
  const ctx = recorder(),
    img = { naturalWidth: 68, naturalHeight: 34 };
  ICON_DRAWERS.logo(ctx, { size: 34 }, img);
  const draw = ctx.calls.find((c) => c[0] === "drawImage");
  assert.ok(draw, "the picture is drawn");
  assert.equal(
    draw[2] > -17 && draw[2] + draw[4] <= 17,
    true,
    "inside the box",
  );
  assert.ok(ctx.calls.some((c) => c[0] === "set fillStyle" && c[1] === "#fff"));
});

test("a logo still shows its box while the picture loads", () => {
  const ctx = recorder();
  ICON_DRAWERS.logo(ctx, { size: 34 }, null);
  assert.ok(!ctx.calls.some((c) => c[0] === "drawImage"));
  assert.ok(ctx.calls.some((c) => c[0] === "fill"));
});

test("a traffic dot has its colour and glyph", () => {
  const ctx = recorder();
  ICON_DRAWERS.dot(ctx, { size: 28, color: "#d7263d", glyph: "!" });
  assert.ok(
    ctx.calls.some((c) => c[0] === "set fillStyle" && c[1] === "#d7263d"),
  );
  assert.ok(ctx.calls.some((c) => c[0] === "fillText" && c[1] === "!"));
});

test("fixCanvasRotate hands the map to Renderer.onAdd and redraws icon renderers when the map turns", () => {
  const log = [];
  const L = {
    Canvas: {
      include(o) {
        Object.assign(this.proto, o);
      },
      proto: {},
    },
    Renderer: {
      prototype: {
        onAdd: (map) => log.push(["onAdd", map]),
        onRemove: () => log.push(["onRemove"]),
      },
    },
  };
  fixCanvasRotate(L);
  const r = {
    ...L.Canvas.proto,
    _map: {
      on: (...a) => log.push(["on", a[0]]),
      off: (...a) => log.push(["off", a[0]]),
    },
    options: { icons: true },
    _draw: () => log.push(["draw"]),
    _redraw: () => log.push(["redraw"]),
  };
  r.onAdd();
  assert.deepEqual(log.slice(0, 3), [
    ["onAdd", r._map],
    ["draw"],
    ["on", "rotate"],
  ]);
  r._redrawIcons();
  assert.deepEqual(log.at(-1), ["redraw"]);
  r.onRemove();
  assert.deepEqual(log.slice(-2), [["off", "rotate"], ["onRemove"]]);
  assert.equal(typeof iconMarkerFactory, "function");
});
