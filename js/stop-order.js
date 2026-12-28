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
