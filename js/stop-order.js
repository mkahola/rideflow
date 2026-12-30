// Reordering the stops of a route. The start (index 0) never moves and nothing
// can be put in front of it; every other stop can go anywhere after it.

// A new array with the stop at `from` moved to `to`, or null when that is not
// allowed (the start, out of range, or nothing changes).
export function moveStopTo(stops, from, to) {
  const n = stops.length;
  if (!Number.isInteger(from) || !Number.isInteger(to)) return null;
  if (from < 1 || to < 1 || from >= n || to >= n || from === to) return null;
  const next = stops.slice();
  const [s] = next.splice(from, 1);
  next.splice(to, 0, s);
  return next;
}

// Where does a dragged row end up? `mids` are the vertical middles of the rows
// that stay put (all except the dragged one, in order, start first) and `y` is
// the pointer. The result is a position in the list without the dragged row,
// never 0 (the start stays first).
export function dropIndex(mids, y) {
  let at = 0;
  for (const m of mids) if (y > m) at++;
  return Math.max(1, at);
}

// Adding a stop by dragging the route. Route coordinates are GeoJSON [lon, lat].

// Index of the route vertex nearest to a point (flat-earth distance is plenty
// for picking between vertices).
export function nearestIndex(coords, lat, lon, from = 0) {
  const k = Math.cos((lat * Math.PI) / 180);
  let best = -1,
    bestD = Infinity;
  for (let i = Math.max(0, from); i < coords.length; i++) {
    const dx = (coords[i][0] - lon) * k,
      dy = coords[i][1] - lat,
      d = dx * dx + dy * dy;
    if (d < bestD) {
      bestD = d;
      best = i;
    }
  }
  return best;
}

// Where along the route each stop after the start sits (the end of its leg),
// never going backwards. Prefers the router's own leg ends when there is one
// per leg; otherwise it looks for the vertex nearest to each stop.
export function legEnds(coords, stops, segments) {
  const legs = stops.length - 1;
  if (legs < 1 || !coords?.length) return [];
  if (Array.isArray(segments) && segments.length === legs) {
    const ends = segments.map((s) => {
      const steps = s?.steps || [],
        wp = steps.length ? steps[steps.length - 1].way_points : null;
      return Array.isArray(wp) ? wp[1] : NaN;
    });
    if (ends.every(Number.isFinite)) return ends;
  }
  const ends = [];
  let from = 0;
  for (let i = 1; i < stops.length; i++) {
    const at = nearestIndex(coords, stops[i].lat, stops[i].lon, from);
    ends.push(at);
    from = at;
  }
  return ends;
}

// Position in the stop list for a stop dropped on the route at vertex `idx`:
// right after the stop that begins the leg the point lies on. Never 0.
export function insertPosition(ends, idx) {
  let before = 0;
  for (const e of ends) if (e < idx) before++;
  return Math.min(before + 1, ends.length);
}

// A new array with `stop` inserted at `index` (never before the start).
export function insertStopAt(stops, index, stop) {
  const at = Math.min(Math.max(1, index), stops.length);
  const next = stops.slice();
  next.splice(at, 0, stop);
  return next;
}
