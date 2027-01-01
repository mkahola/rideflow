// Map icons drawn on Leaflet's canvas instead of one page element each. Fuel
// stations, cameras and traffic messages number in the hundreds; as DOM
// markers every pan, zoom and rotation makes the browser move each of them,
// as canvas they are drawn in a single pass with everything else.
//
// An icon marker is a CircleMarker (so it has a position, a hit area, click,
// tooltip and popup like any layer) whose drawing is replaced. The map turns
// with leaflet-rotate, and a canvas turns with it, so each icon is turned back
// to stay upright.

const images = new Map(); // src -> { img, ok, waiting }

function loadImage(src, onLoad) {
  let e = images.get(src);
  if (!e) {
    const img = new Image();
    e = { img, ok: false, waiting: new Set() };
    images.set(src, e);
    img.onload = () => {
      e.ok = true;
      for (const f of e.waiting) f();
      e.waiting.clear();
    };
    img.src = src;
  }
  if (e.ok) return e.img;
  if (onLoad) e.waiting.add(onLoad);
  return null;
}

function roundedRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

// `contain`: the image scaled to fit the box, centred.
function drawContained(ctx, img, x, y, w, h) {
  const k = Math.min(w / img.naturalWidth, h / img.naturalHeight) || 1,
    dw = img.naturalWidth * k,
    dh = img.naturalHeight * k;
  ctx.drawImage(img, x + (w - dw) / 2, y + (h - dh) / 2, dw, dh);
}

const SHADOW = "rgba(0, 0, 0, 0.45)";

// The three looks. `o` are the marker's options, (0, 0) is its centre.
export const ICON_DRAWERS = {
  // A logo on a white rounded square (fuel stations).
  logo(ctx, o, img) {
    const s = o.size,
      h = s / 2;
    ctx.shadowColor = SHADOW;
    ctx.shadowBlur = 3;
    ctx.shadowOffsetY = 1;
    roundedRect(ctx, -h, -h, s, s, 7);
    ctx.fillStyle = "#fff";
    ctx.fill();
    ctx.shadowColor = "transparent";
    ctx.lineWidth = 1;
    ctx.strokeStyle = "rgba(0, 0, 0, 0.3)";
    ctx.stroke();
    if (img) drawContained(ctx, img, -h + 1, -h + 1, s - 2, s - 2);
  },
  // A picture with rounded corners (speed cameras).
  picture(ctx, o, img) {
    const s = o.size,
      h = s / 2;
    ctx.shadowColor = SHADOW;
    ctx.shadowBlur = 3;
    ctx.shadowOffsetY = 1;
    roundedRect(ctx, -h, -h, s, s, 5);
    ctx.fillStyle = "rgba(255, 255, 255, 0.01)"; // casts the shadow
    ctx.fill();
    ctx.shadowColor = "transparent";
    if (img) {
      ctx.save();
      roundedRect(ctx, -h, -h, s, s, 5);
      ctx.clip();
      drawContained(ctx, img, -h, -h, s, s);
      ctx.restore();
    }
  },
  // A coloured dot with a glyph (traffic messages).
  dot(ctx, o) {
    const r = o.size / 2;
    ctx.beginPath();
    ctx.arc(0, 0, r - 1, 0, Math.PI * 2);
    ctx.fillStyle = o.color || "#0719b8";
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.strokeStyle = "#fff";
    ctx.stroke();
    ctx.fillStyle = "#fff";
    ctx.font = "700 15px Arial, Helvetica, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(o.glyph || "", 0, 1);
  },
};

// leaflet-rotate wraps Renderer.onAdd and expects the map as its argument, but
// Leaflet's Canvas.onAdd calls it without one, which fails as soon as a canvas
// renderer is added to a rotating map. Passing the map on fixes that. Renderers
// made with `icons: true` also redraw when the map turns, because the icons
// are turned back against it.
let canvasFixed = false;
export function fixCanvasRotate(L) {
  if (canvasFixed) return;
  canvasFixed = true;
  L.Canvas.include({
    onAdd() {
      L.Renderer.prototype.onAdd.call(this, this._map);
      this._draw();
      if (this.options.icons) this._map.on("rotate", this._redrawIcons, this);
    },
    onRemove() {
      this._map?.off("rotate", this._redrawIcons, this);
      L.Renderer.prototype.onRemove.call(this);
    },
    _redrawIcons() {
      this._redrawBounds = null;
      this._redraw();
    },
  });
}

let IconMarker = null;

// Call once with Leaflet and the map. Returns `iconMarker(latlng, options)`;
// options: look ("logo" | "picture" | "dot"), size, src, color, glyph, plus any
// Leaflet path option. The icons get a canvas of their own above the route and
// below the rider and the stop pins.
export function iconMarkerFactory(L, map) {
  fixCanvasRotate(L);
  if (!IconMarker) {
    L.Canvas.include({
      _updateIcon(layer) {
        if (layer._empty()) return;
        const ctx = this._ctx,
          p = layer._point,
          o = layer.options,
          img = o.src ? loadImage(o.src, () => layer.redraw()) : null,
          turn = this._map?._bearingRad || 0;
        ctx.save();
        ctx.translate(p.x, p.y);
        if (turn) ctx.rotate(-turn); // the canvas is turned with the map
        (ICON_DRAWERS[o.look] || ICON_DRAWERS.dot)(ctx, o, img);
        ctx.restore();
      },
    });
    IconMarker = L.CircleMarker.extend({
      options: { bubblingMouseEvents: false, size: 30, look: "dot" },
      initialize(latlng, options) {
        L.CircleMarker.prototype.initialize.call(this, latlng, {
          ...options,
          radius: (options?.size ?? 30) / 2 + 2,
        });
      },
      _updatePath() {
        this._renderer._updateIcon(this);
      },
    });
  }
  // Inside the turning panes so the icons keep their place on the map; above
  // the route (overlay pane) but below the marker pane.
  const pane = map.createPane("iconPane", map._rotatePane || undefined);
  pane.style.zIndex = 450;
  const renderer = L.canvas({ pane: "iconPane", icons: true });
  const make = (latlng, options) =>
    new IconMarker(latlng, { pane: "iconPane", renderer, ...options });
  // A tap that something above the icons took (the route-drag line) is passed
  // on, so an icon under it can still be tapped.
  make.tap = (clientX, clientY) =>
    renderer._onClick?.(new MouseEvent("click", { clientX, clientY }));
  return make;
}
