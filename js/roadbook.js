// Rally roadbook: the route as a list of tulips (one diagram per turn, with the
// distance between them), a trip meter, and the tracking that moves the first
// line on to the next turn. Pure helpers, tested in tests/roadbook.test.js.
// Coordinates are [lon, lat] unless stated otherwise.
import {
  TURN_TYPES,
  angleDiff,
  bearingDegrees,
  haversine,
} from "./nav-core.js";

export const ROADBOOK_KEY = "rideflow.roadbook";
// A turn counts as ridden once the rider is this far past it, on the route.
export const ROADBOOK_PASS_M = 15;
// ...and only while the GPS fix is this close to the route (or 2 x its accuracy).
export const ROADBOOK_ON_ROUTE_M = 40;
const TULIP_SPAN_M = 40; // course before/after the turn used for its angle

function pointAlong(coords, cumulative, meters) {
  const d = Math.max(0, Math.min(meters, cumulative.at(-1) || 0));
  let i = 1;
  while (i < cumulative.length - 1 && cumulative[i] < d) i++;
  const a = coords[i - 1],
    b = coords[i],
    span = cumulative[i] - cumulative[i - 1] || 1,
    f = Math.min(1, Math.max(0, (d - cumulative[i - 1]) / span));
  return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];
}

// How the route enters and leaves the point `meters` along it: compass
// bearings and the signed turn (degrees, + = right). Null on a standstill.
export function turnGeometry(coords, cumulative, meters, span = TULIP_SPAN_M) {
  if (!coords || coords.length < 2) return null;
  const before = pointAlong(coords, cumulative, meters - span),
    at = pointAlong(coords, cumulative, meters),
    after = pointAlong(coords, cumulative, meters + span);
  if (haversine(before, at) < 3 || haversine(at, after) < 3) return null;
  const inBearing = bearingDegrees(before, at),
    outBearing = bearingDegrees(at, after);
  return {
    at: [at[1], at[0]], // [lat, lon], as the Worker wants it
    inBearing,
    outBearing,
    angle: ((outBearing - inBearing + 540) % 360) - 180,
  };
}

// Roadbook lines: the start, every turn (not the exit step of a roundabout)
// and the finish, each with the distance from the line before it.
// `steps` must carry _startMeters (annotateStepEnds).
export function buildRoadbook(steps, coords, cumulative) {
  const total = cumulative.at(-1) || 0,
    make = (kind, meters, step, stepIndex) => {
      const g = turnGeometry(coords, cumulative, meters) || {};
      return {
        kind,
        stepIndex,
        meters,
        legM: 0,
        type: Number(step?.type),
        exit: Number(step?.exit_number) || 0,
        name: step?.name && step.name !== "-" ? String(step.name) : "",
        roundabout: Number(step?.type) === 7,
        angle: kind === "turn" ? (g.angle ?? 0) : 0,
        inBearing: g.inBearing ?? 0,
        outBearing: g.outBearing ?? 0,
        at: g.at || null,
        branches: null,
      };
    },
    out = [make("start", 0, steps?.[0], 0)];
  (steps || []).forEach((s, i) => {
    const type = Number(s.type),
      m = Number(s._startMeters);
    if (!TURN_TYPES.includes(type) || type === 8) return;
    if (!Number.isFinite(m) || m <= 1 || m >= total - 5) return;
    out.push(make("turn", m, s, i));
  });
  out.push(make("finish", total, steps?.at(-1), (steps?.length || 1) - 1));
  out.forEach((e, i) => {
    e.legM = i ? Math.max(0, e.meters - out[i - 1].meters) : 0;
  });
  return out;
}

// Roads that meet the route at a turn (compass bearings from the Worker), minus
// the two the route itself uses.
export function sideRoads(entry, branches) {
  if (!Array.isArray(branches)) return [];
  const back = (entry.inBearing + 180) % 360;
  return branches.filter(
    (b) => angleDiff(b, back) > 30 && angleDiff(b, entry.outBearing) > 30,
  );
}

// ---- Words --------------------------------------------------------------
const WORDS = {
  en: {
    0: "Left",
    1: "Right",
    2: "Sharp left",
    3: "Sharp right",
    4: "Slight left",
    5: "Slight right",
    12: "Keep left",
    13: "Keep right",
    9: "U-turn",
    start: "Start",
    finish: "Finish",
    unit: "km",
    trip: "TRIP",
  },
  fi: {
    0: "Vasemmalle",
    1: "Oikealle",
    2: "Jyrkästi vasemmalle",
    3: "Jyrkästi oikealle",
    4: "Loivasti vasemmalle",
    5: "Loivasti oikealle",
    12: "Pidä vasen",
    13: "Pidä oikea",
    9: "Käänny ympäri",
    start: "Lähtö",
    finish: "Maali",
    unit: "km",
    trip: "MATKA",
  },
};
const words = (lang) => WORDS[String(lang).startsWith("fi") ? "fi" : "en"];
const ordinal = (n) =>
  n % 100 >= 11 && n % 100 <= 13
    ? `${n}th`
    : `${n}${{ 1: "st", 2: "nd", 3: "rd" }[n % 10] || "th"}`;

export function entryLabel(entry, lang = "en") {
  const w = words(lang),
    fi = w === WORDS.fi;
  if (entry.kind === "start") return w.start;
  if (entry.kind === "finish") return w.finish;
  if (entry.roundabout)
    return fi
      ? entry.exit
        ? `Liikenneympyrä, ${entry.exit}. liittymä`
        : "Liikenneympyrä"
      : entry.exit
        ? `Roundabout, ${ordinal(entry.exit)} exit`
        : "Roundabout";
  return w[entry.type] || (entry.angle >= 0 ? w[1] : w[0]);
}

// 12.4 km as "12.40", the way roadbooks print it.
export const kmText = (meters) => (Math.max(0, meters) / 1000).toFixed(2);
// ---- Tulip drawing ----------------------------------------------------------
const esc = (s) =>
  String(s).replace(
    /[&<>"]/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c],
  );
const polar = (cx, cy, r, deg) => [
  +(cx + r * Math.sin((deg * Math.PI) / 180)).toFixed(1),
  +(cy - r * Math.cos((deg * Math.PI) / 180)).toFixed(1),
];
const arrowHead = ([x, y], deg, extra = "") =>
  `<path class="tl-head${extra}" d="M0,-11L9,4L-9,4Z" transform="translate(${x} ${y}) rotate(${deg})"/>`;

// The neon yellow highlighter pen over the direction of the turn. pathLength
// lets the stroke be "drawn" with one animation for any length.
const marker = (d) => `<path class="tl-mark" pathLength="1" d="${d}"/>`;

// The tulip: the road in from the bottom, the route out (bold, with an arrow),
// and the other roads that meet there (thin) when the Worker knew them.
export function tulipSvg(entry, side = []) {
  const C = [50, 56],
    open = '<svg class="tulip" viewBox="0 0 100 100" aria-hidden="true">';
  if (entry.kind === "finish")
    return `${open}<path class="tl-route" d="M50,100V62"/><text x="50" y="52" font-size="40" text-anchor="middle">🏁</text></svg>`;
  if (entry.kind === "start")
    return `${open}<path class="tl-route" d="M50,100V30"/>${arrowHead([50, 26], 0)}<circle class="tl-dot" cx="50" cy="92" r="6"/></svg>`;
  if (entry.roundabout) {
    const R = 20,
      c = [50, 50],
      exit = Math.max(-170, Math.min(170, entry.angle)),
      a = polar(c[0], c[1], R, exit),
      b = polar(c[0], c[1], R + 24, exit);
    return `${open}<circle class="tl-side" cx="50" cy="50" r="${R}" fill="none"/><path class="tl-route" d="M50,100V${50 + R}"/>${marker(`M${a[0]},${a[1]}L${polar(c[0], c[1], R + 30, exit).join(",")}`)}<path class="tl-route tl-out" d="M${a[0]},${a[1]}L${b[0]},${b[1]}"/>${arrowHead(polar(c[0], c[1], R + 28, exit), exit, " tl-out")}${entry.exit ? `<text class="tl-num" x="50" y="58" font-size="24" text-anchor="middle">${entry.exit}</text>` : ""}</svg>`;
  }
  const rel = (b) => (((b - entry.inBearing + 540) % 360) - 180) | 0,
    sides = side
      .map((b) => {
        const t = polar(C[0], C[1], 42, rel(b));
        return `<path class="tl-side" d="M${C[0]},${C[1]}L${t[0]},${t[1]}"/>`;
      })
      .join("");
  if (entry.type === 9 || Math.abs(entry.angle) > 160)
    return `${open}${sides}${marker("M42,60V40Q42,16 50,16Q58,16 58,40V84")}<path class="tl-route" d="M42,100V60"/><path class="tl-route tl-out" d="M42,60V40Q42,16 50,16Q58,16 58,40V78" fill="none"/>${arrowHead([58, 82], 180, " tl-out")}</svg>`;
  const phi = Math.max(-150, Math.min(150, entry.angle)),
    tip = polar(C[0], C[1], 38, phi),
    stop = polar(C[0], C[1], 30, phi);
  const end = polar(C[0], C[1], 42, phi);
  return `${open}${sides}${marker(`M${C[0]},${C[1]}L${end[0]},${end[1]}`)}<path class="tl-route" d="M50,100V${C[1]}"/><path class="tl-route tl-out" d="M${C[0]},${C[1]}L${stop[0]},${stop[1]}"/>${arrowHead(tip, phi, " tl-out")}</svg>`;
}

// ---- The list -------------------------------------------------------------
// Every line of the roadbook, as printed: the kilometre post at the turn on the
// left (the distance from the start, nothing is subtracted from it), the tulip,
// and what to do. `next` is the line that is coming up (marked), the lines
// before it are done; the app scrolls the next one to the top.
export function roadbookHtml(entries, next = -1, lang = "en") {
  const w = words(lang);
  return entries
    .map((e, i) => {
      const road = e.name ? `<span>${esc(e.name)}</span>` : "";
      return `<li class="rb-row${i === next ? " rb-next" : ""}${i < next ? " rb-done" : ""}${e.kind === "finish" ? " rb-finish" : ""}" data-i="${i}"><div class="rb-leg"><b>${kmText(e.meters)}</b><small>${w.unit}</small></div><div class="rb-tulip">${tulipSvg(e, sideRoads(e, e.branches))}</div><div class="rb-text"><strong>${esc(entryLabel(e, lang))}</strong>${road}</div></li>`;
    })
    .join("");
}

// ---- Following the rider ----------------------------------------------------
// The first line moves on when a turn has been ridden. The trip meter is a
// continuous odometer: it counts every metre ridden from the start. When a turn
// is missed (the rider is flagged off the route near it) the trip meter is set
// to the kilometre post printed at that turn, so it agrees with the roadbook
// again, and it carries on counting from there.
export const ROADBOOK_MISSED_NEAR_M = 60; // the turn is this close (or behind)
const FIX_MIN_M = 2, // smaller steps are GPS jitter
  FIX_MAX_M = 500, // larger ones are a gap in the track, not riding
  FIX_BAD_ACCURACY_M = 100;
export function createRoadbookTracker(entries) {
  let next = Math.min(1, entries.length - 1),
    tripM = 0,
    last = null,
    wasOff = false;
  return {
    get next() {
      return next;
    },
    get tripM() {
      return tripM;
    },
    reset() {
      next = Math.min(1, entries.length - 1);
      tripM = 0;
      last = null;
      wasOff = false;
    },
    // fix: { along, distance, accuracy, offRoute, lat, lon }
    update({ along, distance = 0, accuracy = 20, offRoute = false, lat, lon }) {
      // the odometer
      if (
        Number.isFinite(lat) &&
        Number.isFinite(lon) &&
        !(Number(accuracy) > FIX_BAD_ACCURACY_M)
      ) {
        const here = [lon, lat];
        if (!last) last = here;
        else {
          const d = haversine(last, here);
          if (d >= FIX_MIN_M) {
            if (d <= FIX_MAX_M) tripM += d;
            last = here;
          }
        }
      }
      // a missed turn: off the route at (or just past) the next turn
      let missed = false;
      if (
        offRoute &&
        !wasOff &&
        next < entries.length - 1 &&
        Number.isFinite(along) &&
        entries[next].meters - along <= ROADBOOK_MISSED_NEAR_M
      ) {
        tripM = entries[next].meters;
        missed = true;
      }
      wasOff = offRoute;
      // a ridden turn: on the route and 15 m beyond it
      const near = Math.max(ROADBOOK_ON_ROUTE_M, 2 * (Number(accuracy) || 0)),
        onRoute =
          !offRoute && Number.isFinite(along) && Number(distance) <= near;
      let changed = false;
      while (
        onRoute &&
        next < entries.length - 1 &&
        along >= entries[next].meters + ROADBOOK_PASS_M
      ) {
        next++;
        changed = true;
      }
      return { next, tripM, changed, missed, onRoute };
    },
  };
}
