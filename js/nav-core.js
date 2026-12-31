// Pure navigation helpers: no DOM, no Leaflet, no globals.
// Everything here is unit-tested in tests/nav-core.test.js.
// Coordinates are [lon, lat] pairs (GeoJSON order) unless stated otherwise.

const EARTH_RADIUS_M = 6371000;
const rad = (x) => (x * Math.PI) / 180;
const deg = (x) => (x * 180) / Math.PI;

// OpenRouteService step types that deserve a voice prompt:
// left, right, sharp left/right, slight left/right, roundabout enter/exit,
// u-turn, keep left/right. (Straight, depart and goal are excluded.)
export const TURN_TYPES = [0, 1, 2, 3, 4, 5, 7, 8, 9, 12, 13];

export function haversine(a, b) {
  const dLat = rad(b[1] - a[1]),
    dLon = rad(b[0] - a[0]),
    lat1 = rad(a[1]),
    lat2 = rad(b[1]);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.sqrt(h));
}

export function bearingDegrees(from, to) {
  const lon1 = rad(from[0]),
    lat1 = rad(from[1]),
    lon2 = rad(to[0]),
    lat2 = rad(to[1]),
    y = Math.sin(lon2 - lon1) * Math.cos(lat2),
    x =
      Math.cos(lat1) * Math.sin(lat2) -
      Math.sin(lat1) * Math.cos(lat2) * Math.cos(lon2 - lon1);
  return (deg(Math.atan2(y, x)) + 360) % 360;
}

// Returns [lat, lon] (note: lat first, as Leaflet expects).
export function offsetCoordinate(lat, lon, bearing, distance) {
  const theta = rad(bearing),
    d = distance / EARTH_RADIUS_M,
    phi1 = rad(lat),
    lambda1 = rad(lon),
    phi2 = Math.asin(
      Math.sin(phi1) * Math.cos(d) +
        Math.cos(phi1) * Math.sin(d) * Math.cos(theta),
    ),
    lambda2 =
      lambda1 +
      Math.atan2(
        Math.sin(theta) * Math.sin(d) * Math.cos(phi1),
        Math.cos(d) - Math.sin(phi1) * Math.sin(phi2),
      );
  return [deg(phi2), ((deg(lambda2) + 540) % 360) - 180];
}

export function formatTime(seconds) {
  const m = Math.round(seconds / 60),
    h = Math.floor(m / 60);
  return h ? `${h}h ${m % 60}m` : `${m}m`;
}

// Estimated time of arrival: the route's own travel time (seconds) scaled by
// the part of the route still ahead. Returns a Date, or null if unknown.
export function etaDate(now, remainingM, totalM, totalSec) {
  if (!(totalM > 0) || !(totalSec > 0) || !Number.isFinite(remainingM))
    return null;
  const left = Math.min(Math.max(remainingM, 0), totalM);
  return new Date(now.getTime() + (totalSec * left * 1000) / totalM);
}
// 24-hour local clock time, e.g. "07:05"
export function formatClock(date) {
  const p = (v) => String(v).padStart(2, "0");
  return `${p(date.getHours())}:${p(date.getMinutes())}`;
}

// One mapping for both the banner arrow and the step list, so they can't drift.
// ORS types: 0 left, 1 right, 2 sharp left, 3 sharp right, 4 slight left,
// 5 slight right, 6 straight, 7 enter roundabout, 8 exit roundabout,
// 9 u-turn, 10 goal, 11 depart, 12 keep left, 13 keep right.
function turnArrow(type, fallback) {
  const t = Number(type);
  if ([0, 2, 4, 12].includes(t)) return "↰";
  if ([1, 3, 5, 13].includes(t)) return "↱";
  if (t === 6) return "↑";
  if (t === 7 || t === 8) return "⟳";
  if (t === 9) return "↶";
  if (t === 10) return "🏁";
  return fallback;
}
export const getTurnArrow = (type) => turnArrow(type, "↑");
export const stepIcon = (type) =>
  Number(type) === 11 ? "➤" : turnArrow(type, "·");

export function normalizePromptLang(lang) {
  return lang === "fi" ? "fi" : "en";
}

export function speechLocale(lang = "en") {
  return normalizePromptLang(lang) === "fi" ? "fi-FI" : "en-US";
}

// ORS Finnish text fixes: its "Suntaa" typo, a few case endings, and template
// placeholders such as {way_name} that ORS leaves unfilled. Nothing is appended.
export function cleanInstruction(step, lang = "en") {
  const fi = normalizePromptLang(lang) === "fi";
  const raw = (step.instruction || (fi ? "Jatka" : "Continue"))
    .trim()
    .replace(/[.!?]+$/, "");
  const road = (step.name || "").trim();
  if (!fi)
    return raw
      .replace(/\s*\{[^{}]*\}/g, "")
      .replace(/\s+/g, " ")
      .trim();
  return raw
    .replace(/\bSuntaa\b/g, "Suuntaa")
    .replace(/\bsuntaa\b/g, "suuntaa")
    .replace(/\bvasemalle\b/g, "vasemmalle")
    .replace(/\bluoteseen\b/g, "luoteeseen")
    .replace(/\blounaseen\b/g, "lounaaseen")
    .replace(/\{way_?name\}/gi, road && road !== "-" ? road : "")
    .replace(/\s*\{[^{}]*\}\.?/g, "") // any other unfilled placeholder
    .replace(/\s+/g, " ")
    .replace(/\s+(tielle|kadulle)\s*$/i, "")
    .trim();
}

export function turnInstruction(step, lang = "en") {
  const fi = normalizePromptLang(lang) === "fi";
  const road = (step.name || "").trim();
  const instruction = cleanInstruction(step, lang);
  if (
    !road ||
    road === "-" ||
    Number(step.type) === 10 ||
    instruction.toLowerCase().includes(road.toLowerCase())
  )
    return instruction;
  if (fi) {
    if (/\b(tielle|kadulle|tiellä|tietä|reitille)\s*$/i.test(instruction))
      return instruction + " " + road;
    if (/\b(tielle|kadulle|tiellä|tietä|reitille)\s+\S/i.test(instruction))
      return instruction;
    return instruction + " tielle " + road;
  }
  if (/\bonto\s*$/i.test(instruction)) return instruction + " " + road;
  if (/\b(on|onto)\s+\S/i.test(instruction)) return instruction;
  return instruction + " onto " + road;
}

// Cumulative distance in metres at every vertex of the route line.
export function buildCumulative(coords) {
  const out = [0];
  for (let i = 1; i < coords.length; i++)
    out.push(out[i - 1] + haversine(coords[i - 1], coords[i]));
  return out;
}

// Sets, for every step, the distance along the route (metres) where it starts
// and ends. An ORS step's instruction ("Turn right onto X") applies at the
// START of the step, so _startMeters is where the maneuver happens.
// Prefers ORS `way_points` ([startIdx, endIdx] into the geometry), which stays
// consistent with the snapping maths even when the geometry is simplified.
// Falls back to summing the reported step distances (km) when it is missing.
export function annotateStepEnds(steps, cumulative) {
  let total = 0,
    previousEnd = 0;
  const at = (idx) =>
    Number.isInteger(idx) && cumulative && cumulative[idx] !== undefined
      ? cumulative[idx]
      : undefined;
  steps.forEach((s) => {
    total += (s.distance || 0) * 1000;
    const wp = Array.isArray(s.way_points) ? s.way_points : [];
    s._startMeters = at(wp[0]) ?? previousEnd;
    s._endMeters = at(wp[1]) ?? total;
    previousEnd = s._endMeters;
  });
  return steps;
}

// Projects (lat, lon) onto the route line.
// With `expectedAlong` the score also penalises candidates far from where the
// rider should be, which stops the position jumping to a later/earlier pass of
// the same road. Pass null to rank by distance only.
export function snapToRoute(
  coords,
  cumulative,
  lat,
  lon,
  expectedAlong = null,
  fallbackIndex = 0,
  fallbackAlong = 0,
) {
  let best = {
    score: Infinity,
    distance: Infinity,
    index: fallbackIndex,
    along: fallbackAlong,
    coordinate: [lon, lat],
  };
  const metersPerLat = 111320,
    metersPerLon = 111320 * Math.cos(rad(lat));
  for (let i = 0; i < coords.length - 1; i++) {
    const a = coords[i],
      b = coords[i + 1],
      ax = (a[0] - lon) * metersPerLon,
      ay = (a[1] - lat) * metersPerLat,
      bx = (b[0] - lon) * metersPerLon,
      by = (b[1] - lat) * metersPerLat,
      vx = bx - ax,
      vy = by - ay,
      length2 = vx * vx + vy * vy,
      t = length2
        ? Math.max(0, Math.min(1, -(ax * vx + ay * vy) / length2))
        : 0,
      px = ax + vx * t,
      py = ay + vy * t,
      distance = Math.hypot(px, py),
      coordinate = [lon + px / metersPerLon, lat + py / metersPerLat],
      along = (cumulative[i] || 0) + haversine(a, coordinate),
      penalty =
        expectedAlong === null
          ? 0
          : Math.min(Math.abs(along - expectedAlong) * 0.08, 120),
      score = distance + penalty;
    if (score < best.score)
      best = { score, distance, index: i, along, coordinate };
  }
  return best;
}

// Distance band used to decide when to speak a prompt.
export function distanceBand(remaining) {
  if (remaining > 200) return "far";
  if (remaining > 100) return "200m";
  if (remaining > 50) return "100m";
  return "now";
}

// "200m" -> "In 200 meters" / "200 metrin päässä"; "now" -> "Now" / "Nyt".
export function bandPhrase(band, lang = "en") {
  const fi = normalizePromptLang(lang) === "fi";
  if (band === "now") return fi ? "Nyt" : "Now";
  const meters = parseInt(band, 10);
  return fi ? `${meters} metrin päässä` : `In ${meters} meters`;
}

export function navPrompt(key, lang = "en", a, b, c) {
  const fi = normalizePromptLang(lang) === "fi";
  switch (key) {
    case "navStarted":
      return fi ? `Navigointi aloitettu. ${a}` : `Navigation started. ${a}`;
    case "arrivedBanner":
      return fi ? "Olet saapunut perille" : "You have arrived";
    case "arrivedSub":
      return fi ? "Navigointi päättyy pian" : "Navigation will end shortly";
    case "arrivedSpeech":
      return fi
        ? "Olet saapunut määränpäähäsi."
        : "You have arrived at your destination.";
    case "offRouteSpeech":
      return fi
        ? "Olet ehkä poissa reitiltä. Palaa korostetulle reitille."
        : "You may be off route. Follow the highlighted route back.";
    case "offRouteToast":
      return fi
        ? "GPS näyttää että olet poissa reitiltä"
        : "GPS shows you may be off route";
    case "backOnRouteSpeech":
      return fi ? "Takaisin reitillä." : "Back on route.";
    case "rerouteToast":
      return fi
        ? "Poissa reitiltä · etsitään uutta reittiä"
        : "Off route · finding a new route";
    case "offlineNoReroute":
      return fi
        ? "Ei verkkoyhteyttä, uutta reittiä ei voi laskea. Palaa korostetulle reitille."
        : "No signal, so I can't find a new route. Follow the highlighted route back.";
    case "rerouteSpeech":
      return fi ? "Lasketaan uutta reittiä." : "Rerouting.";
    case "newRouteSpeech":
      return fi ? "Uusi reitti löydetty." : "New route found.";
    case "newRouteToast":
      return fi ? "Uusi reitti valmis" : "New route ready";
    case "continueRoute":
      return fi ? "Jatka reittiä pitkin" : "Continue along the route";
    case "distanceToTurn":
      return a > 1000
        ? fi
          ? `${(a / 1000).toFixed(1)} km seuraavaan käännökseen`
          : `${(a / 1000).toFixed(1)} km to next turn`
        : fi
          ? `${Math.round(a)} m seuraavaan käännökseen`
          : `${Math.round(a)} m to next turn`;
    case "noMoreTurns":
      return fi ? "Ei enää käännöksiä" : "No more turns";
    case "offRouteBanner": {
      const dist = Math.round(a);
      if (fi) {
        return (
          `Poissa reitiltä · ${dist} m reitistä` +
          (c ? ` · ${Math.round(b)} m seuraavaan käännökseen` : "")
        );
      }
      return (
        `Off route · ${dist} m from route` +
        (c ? ` · ${Math.round(b)} m to next turn` : "")
      );
    }
    case "voiceOn":
      return fi ? "Puheopastus käytössä" : "Voice prompts on";
    case "cameraSpeech": {
      // a = metres to the camera (0 = right now), b = limit in km/h or 0
      const lim = b ? (fi ? `, rajoitus ${b}` : `, limit ${b}`) : "";
      return a > 0
        ? fi
          ? `Nopeusvalvontakamera ${a} metrin päässä${lim}`
          : `Speed camera in ${a} meters${lim}`
        : fi
          ? `Nopeusvalvontakamera nyt`
          : `Speed camera now`;
    }
    case "cameraBox": {
      const lim = b ? (fi ? ` · rajoitus ${b}` : ` · limit ${b}`) : "";
      const m = Math.max(0, Math.round(a / 10) * 10);
      return m > 0
        ? fi
          ? `Nopeusvalvontakamera · ${m} m${lim}`
          : `Speed camera · ${m} m${lim}`
        : fi
          ? `Nopeusvalvontakamera nyt${lim}`
          : `Speed camera now${lim}`;
    }
    case "navEnded":
      return fi ? "Navigointi päättyi" : "Navigation ended";
    case "langLocked":
      return fi
        ? "Lopeta navigointi vaihtaaksesi opastuksen kielen."
        : "End navigation to change prompt language.";
    case "langChanged":
      return fi ? "Opastuksen kieli: Suomi" : "Prompt language: English";
    default:
      return "";
  }
}

// Reduce a long GPX point list to something the router accepts (`max` stops).
// A list that already fits is returned untouched. Otherwise both ends and the
// named points (waypoints such as a shop or a viewpoint) are kept, and the
// remaining places go where they hold the router to the track best:
//  - a straight stretch needs few points, a long one still gets a few (a small
//    bonus per km of gap), so straights end up far apart;
//  - the apex of every real turn (a heading change of 35 degrees or more over
//    about 150 m) is a favourite, because a waypoint on the turn makes the
//    router take the same junction as the recording instead of a shortcut;
//  - otherwise the point that strays furthest from the line between its kept
//    neighbours, so the shape survives.
// Turns therefore get points close together and straights far apart.
export function sampleGpxPoints(points, max = 48) {
  const n = points.length;
  if (n <= max) return points.slice();
  const BASE_M = 75, // heading is measured this far before and after a point
    MIN_TURN = (35 * Math.PI) / 180,
    TURN_BONUS_M = 1500, // a sharp turn counts as this much extra deviation
    GAP_BONUS_M = 20; // per km between kept neighbours
  const ky = 111320,
    kx = ky * Math.cos((points[0].lat * Math.PI) / 180),
    xs = points.map((p) => p.lon * kx),
    ys = points.map((p) => p.lat * ky),
    cum = new Float64Array(n);
  for (let i = 1; i < n; i++)
    cum[i] = cum[i - 1] + Math.hypot(xs[i] - xs[i - 1], ys[i] - ys[i - 1]);
  // Heading change around every point.
  const turn = new Float64Array(n);
  let lo = 0,
    hi = 0;
  for (let i = 1; i < n - 1; i++) {
    while (cum[i] - cum[lo] > BASE_M) lo++;
    if (hi < i) hi = i;
    while (hi < n - 1 && cum[hi] - cum[i] < BASE_M) hi++;
    if (lo === i || hi === i) continue;
    const d =
      Math.atan2(xs[hi] - xs[i], ys[hi] - ys[i]) -
      Math.atan2(xs[i] - xs[lo], ys[i] - ys[lo]);
    turn[i] = Math.abs(Math.atan2(Math.sin(d), Math.cos(d)));
  }
  // Apexes: the sharpest point of each turn.
  const apex = new Uint8Array(n);
  let lo2 = 0,
    hi2 = 0;
  for (let i = 1; i < n - 1; i++) {
    if (turn[i] < MIN_TURN) continue;
    while (cum[i] - cum[lo2] > 2 * BASE_M) lo2++;
    if (hi2 < i) hi2 = i;
    while (hi2 < n - 1 && cum[hi2] - cum[i] < 2 * BASE_M) hi2++;
    let sharpest = true;
    for (let j = lo2; j <= hi2 && sharpest; j++)
      if (turn[j] > turn[i] || (turn[j] === turn[i] && j < i)) sharpest = false;
    if (sharpest) apex[i] = 1;
  }
  const keep = new Set([0, n - 1]);
  for (let i = 0; i < n && keep.size < max / 4; i++)
    if (points[i].name) keep.add(i);
  const score = (i, a, b) => {
    const dx = xs[b] - xs[a],
      dy = ys[b] - ys[a],
      len2 = dx * dx + dy * dy,
      t = len2
        ? Math.max(
            0,
            Math.min(1, ((xs[i] - xs[a]) * dx + (ys[i] - ys[a]) * dy) / len2),
          )
        : 0;
    return (
      Math.hypot(xs[i] - (xs[a] + t * dx), ys[i] - (ys[a] + t * dy)) +
      (apex[i] ? turn[i] * TURN_BONUS_M : 0)
    );
  };
  while (keep.size < max) {
    const sorted = [...keep].sort((x, y) => x - y);
    let best = -1,
      bestScore = -1;
    for (let k = 0; k + 1 < sorted.length; k++) {
      const a = sorted[k],
        b = sorted[k + 1],
        gapBonus = ((cum[b] - cum[a]) / 1000) * GAP_BONUS_M;
      for (let i = a + 1; i < b; i++) {
        // On a dead straight stretch the middle of the gap goes first.
        const sc = score(i, a, b) + gapBonus + Math.min(i - a, b - i) * 1e-9;
        if (sc > bestScore) ((bestScore = sc), (best = i));
      }
    }
    if (best < 0) break;
    keep.add(best);
  }
  return [...keep].sort((x, y) => x - y).map((i) => points[i]);
}

// Bends closer together than GPX_TURN_MERGE_M belong to one bend (a track with
// widely spaced points turns "a curve" into several kinks): they are merged into
// one turn by the net change of course. A bend whose net change stays below
// GPX_TURN_MIN_DEG (a chicane, GPS wobble) is dropped. Result: one prompt per
// bend, never two at the same spot.
export const GPX_TURN_MERGE_M = 150;
export const GPX_TURN_MIN_DEG = 40;
export const GPX_TURN_MAX_SPAN_M = 300; // a winding road is not one bend
export function mergeGpxTurns(turns) {
  const out = [];
  let group = [];
  const flush = () => {
    if (!group.length) return;
    const net = group.reduce((sum, t) => sum + t.signed, 0);
    if (Math.abs(net) >= GPX_TURN_MIN_DEG)
      out.push({
        index: group[0].index,
        along: group[0].along,
        signed: net,
        change: Math.abs(net),
      });
    group = [];
  };
  for (const t of turns) {
    // Bends on the same track point are one bend (two steps cannot start there).
    if (
      group.length &&
      t.index !== group.at(-1).index &&
      (t.along - group.at(-1).along > GPX_TURN_MERGE_M ||
        t.along - group[0].along > GPX_TURN_MAX_SPAN_M)
    )
      flush();
    group.push(t);
  }
  flush();
  return out;
}

// Keep imported GPX geometry as the route and derive turn cues from its shape.
// Smoothed headings accumulate until a bend is detected and the course
// straightens, so dense track points do not create duplicate prompts.
// Turning angle (signed, degrees, + = right) at every kept vertex of the track.
// Vertices closer than 25 m to the last kept one are skipped, which smooths GPS
// jitter on dense tracks; sparse tracks keep every point.
export function gpxTurnCandidates(coords, cumulative, minGapM = 25) {
  const kept = [0];
  for (let i = 1; i < coords.length - 1; i++)
    if (cumulative[i] - cumulative[kept.at(-1)] >= minGapM) kept.push(i);
  kept.push(coords.length - 1);
  const out = [];
  for (let k = 1; k < kept.length - 1; k++) {
    const a = kept[k - 1],
      v = kept[k],
      b = kept[k + 1],
      delta =
        ((bearingDegrees(coords[v], coords[b]) -
          bearingDegrees(coords[a], coords[v]) +
          540) %
          360) -
        180;
    if (Math.abs(delta) >= 3)
      out.push({
        index: v,
        along: cumulative[v],
        signed: delta,
        change: Math.abs(delta),
      });
  }
  return out;
}

export function routeFromGpxTrack(points, lang = "en", averageKmh = 25) {
  const coords = points.map((p) => [p.lon, p.lat]);
  if (coords.length < 2) throw Error("GPX needs at least two track points.");
  const cumulative = buildCumulative(coords),
    total = cumulative.at(-1) || 0,
    turns = gpxTurnCandidates(coords, cumulative);
  const fi = lang === "fi",
    events = mergeGpxTurns(turns).map((turn) => {
      const amount = turn.change,
        right = turn.signed > 0,
        type =
          amount >= 120
            ? right
              ? 3
              : 2
            : amount >= 65
              ? right
                ? 1
                : 0
              : right
                ? 5
                : 4,
        direction = right ? (fi ? "oikea" : "right") : fi ? "vasen" : "left",
        instruction = fi
          ? amount >= 120
            ? `Jyrkkä ${direction} mutka`
            : amount >= 65
              ? `${direction[0].toUpperCase()}${direction.slice(1)} mutka`
              : `Loiva ${direction} mutka`
          : amount >= 120
            ? `Sharp ${direction} bend`
            : amount >= 65
              ? `${direction[0].toUpperCase()}${direction.slice(1)} bend`
              : `Slight ${direction} bend`;
      return { index: turn.index, type, instruction };
    }),
    eventIndexes = [
      0,
      ...events.map((event) => event.index),
      coords.length - 1,
    ],
    steps = [
      {
        type: 11,
        instruction: fi ? "Aloita reittiä pitkin" : "Start along the track",
        distance: events.length ? cumulative[events[0].index] / 1000 : 0,
        way_points: [0, events.length ? events[0].index : 0],
      },
    ];
  events.forEach((event, i) => {
    const startIndex = event.index,
      endIndex = eventIndexes[i + 2],
      startMeters = cumulative[startIndex],
      endMeters = cumulative[endIndex];
    steps.push({
      type: event.type,
      instruction: event.instruction,
      distance: Math.max(0, endMeters - startMeters) / 1000,
      way_points: [startIndex, endIndex],
    });
  });
  if (!events.length) {
    steps.push({
      type: 6,
      instruction: fi ? "Jatka reittiä pitkin" : "Continue along the track",
      distance: total / 1000,
      way_points: [0, coords.length - 1],
    });
  }
  steps.push({
    type: 10,
    instruction: fi ? "Saavu määränpäähän" : "Arrive at destination",
    distance: 0,
    way_points: [coords.length - 1, coords.length - 1],
  });
  const duration = averageKmh > 0 ? total / (averageKmh / 3.6) : 0;
  return {
    type: "FeatureCollection",
    features: [
      {
        type: "Feature",
        properties: {
          track: true,
          summary: { distance: total / 1000, duration },
          segments: [{ distance: total, duration, steps }],
        },
        geometry: { type: "LineString", coordinates: coords },
      },
    ],
  };
}

// A route through many GPX points is one ORS leg per point, so every point
// would read "Arrive at your destination" and "Head north on ...". Keep only
// the first departure and the final arrival; the distance of a dropped
// departure is added to the step before it.
export function tidyGpxSteps(steps) {
  const out = [];
  steps.forEach((s, i) => {
    const first = i === 0,
      last = i === steps.length - 1;
    if (s.type === 10 && !last) return;
    if (s.type === 11 && !first && out.length) {
      const prev = out[out.length - 1];
      prev.distance = (prev.distance || 0) + (s.distance || 0);
      prev.duration = (prev.duration || 0) + (s.duration || 0);
      if (Array.isArray(prev.way_points) && Array.isArray(s.way_points))
        prev.way_points = [prev.way_points[0], s.way_points[1]];
      return;
    }
    out.push({ ...s });
  });
  return out;
}

// Stops to keep when rerouting from the rider's current position:
// intermediate waypoints already passed (behind `alongMeters`) are dropped,
// the final destination is always kept. `stops` includes the old start at [0],
// which is replaced by the caller.
export function routeStopsForReroute(
  stops,
  coords,
  cumulative,
  alongMeters,
  passedMargin = 60,
) {
  const out = [];
  for (let i = 1; i < stops.length; i++) {
    const s = stops[i];
    if (i === stops.length - 1) {
      out.push(s);
      continue;
    }
    const snap = snapToRoute(coords, cumulative, s.lat, s.lon, null);
    if (snap.along + passedMargin >= alongMeters) out.push(s);
  }
  return out;
}

// ORS `options.avoid_features` for the driving-car profile.
export function avoidFeatures({ highways, tollways, ferries }) {
  const out = [];
  if (highways) out.push("highways");
  if (tollways) out.push("tollways");
  if (ferries) out.push("ferries");
  return out;
}

// ---- Offline map tiles ------------------------------------------------------

// Web-Mercator (XYZ) tile containing a point at zoom z. y grows southwards.
export function lonLatToTile(lon, lat, z) {
  const n = 2 ** z;
  const clampLat = Math.max(-85.0511, Math.min(85.0511, lat));
  const x = Math.floor(((lon + 180) / 360) * n);
  const latRad = rad(clampLat);
  const y = Math.floor(
    ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n,
  );
  const clamp = (v) => Math.max(0, Math.min(n - 1, v));
  return [clamp(x), clamp(y)];
}

// Ground size of one tile edge in metres at a latitude. Web-Mercator tiles are
// defined on the WGS84 equatorial radius, not the mean radius used elsewhere.
const WEB_MERCATOR_RADIUS_M = 6378137;
export function tileSizeMeters(z, lat) {
  return (2 * Math.PI * WEB_MERCATOR_RADIUS_M * Math.cos(rad(lat))) / 2 ** z;
}

// All tiles within `bufferM` metres (a square buffer, so slightly generous) of
// a route line, for each zoom in `zooms`. Stops early when more than `maxTiles`
// would be needed so the caller can ask for a narrower corridor.
// Returns { tiles: [[z,x,y],...] (lowest zoom first), count, tooMany }.
export function tilesForCorridor(
  coords,
  { zooms, bufferM = 2000, maxTiles = Infinity },
) {
  const keys = new Set();
  const tiles = [];
  let tooMany = false;
  const add = (z, x, y) => {
    const k = `${z}/${x}/${y}`;
    if (keys.has(k)) return;
    keys.add(k);
    tiles.push([z, x, y]);
  };
  const sortedZooms = [...zooms].sort((a, b) => a - b);
  outer: for (const z of sortedZooms) {
    const visit = (lon, lat) => {
      const dLat = bufferM / 111320,
        dLon = bufferM / (111320 * Math.max(0.01, Math.cos(rad(lat))));
      const [x0, y0] = lonLatToTile(lon - dLon, lat + dLat, z);
      const [x1, y1] = lonLatToTile(lon + dLon, lat - dLat, z);
      for (let x = x0; x <= x1; x++)
        for (let y = y0; y <= y1; y++) add(z, x, y);
      return tiles.length > maxTiles;
    };
    for (let i = 0; i < coords.length; i++) {
      const a = coords[i];
      if (visit(a[0], a[1])) {
        tooMany = true;
        break outer;
      }
      if (i + 1 === coords.length) break;
      const b = coords[i + 1];
      // Sample long segments so no gap is wider than half a buffer or tile.
      const stepM = Math.max(
        25,
        Math.min(bufferM, tileSizeMeters(z, a[1]) / 2),
      );
      const parts = Math.ceil(haversine(a, b) / stepM);
      for (let k = 1; k < parts; k++) {
        const f = k / parts;
        if (visit(a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f)) {
          tooMany = true;
          break outer;
        }
      }
    }
  }
  return { tiles, count: tiles.length, tooMany };
}

// Rough size of a saved corridor, for the confirmation line. Real tiles vary,
// so the UI shows this with a "≈".
export const APPROX_TILE_BYTES = 30000;
export const estimateTileBytes = (count) => count * APPROX_TILE_BYTES;

// ---- Speed limits (from OpenStreetMap `maxspeed` tags) ----------------------

// OSM maxspeed tag -> km/h, or null when it is not a plain limit we can show.
export function parseMaxspeed(tag) {
  const v = String(tag ?? "")
    .trim()
    .toLowerCase();
  if (/^\d{2,3}$/.test(v)) {
    const n = Number(v);
    return n >= 5 && n <= 140 ? n : null;
  }
  if (/^(\d{2,3})\s*km\/h$/.test(v)) return parseMaxspeed(v.split(/\s/)[0]);
  // Zone limits are tagged like "FI:30" (zone:maxspeed).
  const zone = /^[a-z]{2}:(\d{2,3})$/.exec(v);
  if (zone) return parseMaxspeed(zone[1]);
  // Finnish defaults that OSM mappers sometimes use instead of a number.
  const named = { "fi:urban": 50, "fi:rural": 80, "fi:motorway": 120 };
  return named[v] ?? null;
}

// Point of the route at `meters` from its start, plus the local bearing.
function routePointAt(coords, cumulative, meters, hint) {
  let i = hint.i;
  while (i < coords.length - 2 && cumulative[i + 1] < meters) i++;
  hint.i = i;
  const a = coords[i],
    b = coords[i + 1],
    len = Math.max(0.001, cumulative[i + 1] - cumulative[i]),
    f = Math.max(0, Math.min(1, (meters - cumulative[i]) / len));
  return {
    lon: a[0] + (b[0] - a[0]) * f,
    lat: a[1] + (b[1] - a[1]) * f,
    bearing: bearingDegrees(a, b),
  };
}

// Points ([lat, lon]) along the route, grouped in chunks of about `chunkM`
// metres, for asking OSM which roads are there. Chunks share an end point.
export const SPEED_CHUNK_M = 8000;
export function speedQueryChunks(
  coords,
  cumulative,
  { chunkM = SPEED_CHUNK_M, stepM = 250 } = {},
) {
  const total = cumulative[cumulative.length - 1] || 0;
  if (coords.length < 2 || total <= 0) return [];
  const hint = { i: 0 },
    chunks = [];
  let current = [];
  let chunkStart = 0;
  for (let m = 0; ; m = Math.min(total, m + stepM)) {
    const p = routePointAt(coords, cumulative, m, hint);
    current.push([+p.lat.toFixed(5), +p.lon.toFixed(5)]);
    const last = m >= total;
    if (m - chunkStart >= chunkM || last) {
      if (current.length >= 2) chunks.push(current);
      current = [current.at(-1)];
      chunkStart = m;
    }
    if (last) break;
  }
  return chunks.filter((c) => c.length >= 2);
}

// Which route part to look up next: the one the rider is on or the nearest
// one ahead, and only when nothing is left ahead the nearest one behind.
// `pending` holds chunk indexes (chunk i starts i * chunkM metres along).
export function nextChunkIndex(pending, along, chunkM = SPEED_CHUNK_M) {
  const here = Math.max(0, Math.floor((Number(along) || 0) / chunkM));
  let ahead = Infinity,
    behind = -1;
  for (const i of pending) {
    if (i >= here) ahead = Math.min(ahead, i);
    else behind = Math.max(behind, i);
  }
  return ahead !== Infinity ? ahead : behind >= 0 ? behind : null;
}

// Looks up the parts of a route, several at a time (`concurrency` requests in
// flight): each free lane takes the part nearest ahead of the rider
// (nextChunkIndex), a part that fails is asked again in a later round (growing
// wait) and `progress()` is called now and then. `work(i)` throws on failure.
// Returns how many parts never worked, or null when `isCurrent()` says the
// route changed meanwhile.
export async function loadRouteParts({
  count,
  work,
  isCurrent = () => true,
  progress = () => {},
  along = () => 0,
  concurrency = 3,
  rounds = 5,
  pauseMs = 150, // be gentle on the service
  roundWaitMs = 5000,
  wait = (ms) => new Promise((r) => setTimeout(r, ms)),
  now = Date.now,
}) {
  let todo = new Set(Array.from({ length: count }, (_, i) => i)),
    lastProgress = 0,
    stale = false;
  for (let round = 0; todo.size && round < rounds; round++) {
    if (round) await wait(round * roundWaitMs);
    const failed = new Set(),
      waiting = new Set(todo);
    const lane = async () => {
      while (waiting.size && !stale) {
        const i = nextChunkIndex([...waiting], along());
        waiting.delete(i);
        try {
          await work(i);
          todo.delete(i);
        } catch {
          failed.add(i);
        }
        if (!isCurrent()) {
          stale = true;
          return;
        }
        if (now() - lastProgress > 3000) {
          lastProgress = now();
          progress();
        }
        await wait(pauseMs);
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(concurrency, waiting.size) }, lane),
    );
    if (stale) return null;
    todo = failed;
  }
  return todo.size;
}

// Matches the route against OSM ways ({ s: maxspeed tag, g: [[lat, lon], ...] })
// and returns run-length limits [[startMeters, limitKmh | 0], ...]
// (0 = unknown). A way only counts when it is close to the route and runs in
// about the same direction, so a parallel service road does not win.
export function matchSpeedLimits(
  coords,
  cumulative,
  ways,
  { stepM = 40, maxDistM = 20, maxAngle = 35 } = {},
) {
  const total = cumulative[cumulative.length - 1] || 0;
  if (coords.length < 2 || total <= 0) return [];
  const CELL = 0.002; // degrees, about 220 m
  const key = (lat, lon) =>
    `${Math.floor(lat / CELL)}:${Math.floor(lon / CELL)}`;
  const grid = new Map();
  for (const way of ways) {
    const limit = parseMaxspeed(way.s);
    if (!limit || !Array.isArray(way.g)) continue;
    for (let i = 0; i + 1 < way.g.length; i++) {
      const seg = { a: way.g[i], b: way.g[i + 1], limit },
        pieces = Math.max(
          1,
          Math.ceil(
            haversine([seg.a[1], seg.a[0]], [seg.b[1], seg.b[0]]) / 100,
          ),
        );
      const seen = new Set();
      for (let k = 0; k <= pieces; k++) {
        const f = k / pieces,
          kk = key(
            seg.a[0] + (seg.b[0] - seg.a[0]) * f,
            seg.a[1] + (seg.b[1] - seg.a[1]) * f,
          );
        if (seen.has(kk)) continue;
        seen.add(kk);
        if (!grid.has(kk)) grid.set(kk, []);
        grid.get(kk).push(seg);
      }
    }
  }
  const limits = [];
  const hint = { i: 0 };
  let previous = -1;
  for (let m = 0; m <= total; m += stepM) {
    const p = routePointAt(coords, cumulative, m, hint),
      kx = Math.floor(p.lon / CELL),
      ky = Math.floor(p.lat / CELL),
      mx = 111320 * Math.cos(rad(p.lat)),
      my = 111320;
    let best = null,
      bestD = maxDistM;
    for (let dy = -1; dy <= 1; dy++)
      for (let dx = -1; dx <= 1; dx++)
        for (const seg of grid.get(`${ky + dy}:${kx + dx}`) || []) {
          // planar maths around the point, in metres
          const ax = (seg.a[1] - p.lon) * mx,
            ay = (seg.a[0] - p.lat) * my,
            bx = (seg.b[1] - p.lon) * mx,
            by = (seg.b[0] - p.lat) * my,
            vx = bx - ax,
            vy = by - ay,
            len2 = vx * vx + vy * vy;
          if (len2 < 1e-6) continue;
          const t = Math.max(0, Math.min(1, -(ax * vx + ay * vy) / len2)),
            d = Math.hypot(ax + vx * t, ay + vy * t);
          if (d >= bestD) continue;
          const segBearing = (deg(Math.atan2(vx, vy)) + 360) % 360,
            diff = Math.abs(((segBearing - p.bearing + 540) % 360) - 180),
            angle = Math.min(diff, 180 - diff); // roads are two-way
          if (angle > maxAngle) continue;
          best = seg;
          bestD = d;
        }
    const limit = best ? best.limit : 0;
    if (limit !== previous) {
      limits.push([Math.round(m), limit]);
      previous = limit;
    }
  }
  return limits;
}

// Limit (km/h) at `meters` along the route, or null if unknown. A short gap
// without data keeps the previous limit (`holdM`), longer ones show nothing.
export function speedLimitAt(limits, meters, holdM = 250) {
  if (!limits?.length) return null;
  let idx = -1;
  for (let i = 0; i < limits.length && limits[i][0] <= meters; i++) idx = i;
  if (idx < 0) return null;
  if (limits[idx][1] > 0) return limits[idx][1];
  const prev = limits[idx - 1];
  return prev && prev[1] > 0 && meters - limits[idx][0] <= holdM
    ? prev[1]
    : null;
}

// Overpass QL for the roads (with a maxspeed or zone:maxspeed tag) within 25 m
// of a polyline of [lat, lon] points. The Worker (/maxspeed) builds the same
// query; the app uses this one when it has to ask Overpass directly.
export function overpassSpeedQuery(points, maxWays = 3000, radius = 25) {
  const line = points.map(([la, lo]) => `${la.toFixed(5)},${lo.toFixed(5)}`);
  return `[out:json][timeout:25];way(around:${radius},${line.join(",")})["highway"][~"^(zone:)?maxspeed$"~"."];out tags geom ${maxWays};`;
}

// Speed limit (km/h, 0 = unknown) of the road at a point, from ways as
// returned by waysFromOverpass. Used while not navigating, when there is no
// route to follow: the nearest way within maxDistM metres wins, and when the
// heading is known (moving) a road that runs across it is ignored.
export function limitNearPoint(
  ways,
  lat,
  lon,
  heading = null,
  { maxDistM = 20, maxAngle = 35 } = {},
) {
  const mx = 111320 * Math.cos(rad(lat)),
    my = 111320;
  let best = 0,
    bestD = maxDistM;
  for (const way of ways || []) {
    const limit = parseMaxspeed(way.s);
    if (!limit || !Array.isArray(way.g)) continue;
    for (let i = 0; i + 1 < way.g.length; i++) {
      const ax = (way.g[i][1] - lon) * mx,
        ay = (way.g[i][0] - lat) * my,
        vx = (way.g[i + 1][1] - way.g[i][1]) * mx,
        vy = (way.g[i + 1][0] - way.g[i][0]) * my,
        len2 = vx * vx + vy * vy;
      if (len2 < 1e-6) continue;
      const t = Math.max(0, Math.min(1, -(ax * vx + ay * vy) / len2)),
        d = Math.hypot(ax + vx * t, ay + vy * t);
      if (d >= bestD) continue;
      if (Number.isFinite(heading)) {
        const segBearing = (deg(Math.atan2(vx, vy)) + 360) % 360,
          diff = Math.abs(((segBearing - heading + 540) % 360) - 180);
        if (Math.min(diff, 180 - diff) > maxAngle) continue;
      }
      best = limit;
      bestD = d;
    }
  }
  return best;
}

// Overpass JSON -> [{ s: maxspeed tag, g: [[lat, lon], ...] }]
export function waysFromOverpass(data) {
  return (data?.elements || [])
    .filter(
      (e) =>
        e.type === "way" &&
        (e.tags?.maxspeed || e.tags?.["zone:maxspeed"]) &&
        Array.isArray(e.geometry),
    )
    .map((e) => ({
      s: String(e.tags.maxspeed ?? e.tags["zone:maxspeed"]).slice(0, 20),
      g: e.geometry.map((n) => [+n.lat.toFixed(5), +n.lon.toFixed(5)]),
    }));
}

// Rough outline of Finland (and its coastal waters) as [lon, lat] corners.
// Good enough to tell which country's sign style to use; not a border survey.
const FINLAND = [
  [19.0, 59.8],
  [19.0, 62.0],
  [21.5, 64.5],
  [24.15, 65.7],
  [23.7, 66.8],
  [23.4, 67.5],
  [22.4, 68.4],
  [20.55, 69.06],
  [21.1, 69.3],
  [23.0, 68.7],
  [25.0, 68.9],
  [27.0, 70.1],
  [28.9, 70.1],
  [28.9, 69.0],
  [30.1, 67.7],
  [29.3, 66.5],
  [30.0, 65.0],
  [30.2, 63.5],
  [31.7, 62.9],
  [30.6, 61.7],
  [29.0, 61.0],
  [28.5, 60.5],
  [28.5, 59.8],
];

// True when the point lies inside Finland: Finnish speed limit signs have a
// traffic yellow (RAL 1023) background instead of white.
export function inFinland(lat, lon) {
  let inside = false;
  for (let i = 0, j = FINLAND.length - 1; i < FINLAND.length; j = i++) {
    const [xi, yi] = FINLAND[i],
      [xj, yj] = FINLAND[j];
    if (
      yi > lat !== yj > lat &&
      lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi
    )
      inside = !inside;
  }
  return inside;
}

// ---- Speed cameras ---------------------------------------------------------

// Warn at these distances (metres) before a camera; 0 means "now".
export const CAMERA_STEPS = [200, 0];
export const CAMERA_NOW_M = 15; // "now" once this close (GPS is not exact)
export const CAMERA_PASSED_M = -20; // the box goes away this far past it

// Overpass: fixed speed cameras (OpenStreetMap highway=speed_camera, or
// enforcement=maxspeed) within 40 m of a polyline of [lat, lon] points.
export function overpassCameraQuery(points, radius = 40) {
  const line = points.map(([la, lo]) => `${la.toFixed(5)},${lo.toFixed(5)}`);
  const near = `(around:${radius},${line.join(",")})`;
  return `[out:json][timeout:25];(node["highway"="speed_camera"]${near};node["enforcement"="maxspeed"]${near};);out;`;
}

// OSM direction tag (degrees or N/NE/...) -> degrees the camera faces, or null
const CARDINAL_DEG = {
  N: 0,
  NNE: 22.5,
  NE: 45,
  ENE: 67.5,
  E: 90,
  ESE: 112.5,
  SE: 135,
  SSE: 157.5,
  S: 180,
  SSW: 202.5,
  SW: 225,
  WSW: 247.5,
  W: 270,
  WNW: 292.5,
  NW: 315,
  NNW: 337.5,
};
export function parseCameraDirection(value) {
  const raw = String(value ?? "")
    .trim()
    .toUpperCase();
  if (raw in CARDINAL_DEG) return CARDINAL_DEG[raw];
  const deg = Number(raw);
  return raw !== "" && Number.isFinite(deg) && deg >= 0 && deg <= 360
    ? deg % 360
    : null;
}
// Smallest difference between two compass angles, 0..180
export const angleDiff = (a, b) => Math.abs(((a - b + 540) % 360) - 180);

// Overpass JSON -> [{ id, lat, lon, limit, direction }]
// (limit 0 = not tagged, direction null = not tagged)
export function camerasFromOverpass(data) {
  const seen = new Set();
  return (data?.elements || [])
    .filter(
      (e) =>
        e.type === "node" &&
        Number.isFinite(e.lat) &&
        Number.isFinite(e.lon) &&
        !seen.has(e.id) &&
        seen.add(e.id),
    )
    .map((e) => ({
      id: e.id,
      lat: +e.lat.toFixed(5),
      lon: +e.lon.toFixed(5),
      limit: parseMaxspeed(e.tags?.maxspeed) || 0,
      direction: parseCameraDirection(
        e.tags?.direction ?? e.tags?.["camera:direction"],
      ),
    }));
}

// Is this camera one the rider is driving TOWARDS (and so one to warn about)?
// Two things must hold. The camera stands on the right side of the road, as
// they always do where traffic keeps right: `right` is how many metres to the
// right of the travel line it stands (negative = left), with a couple of metres
// of slack for GPS and map errors. And with a direction tag, the camera faces
// the traffic it photographs, so the rider must travel roughly against it.
export const CAMERA_SIDE_SLACK_M = 2;
// A tagged camera counts as facing the rider when the rider's heading is within
// this many degrees of straight at it (OSM directions are only approximate).
export const CAMERA_FACING_TOL_DEG = 45;
// An untagged camera further than this from the travel line is on another road.
export const CAMERA_MAX_SIDE_M = 15;
export function cameraApplies(cam, heading, slackM = CAMERA_SIDE_SLACK_M) {
  // Traffic keeps right and the cameras stand on the right side of the road,
  // so one on the left (the other carriageway) never concerns the rider, tagged
  // or not. A few metres of slack cover GPS and map errors.
  if (
    Number.isFinite(cam?.right) &&
    (cam.right < -slackM || cam.right > CAMERA_MAX_SIDE_M)
  )
    return false;
  if (Number.isFinite(cam?.direction) && Number.isFinite(heading))
    return angleDiff(heading, cam.direction + 180) <= CAMERA_FACING_TOL_DEG;
  return true;
}

// Put cameras on a route ([lon, lat] coords + cumulative metres): the ones
// within maxDistM of it, each with its distance along the route. Cameras on
// the other carriageway of a divided road are further away than that. Two
// entries for one camera (both tags) collapse into one.
export function placeCamerasOnRoute(
  coords,
  cumulative,
  cameras,
  maxDistM = 25,
) {
  const placed = [];
  for (const cam of cameras) {
    const mx = 111320 * Math.cos(rad(cam.lat)),
      my = 111320;
    let best = null;
    for (let i = 0; i + 1 < coords.length; i++) {
      const ax = (coords[i][0] - cam.lon) * mx,
        ay = (coords[i][1] - cam.lat) * my,
        vx = (coords[i + 1][0] - coords[i][0]) * mx,
        vy = (coords[i + 1][1] - coords[i][1]) * my,
        len2 = vx * vx + vy * vy;
      if (len2 < 1e-6) continue;
      const t = Math.max(0, Math.min(1, -(ax * vx + ay * vy) / len2)),
        d = Math.hypot(ax + vx * t, ay + vy * t);
      if (d <= maxDistM && (!best || d < best.dist))
        best = {
          dist: d,
          along: cumulative[i] + t * (cumulative[i + 1] - cumulative[i]),
          // metres to the right of the route (negative: left of it)
          right: (vx * ay - vy * ax) / Math.sqrt(len2),
          heading: bearingDegrees(coords[i], coords[i + 1]),
        };
    }
    if (best) {
      const { right, heading, ...rest } = best;
      const entry = { ...cam, ...rest, right, routeHeading: heading };
      entry.warn = cameraApplies(entry, heading);
      placed.push(entry);
    }
  }
  placed.sort((a, b) => a.along - b.along);
  return placed.filter((c, i) => i === 0 || c.along - placed[i - 1].along > 10);
}

// What to do at `along` metres into the route. `fired` remembers which steps
// were already announced (Map: camera id -> Set of steps; it is updated).
// Returns { events: [{ camera, step, remaining }], active }:
//  - events: announcements due now. When a step is skipped (a fix jumps from
//    250 m to 80 m) only the smallest passed step is announced.
//  - active: { camera, remaining } for the suggestion box, the nearest camera
//    from 200 m ahead until 20 m behind, else null.
export function cameraAlerts(
  cameras,
  along,
  fired = new Map(),
  steps = CAMERA_STEPS,
) {
  const events = [];
  let active = null;
  for (const camera of cameras) {
    const remaining = camera.along - along;
    if (remaining < CAMERA_PASSED_M || remaining > steps[0]) continue;
    if (!active) active = { camera, remaining };
    const done = fired.get(camera.id) ?? new Set();
    const due = steps.filter(
      (s) => remaining <= (s === 0 ? CAMERA_NOW_M : s) && !done.has(s),
    );
    if (due.length) {
      steps
        .filter((s) => remaining <= (s === 0 ? CAMERA_NOW_M : s))
        .forEach((s) => done.add(s));
      fired.set(camera.id, done);
      events.push({ camera, step: Math.min(...due), remaining });
    }
  }
  return { events, active };
}

// Idle riding (no route): cameras up to 200 m ahead (within 30 degrees of the
// heading) that the rider is driving towards. Same result as cameraAlerts,
// with the straight-line distance standing in for the distance along a route.
// Without a direction tag the side of the road is judged from the bearing, with
// more slack the further away the camera is.
export const IDLE_CAMERA_CONE_DEG = 30;
export function idleCameraAlerts(cameras, here, heading, fired = new Map()) {
  if (!Number.isFinite(heading)) return { events: [], active: null };
  const ahead = [];
  for (const cam of cameras) {
    const to = [cam.lon, cam.lat],
      d = haversine(here, to);
    if (d > CAMERA_STEPS[0] + 20) continue;
    const bearing = bearingDegrees(here, to),
      off = ((bearing - heading + 540) % 360) - 180; // + = to the right
    if (Math.abs(off) > IDLE_CAMERA_CONE_DEG) continue;
    const right = d * Math.sin(rad(off));
    if (!cameraApplies({ ...cam, right }, heading, 4 + d * 0.05)) continue;
    ahead.push({ ...cam, along: d });
  }
  return cameraAlerts(ahead, 0, fired);
}

const xmlEsc = (s) =>
  String(s ?? "").replace(
    /[<>&"']/g,
    (c) =>
      ({
        "<": "&lt;",
        ">": "&gt;",
        "&": "&amp;",
        '"': "&quot;",
        "'": "&apos;",
      })[c],
  );
// File name for a GPX download: whatever the rider typed, always ending .gpx
// and without characters file systems dislike.
export function gpxFileName(input, fallback = "kafferacer-route") {
  let name = String(input ?? "")
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "")
    .trim()
    .replace(/\.gpx$/i, "")
    .replace(/[. ]+$/, "");
  return `${name || fallback}.gpx`;
}
// GPX 1.1 with the waypoints as a route (<rte>) and the road geometry as a
// track (<trk>). coords are GeoJSON [lon, lat(, ele)] pairs.
export function buildGPX({ name, stops = [], coords = [], time = new Date() }) {
  const pt = (tag, p, label) =>
    `<${tag} lat="${Number(p.lat).toFixed(6)}" lon="${Number(p.lon).toFixed(6)}">${label ? `<name>${xmlEsc(label)}</name>` : ""}</${tag}>`;
  const rte = stops
    .filter((s) => Number.isFinite(s.lat) && Number.isFinite(s.lon))
    .map((s) => "    " + pt("rtept", s, s.name))
    .join("\n");
  const trk = coords
    .map((c) => "      " + pt("trkpt", { lat: c[1], lon: c[0] }))
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="Kafferacer" xmlns="http://www.topografix.com/GPX/1/1">
  <metadata><name>${xmlEsc(name)}</name><time>${time.toISOString()}</time></metadata>
  <rte>
    <name>${xmlEsc(name)}</name>
${rte}
  </rte>
  <trk>
    <name>${xmlEsc(name)}</name>
    <trkseg>
${trk}
    </trkseg>
  </trk>
</gpx>
`;
}

// ---- Fuel stations ----------------------------------------------------------
// Overpass QL for the fuel stations (node, way or relation) in a bounding box
// that sell octane 95, octane 98 and diesel. ABC stations (the ones with a
// restaurant) are often tagged only in part, so they are also included unless
// their tags say they sell neither 95 nor 98: a missing tag is not a "no".
export function overpassFuelQuery({ south, west, north, east }) {
  const b = [south, west, north, east].map((v) => +v.toFixed(5)).join(",");
  // A known chain's station with incomplete tags is kept unless it says no to
  // 95 and 98 (ABC with a restaurant, an St1 that lacks the 98 tag ...)
  const abc = `["amenity"="fuel"][~"^(name|brand|operator)$"~"(^|[^a-z0-9])(abc|seo|neste|st[ ._-]?1|teboil|gulf)([^a-z0-9]|$)",i]`;
  return `[out:json][timeout:25];(nwr["amenity"="fuel"]["fuel:octane_95"="yes"]["fuel:octane_98"="yes"]["fuel:diesel"="yes"](${b});nwr${abc}["fuel:octane_95"!="no"](${b});nwr${abc}["fuel:octane_98"!="no"](${b}););out center tags 600;`;
}

// Which logo a station gets, from its name, brand and operator tags.
export function fuelBrand(tags = {}) {
  const text = `${tags.name ?? ""} ${tags.brand ?? ""} ${tags.operator ?? ""}`
    .toLowerCase()
    .replace(/[._-]/g, " ");
  if (/(^|[^a-z0-9])seo([^a-z0-9]|$)/.test(text)) return "seo";
  if (/(^|[^a-z0-9])neste([^a-z0-9]|$)/.test(text)) return "neste";
  if (/(^|[^a-z0-9])st ?1([^a-z0-9]|$)/.test(text)) return "st1";
  if (/(^|[^a-z0-9])abc([^a-z0-9]|$)/.test(text)) return "abc";
  if (/(^|[^a-z0-9])teboil([^a-z0-9]|$)/.test(text)) return "teboil";
  if (/(^|[^a-z0-9])gulf([^a-z0-9]|$)/.test(text)) return "gulf";
  return "other";
}

// Overpass JSON -> [{ id, lat, lon, name, brand }]
export function fuelFromOverpass(data) {
  const out = [];
  for (const e of data?.elements || []) {
    const lat = e.lat ?? e.center?.lat,
      lon = e.lon ?? e.center?.lon;
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    const tags = e.tags || {};
    out.push({
      id: `${e.type}/${e.id}`,
      lat,
      lon,
      name: String(tags.name || tags.brand || tags.operator || "").slice(0, 60),
      brand: fuelBrand(tags),
    });
  }
  return out;
}

// ---- Rally style pace notes -------------------------------------------------
// Corners are read from the route geometry: "Left 4 tightens into right 2".
// Grades follow the rally scale: hairpin, then 1 (very tight) to 5 (fast);
// anything gentler than 5 is not called.
// Finnish rally notes use a finer scale for the gentle corners (index into
// PACE_FI.grades): 0 serpo ... 4 eri as the numeric grades 0-4, then
// 5 helppo miinus (110-130 m radius), 6 helppo (130-150), 7 helppo plus
// (150-170), 8 täys miinus (170-210), 9 täys (210 m and more).
export function paceGradeFi(radiusM, angleDeg = 0) {
  const g = paceGrade(radiusM, angleDeg);
  if (g <= 4) return g;
  if (radiusM < 130) return 5;
  if (radiusM < 150) return 6;
  if (radiusM < 170) return 7;
  if (radiusM < 210) return 8;
  return 9;
}
// The same for a numeric (English) grade, when only that is known.
const PACE_GRADE_TO_FI = [0, 1, 2, 3, 4, 6, 9];
const PACE_STEP_M = 10,
  PACE_MIN_TURN_DEG = 2.3, // per 10 m, i.e. a radius under ~250 m
  PACE_MIN_ANGLE_DEG = 25,
  PACE_CHAIN_GAP_M = 60,
  PACE_STRAIGHT_M = 1000; // a straight longer than this is called
const wrapDeg = (d) => ((d + 540) % 360) - 180;

// Points every PACE_STEP_M metres along the route: [[lon, lat], ...]
function resampleRoute(coords, cumulative) {
  const total = cumulative[cumulative.length - 1] || 0,
    out = [];
  let seg = 0;
  for (let s = 0; s <= total; s += PACE_STEP_M) {
    while (seg < coords.length - 2 && cumulative[seg + 1] < s) seg++;
    const len = cumulative[seg + 1] - cumulative[seg] || 1,
      t = Math.min(1, Math.max(0, (s - cumulative[seg]) / len));
    out.push([
      coords[seg][0] + (coords[seg + 1][0] - coords[seg][0]) * t,
      coords[seg][1] + (coords[seg + 1][1] - coords[seg][1]) * t,
    ]);
  }
  return out;
}

export function paceGrade(radiusM, angleDeg = 0) {
  if (angleDeg >= 135 || radiusM < 15) return 0; // hairpin
  if (radiusM < 30) return 1;
  if (radiusM < 45) return 2;
  if (radiusM < 70) return 3;
  if (radiusM < 110) return 4;
  if (radiusM < 170) return 5;
  return 6;
}

// [{ at, end, dir: "left"|"right", grade, mods: ["tightens"|"tightensHard"|"opens"|"long"|"longer"|"longest"],
//    parts: [{ dir, grade, mods }] }] ordered along the route (metres).
export function paceNotes(coords, cumulative, lang = "en") {
  if (!Array.isArray(coords) || coords.length < 3) return [];
  const pts = resampleRoute(coords, cumulative);
  if (pts.length < 6) return [];
  const bear = [];
  for (let i = 0; i + 1 < pts.length; i++)
    bear.push(bearingDegrees(pts[i], pts[i + 1]));
  const raw = [];
  for (let i = 0; i + 1 < bear.length; i++)
    raw.push(wrapDeg(bear[i + 1] - bear[i]));
  // Light smoothing over three samples.
  const turn = raw.map((_, i) => {
    const a = raw[i - 1] ?? raw[i],
      c = raw[i + 1] ?? raw[i];
    return (a + raw[i] + c) / 3;
  });
  const corners = [];
  let cur = null,
    gap = 0;
  const close = () => {
    if (cur && cur.angle >= PACE_MIN_ANGLE_DEG) corners.push(cur);
    cur = null;
    gap = 0;
  };
  for (let i = 0; i < turn.length; i++) {
    const t = turn[i],
      sign = Math.sign(t);
    if (Math.abs(t) >= PACE_MIN_TURN_DEG) {
      if (cur && cur.sign !== sign) close();
      if (!cur) cur = { sign, from: i, to: i, angle: 0, radii: [] };
      cur.to = i;
      cur.angle += Math.abs(t);
      cur.radii.push(PACE_STEP_M / ((Math.abs(t) * Math.PI) / 180));
      gap = 0;
    } else if (cur && ++gap > 2) close();
    else if (cur) cur.angle += Math.abs(t);
  }
  close();
  const notes = corners.map((c) => {
    const radius = Math.min(...c.radii),
      half = Math.max(1, Math.floor(c.radii.length / 2)),
      avg = (a) => a.reduce((x, y) => x + y, 0) / (a.length || 1),
      r1 = avg(c.radii.slice(0, half)),
      r2 = avg(c.radii.slice(half)),
      length = (c.to - c.from + 1) * PACE_STEP_M,
      mods = [];
    // Radius at the end half or less of the start: "kirraa pirusti" in Finnish.
    if (r2 < r1 * PACE_TIGHTENS_HARD) mods.push("tightensHard");
    else if (r2 < r1 * 0.7) mods.push("tightens");
    else if (r2 > r1 * 1.4) mods.push("opens");
    // How long the bend lasts: "pitkä" > 120 m, "pitkän pitkä" > 250 m,
    // "pirun pitkä" > 400 m (English just says "long").
    if (c.angle > 40 && length > PACE_LONG_M[0])
      mods.push(
        length > PACE_LONG_M[2]
          ? "longest"
          : length > PACE_LONG_M[1]
            ? "longer"
            : "long",
      );
    const part = {
      dir: c.sign < 0 ? "left" : "right",
      grade: paceGrade(radius, c.angle),
      fi: paceGradeFi(radius, c.angle),
      mods,
    };
    return {
      at: c.from * PACE_STEP_M,
      end: (c.to + 1) * PACE_STEP_M,
      ...part,
      parts: [part],
    };
  });
  // English uses its established numeric 1–5 scale. Finnish uses a word scale,
  // which also includes the gentlest called corner as "täys".
  const maxGrade = normalizePromptLang(lang) === "fi" ? 6 : 5;
  // Chain the corners that follow close.
  const out = [];
  for (const n of notes) {
    if (n.grade > maxGrade) continue;
    const prev = out[out.length - 1];
    if (prev && n.at - prev.end <= PACE_CHAIN_GAP_M && prev.parts.length < 3) {
      prev.parts.push(n.parts[0]);
      prev.end = n.end;
    } else out.push(n);
  }
  // Long straights: announced where the straight opens, i.e. where the
  // previous corner (of any grade) ends.
  const total = cumulative?.[cumulative.length - 1] ?? pts.length * PACE_STEP_M;
  let from = 0;
  const straights = [];
  for (const n of [...notes, { at: total, end: total }]) {
    if (n.at - from > PACE_STRAIGHT_M && from > 0)
      straights.push({
        at: from,
        end: n.at,
        kind: "straight",
        length: n.at - from,
        parts: [],
      });
    from = n.end;
  }
  return [...out, ...straights].sort((a, b) => a.at - b.at);
}

export const PACE_LONG_M = [120, 250, 400];
const PACE_LONG_MODS = ["long", "longer", "longest"];
const PACE_FI = {
  straight: "Kutosta pyytää ja puita!",
  roundabout: "liikenneympyrä",
  ahead: "suoraan",
  left: "vasen",
  right: "oikee",
  // Curve classes as on vauhtimurot.blogspot.com/p/rallinuotit.html, from the
  // tightest (grade 0) to the gentlest: Täys, Helppo, Eri, Koo, Nopee, Hidas, Serpo.
  grades: [
    "serpo",
    "hidas",
    "nopee",
    "koo",
    "eri",
    "helppo miinus",
    "helppo",
    "helppo plus",
    "täys miinus",
    "täys",
  ],
  tightens: "kirraa",
  tightensHard: "kirraa pirusti",
  opens: "aukee",
  long: "pitkä",
  longer: "pitkän pitkä",
  longest: "pirun pitkä",
  into: "heti",
};
export function paceNoteText(note, distance, lang = "en") {
  const fi = normalizePromptLang(lang) === "fi";
  // Finnish only; English says nothing about straights.
  if (note.kind === "straight") return fi ? PACE_FI.straight : "";
  // English keeps one word for any tightening; Finnish tells "kirraa" from
  // "kirraa pirusti" (tightens a lot).
  const w = (k) => (fi ? PACE_FI[k] : k === "tightensHard" ? "tightens" : k),
    part = (p) => {
      if (p.dir === "straight") return `${w("roundabout")} ${w("ahead")}`;
      const lengthMod = PACE_LONG_MODS.filter((m) => p.mods.includes(m)).pop();
      if (!fi)
        return [
          p.grade === 0 ? `${w(p.dir)} hairpin` : `${w(p.dir)} ${p.grade}`,
          ...(lengthMod ? ["long"] : []),
          ...p.mods.filter((m) => !PACE_LONG_MODS.includes(m)).map(w),
        ].join(" ");
      const length = lengthMod ? `${PACE_FI[lengthMod]} ` : "",
        modifiers = p.mods.filter((m) => !PACE_LONG_MODS.includes(m)).map(w),
        word = PACE_FI.grades[p.fi ?? p.grade] || PACE_FI.grades[9];
      return [`${length}${w(p.dir)} ${word}`, ...modifiers].join(" ");
    };
  const d =
    distance >= 100
      ? Math.round(distance / 50) * 50
      : Math.round(distance / 10) * 10;
  const body = note.parts.map(part).join(`, ${w("into")} `);
  // Finnish: the bend first, then how far: "Vasen täys miinus 100".
  if (fi) return `${body[0].toUpperCase()}${body.slice(1)} ${d}`;
  return `${d}, ${body}`;
}

export const PACE_LEAD_S = 7,
  PACE_TIGHTENS_HARD = 0.5,
  PACE_MIN_LEAD_M = 120,
  PACE_MAX_LEAD_M = 350,
  PACE_MIN_CALL_M = 35,
  PACE_NEAR_TURN_M = 70,
  PACE_STRAIGHT_LATE_M = 250,
  PACE_STRAIGHT_MIN_KMH = 80; // a straight is only called when riding this fast
const TURN_PACE_PARTS = new Map([
  [0, { dir: "left", grade: 2 }],
  [1, { dir: "right", grade: 2 }],
  [2, { dir: "left", grade: 1 }],
  [3, { dir: "right", grade: 1 }],
  [4, { dir: "left", grade: 4 }],
  [5, { dir: "right", grade: 4 }],
  [12, { dir: "left", grade: 5 }],
  [13, { dir: "right", grade: 5 }],
]);
// The note to read now, or null. `fired` (a Set of note.at) is updated: notes
// already passed, too close to call, or next to a spoken turn instruction
// (maneuverMeters) are marked silently so they are never read late.
export function paceAlert(notes, along, speedMs, fired, maneuverMeters = []) {
  const lead = Math.min(
    PACE_MAX_LEAD_M,
    Math.max(
      PACE_MIN_LEAD_M,
      (Number(speedMs) > 1 ? speedMs : 15) * PACE_LEAD_S,
    ),
  );
  for (const n of notes) {
    if (fired.has(n.at)) continue;
    const straight = n.kind === "straight",
      d = n.at - along;
    if (d > (straight ? 0 : lead)) break;
    // A straight is only called at speed (80 km/h or more); while slower it
    // stays open, so speeding up within the first PACE_STRAIGHT_LATE_M still
    // calls it.
    if (
      straight &&
      d >= -PACE_STRAIGHT_LATE_M &&
      !(Number(speedMs) * 3.6 >= PACE_STRAIGHT_MIN_KMH)
    )
      continue;
    fired.add(n.at);
    // A straight is called as it opens, but not when it is already well under way.
    if (straight ? d < -PACE_STRAIGHT_LATE_M : d < PACE_MIN_CALL_M) continue;
    if (maneuverMeters.some((m) => Math.abs(m - n.at) <= PACE_NEAR_TURN_M))
      continue;
    return { note: n, distance: d };
  }
  return null;
}

// Add an ORS maneuver as a rally bend when the route geometry did not already
// produce a pace note for that corner. This replaces the suppressed spoken
// turn instruction with one rally-style call without duplicating bend notes.
export function mergeTurnPaceNotes(notes, steps, coords, cumulative) {
  const merged = notes.slice(),
    total = cumulative?.[cumulative.length - 1] ?? 0;
  for (const step of steps || []) {
    const type = Number(step.type),
      at = Number(step._startMeters);
    if (!TURN_TYPES.includes(type) || !Number.isFinite(at)) continue;
    if (
      merged.some(
        (note) =>
          note.kind !== "straight" &&
          at >= note.at - PACE_NEAR_TURN_M &&
          at <= (note.end ?? note.at) + PACE_NEAR_TURN_M,
      )
    )
      continue;

    let part = TURN_PACE_PARTS.get(type);
    if (!part && coords?.length > 1 && cumulative?.length === coords.length) {
      // Roundabouts and U-turns do not have a left/right type in ORS. Read the
      // route's actual bearing change around the maneuver to choose a side.
      const before = routePointAt(coords, cumulative, Math.max(0, at - 25), {
          i: 0,
        }).bearing,
        after = routePointAt(coords, cumulative, Math.min(total, at + 25), {
          i: 0,
        }).bearing,
        delta = wrapDeg(after - before);
      if (Math.abs(delta) >= 5)
        part = {
          dir: delta < 0 ? "left" : "right",
          grade: type === 9 ? 0 : 3,
        };
      // Straight through a roundabout: still called, there is something to
      // give way to and the exit is not the first one.
      else if (type === 7) part = { dir: "straight", grade: 0 };
    }
    if (!part) continue;
    merged.push({
      at,
      end: at,
      kind: "turn",
      dir: part.dir,
      grade: part.grade,
      mods: [],
      parts: [{ ...part, fi: PACE_GRADE_TO_FI[part.grade] ?? 9, mods: [] }],
    });
  }
  return merged.sort((a, b) => a.at - b.at);
}

// Google Maps URL that opens Street View at a point (no API key needed; the
// Google Maps app or a browser tab takes over).
export function streetViewUrl(lat, lon) {
  const f = (v) => (+v).toFixed(6);
  return `https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=${f(lat)},${f(lon)}`;
}

// Remaining distance for the finish box: full kilometers from 10 km up,
// 100 m resolution (one decimal) below that.
export function formatKmLeft(meters) {
  const km = Math.max(0, meters) / 1000;
  const tenth = Math.round(km * 10) / 10;
  return tenth >= 10 ? String(Math.round(km)) : tenth.toFixed(1);
}

// Place-search results come ordered by text score plus a boost for nearness to
// the search focus point, so a street, venue or small place whose name merely
// contains the query ("Helsinginkatu", a pub "Helsinki") can outrank the city
// itself when the rider is somewhere else. Results whose name is exactly the
// query come first, and among those towns and cities before streets and
// venues. The order is otherwise kept (stable).
const PLACE_ADMIN_LAYERS = [
  "locality",
  "localadmin",
  "county",
  "macrocounty",
  "region",
  "macroregion",
  "country",
];
const placeKey = (s) =>
  String(s ?? "")
    .normalize("NFC")
    .trim()
    .toLowerCase();
// A city's own point is the centre of its whole area (for Helsinki that is
// 4.5 km north-east of the centre, by Vallila), a poor place to start a route.
// Finnish stations and the like are named after the city ("Helsinki" = the
// central railway station), so a place named exactly as typed that lies within
// PLACE_CENTRE_KM of the city's point is the better "centre" and comes first.
export const PLACE_CENTRE_KM = 20;
const placePoint = (f) => {
  const c = f?.geometry?.coordinates;
  return Array.isArray(c) && Number.isFinite(c[0]) && Number.isFinite(c[1])
    ? [Number(c[0]), Number(c[1])]
    : null;
};
export function rankPlaces(features, query) {
  const q = placeKey(query);
  if (!q || !Array.isArray(features)) return features || [];
  const exact = (f) => placeKey(f?.properties?.name) === q,
    isCity = (f) => exact(f) && PLACE_ADMIN_LAYERS.includes(f.properties.layer),
    cityPoints = features.filter(isCity).map(placePoint).filter(Boolean),
    inCity = (f) => {
      const pt = placePoint(f);
      return (
        pt && cityPoints.some((c) => haversine(c, pt) <= PLACE_CENTRE_KM * 1000)
      );
    };
  const score = (f) => {
    const p = f?.properties || {};
    const names = [p.name, p.locality, p.localadmin, p.county, p.region].map(
      placeKey,
    );
    if (exact(f) && !isCity(f) && inCity(f)) return 0; // the station, the centre
    if (isCity(f)) return 1;
    if (exact(f)) return 2;
    return names.includes(q) ? 3 : 4;
  };
  return features
    .map((f, i) => ({ f, i, s: score(f) }))
    .sort((a, b) => a.s - b.s || a.i - b.i)
    .map((x) => x.f);
}

// Searching a street name alone ("Pestuukuja") finds the street, not its house
// numbers. These are the numbered addresses of that street from an address
// search (same street name, same municipality), in house-number order, so the
// list can offer "Pestuukuja 1", "Pestuukuja 2" ... under the street itself.
export function addressesOnStreet(features, street, max = 12) {
  const p0 = street?.properties || {},
    name = placeKey(p0.name || p0.street),
    town = (p) =>
      placeKey(p.locality || p.localadmin || p.county || p.region || "");
  if (!name || !Array.isArray(features)) return [];
  const num = (n) => {
    const m = String(n ?? "").match(/^(\d+)\s*([a-zA-Zäöå]?)/);
    return m ? [Number(m[1]), m[2].toLowerCase()] : null;
  };
  return features
    .filter((f) => {
      const p = f?.properties || {};
      return (
        p.housenumber &&
        placeKey(p.street) === name &&
        (!town(p0) || !town(p) || town(p) === town(p0)) &&
        placePoint(f)
      );
    })
    .map((f) => ({ f, n: num(f.properties.housenumber) }))
    .filter((x) => x.n)
    .sort((a, b) => a.n[0] - b.n[0] || (a.n[1] < b.n[1] ? -1 : 1))
    .filter(
      (x, i, a) =>
        a.findIndex(
          (y) => y.f.properties.housenumber === x.f.properties.housenumber,
        ) === i,
    )
    .slice(0, max)
    .map((x) => x.f);
}

// The service often lists one place twice: as a venue and as a locality or
// neighbourhood ("Helsinki, Suomi" for the railway station and for the city,
// "Kamppi", "Tampere", ...). The suggestions show the same text, so the first
// (best ranked) is kept and a later one with the same label within
// PLACE_DUPLICATE_KM is dropped. Same label far apart (two different places
// with one name) both stay.
export const PLACE_DUPLICATE_KM = 30;
// Compared as the reader sees it: case, accents' composition, spacing and
// punctuation ("Tampere,  Suomi" / "Tampere, Suomi.") make no difference.
const looseKey = (s) =>
  placeKey(s)
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
export function dedupePlaces(places) {
  const kept = [];
  for (const p of places || []) {
    const key = looseKey(p?.label || p?.name);
    const dup = kept.some(
      (k) =>
        looseKey(k.label || k.name) === key &&
        haversine([k.lon, k.lat], [p.lon, p.lat]) <= PLACE_DUPLICATE_KM * 1000,
    );
    if (!dup) kept.push(p);
  }
  return kept;
}

// Finnish speed limit signs (C32) drawn as SVG for these limits; any other
// limit (15, 90, 110, ...) keeps the plain CSS sign.
export const LIMIT_SIGNS = [10, 20, 30, 40, 50, 60, 70, 80, 100, 120];
export function limitSignSrc(limit) {
  const n = Number(limit);
  return LIMIT_SIGNS.includes(n) ? `./assets/speed-limit/${n}.svg` : null;
}

// ---- Snapping an imported GPX track to roads, in a few paced passes ----------
// The router takes 50 waypoints per request. The track is reduced to
// passes x 50 - (passes - 1) points (sharing the points where the passes meet),
// each pass is one request, and there is a pause between the passes so the
// router's per-minute limit is never in danger.

export const TRACK_PASSES = 3;
export const TRACK_PASS_POINTS = 50;
export const TRACK_PASS_GAP_MS = 12000;
export const trackRoutePoints = (passes = TRACK_PASSES) =>
  passes * (TRACK_PASS_POINTS - 1) + 1;

// Pieces of at most `size` points; each piece starts at the last point of the
// one before.
export function chunkTrack(points, size = TRACK_PASS_POINTS) {
  const out = [];
  for (let i = 0; i < points.length - 1; i += size - 1)
    out.push(points.slice(i, Math.min(points.length, i + size)));
  return out;
}

// One GeoJSON route out of several that follow each other.
export function joinRoutes(routes) {
  const coordinates = [],
    steps = [];
  let distance = 0,
    duration = 0;
  for (const r of routes) {
    const f = r.features[0],
      offset = coordinates.length ? coordinates.length - 1 : 0,
      line = f.geometry.coordinates;
    coordinates.push(...(coordinates.length ? line.slice(1) : line));
    distance += f.properties.summary.distance;
    duration += f.properties.summary.duration;
    for (const seg of f.properties.segments || [])
      for (const s of seg.steps || [])
        steps.push({
          ...s,
          way_points: Array.isArray(s.way_points)
            ? s.way_points.map((w) => w + offset)
            : s.way_points,
        });
  }
  return {
    type: "FeatureCollection",
    features: [
      {
        type: "Feature",
        properties: {
          summary: { distance, duration },
          segments: [{ distance: distance * 1000, duration, steps }],
        },
        geometry: { type: "LineString", coordinates },
      },
    ],
  };
}

// Routes `points` (already reduced) through `request(piece)` one pass at a
// time with `gapMs` between the passes that really call the router (answers
// found in `cache` cost nothing and need no pause). A busy router (429 / 5xx)
// is waited out once per pass. `onPass(done, total)` is told before each pass;
// `isStale()` stops the work when a newer build has taken over.
export async function routeTrackPasses(
  points,
  request,
  {
    size = TRACK_PASS_POINTS,
    gapMs = TRACK_PASS_GAP_MS,
    cache,
    keyOf = (piece) => piece.map((p) => `${p.lon},${p.lat}`).join(";"),
    onPass,
    isStale,
    wait,
  } = {},
) {
  const sleep = wait || ((ms) => new Promise((r) => setTimeout(r, ms))),
    pieces = chunkTrack(points, size),
    routes = [];
  let called = false;
  for (let i = 0; i < pieces.length; i++) {
    if (isStale?.()) throw Error("Superseded");
    onPass?.(i + 1, pieces.length);
    const key = cache ? keyOf(pieces[i]) : null;
    if (key && cache.has(key)) {
      routes.push(cache.get(key));
      continue;
    }
    if (called) await sleep(gapMs);
    if (isStale?.()) throw Error("Superseded");
    let route;
    try {
      route = await request(pieces[i]);
    } catch (e) {
      if (e instanceof TypeError || !/429|rate|quota|HTTP 5/i.test(e?.message))
        throw e;
      await sleep(Math.max(gapMs, 20000)); // let the minute pass, then once more
      if (isStale?.()) throw Error("Superseded");
      route = await request(pieces[i]);
    }
    called = true;
    if (key) {
      cache.set(key, route);
      while (cache.size > 12) cache.delete(cache.keys().next().value);
    }
    routes.push(route);
  }
  return routes.length === 1 ? routes[0] : joinRoutes(routes);
}
