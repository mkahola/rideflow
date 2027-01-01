// Web Worker: reads and reduces GPX data away from the UI thread.
import { analyseGpx } from "./gpx.js";
import { sampleGpxPoints } from "./nav-core.js";

export const OPS = {
  analyse: ({ text, fileName }) => analyseGpx(text, fileName),
  reduce: ({ points, max }) => sampleGpxPoints(points, max),
};

self.onmessage = (e) => {
  const { id, op, args } = e.data;
  try {
    self.postMessage({ id, result: OPS[op](args) });
  } catch (err) {
    self.postMessage({ id, error: err?.message || String(err) });
  }
};
