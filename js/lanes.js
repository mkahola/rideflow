// Lane guidance: which lane to be in for the next turn. The lane layout comes
// from OpenStreetMap's turn:lanes tag (through the Worker's /lanes); nothing
// is shown where the road has no such tag. Pure helpers, tested in
// tests/lanes.test.js. Coordinates are [lon, lat] unless stated otherwise.
import { angleDiff, bearingDegrees, haversine } from "./nav-core.js";

export const LANES_KEY = "rideflow.lanes";
export const LANE_FETCH_M = 1200; // ask for the layout this far before a turn
export const LANE_SHOW_M = 500; // show it this far before a turn
const APPROACH_M = 25; // the road is looked up this far before the turn

// The point just before a turn and the direction of travel there:
// { at: [lat, lon], bearing } for the Worker.
export function approachOnRoute(coords, cumulative, turnMeters) {
  const pointAt = (m) => {
    const d = Math.max(0, m);
    let i = 1;
    while (i < cumulative.length - 1 && cumulative[i] < d) i++;
    const a = coords[i - 1],
      b = coords[i],
      span = cumulative[i] - cumulative[i - 1] || 1,
      f = Math.min(1, Math.max(0, (d - cumulative[i - 1]) / span));
    return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];
  };
  if (!coords || coords.length < 2) return null;
  const at = pointAt(turnMeters - APPROACH_M),
    from = pointAt(turnMeters - APPROACH_M - 25),
    to = pointAt(turnMeters - 5);
  if (haversine(from, to) < 5) return null;
  return { at: [at[1], at[0]], bearing: bearingDegrees(from, to) };
}

const KNOWN = new Set([
  "left",
  "slight_left",
  "sharp_left",
  "through",
  "right",
  "slight_right",
  "sharp_right",
  "reverse",
  "merge_to_left",
  "merge_to_right",
  "none",
]);
// "left|through|through;right" -> [["left"], ["through"], ["through","right"]]
export function parseTurnLanes(text) {
  if (typeof text !== "string" || !text.includes("|")) {
    return typeof text === "string" && text ? [parseLane(text)] : [];
  }
  return text.split("|").map(parseLane);
}
function parseLane(s) {
  const dirs = s
    .split(";")
    .map((d) => d.trim().toLowerCase())
    .filter((d) => KNOWN.has(d) && d !== "none");
  return dirs.length ? [...new Set(dirs)] : ["through"];
}

// ORS step type -> directions that serve it, best match first.
const WANTS = {
  0: [["left"], ["slight_left", "sharp_left"]],
  2: [["sharp_left", "left"], ["slight_left"]],
  4: [["slight_left", "left"], ["through"]],
  12: [["slight_left", "left"], ["through"]],
  1: [["right"], ["slight_right", "sharp_right"]],
  3: [["sharp_right", "right"], ["slight_right"]],
  5: [["slight_right", "right"], ["through"]],
  13: [["slight_right", "right"], ["through"]],
  9: [["reverse"], ["left"]],
};
// Indices of the lanes that lead where the route goes, or null when there is
// nothing useful to say (roundabouts, one lane, every lane fits, no lane fits).
export function recommendedLanes(lanes, stepType) {
  const wanted = WANTS[Number(stepType)];
  if (!wanted || !Array.isArray(lanes) || lanes.length < 2) return null;
  if (!lanes.some((l) => l.some((d) => d !== "through"))) return null;
  for (const group of wanted) {
    const hits = lanes
      .map((l, i) => (l.some((d) => group.includes(d)) ? i : -1))
      .filter((i) => i >= 0);
    if (hits.length) return hits.length === lanes.length ? null : hits;
  }
  return null;
}

const GLYPH = {
  through: "↑",
  left: "←",
  slight_left: "↖",
  sharp_left: "↙",
  right: "→",
  slight_right: "↗",
  sharp_right: "↘",
  reverse: "↶",
  merge_to_left: "↖",
  merge_to_right: "↗",
};
export const laneGlyphs = (lane) => lane.map((d) => GLYPH[d] || "↑").join("");

// HTML of the lane row; the lanes to use are highlighted.
export function laneRowHtml(lanes, recommended) {
  const use = new Set(recommended);
  return lanes
    .map(
      (lane, i) =>
        `<span class="lane${use.has(i) ? " use" : ""}">${laneGlyphs(lane)}</span>`,
    )
    .join("");
}
export function laneLabel(lanes, recommended, lang = "en") {
  const nth = recommended.map((i) => i + 1).join(", ");
  return String(lang).startsWith("fi")
    ? `Kaistat ${lanes.length}, käytä kaistaa ${nth}`
    : `${lanes.length} lanes, use lane ${nth}`;
}
export { angleDiff };
