// Runs GPX work (reading a file, reducing a track) in a Web Worker so a big
// recording cannot freeze the map; falls back to doing it inline when workers
// are unavailable (old browsers, tests).

import { analyseGpx } from "./gpx.js";
import { sampleGpxPoints } from "./nav-core.js";

const INLINE = {
  analyse: ({ text, fileName }) => analyseGpx(text, fileName),
  reduce: ({ points, max }) => sampleGpxPoints(points, max),
};
let worker = null,
  nextId = 1;
const waiting = new Map();

function startWorker() {
  if (worker !== null) return worker;
  try {
    worker = new Worker(new URL("./gpx-worker.js", import.meta.url), {
      type: "module",
    });
    worker.onmessage = (e) => {
      const { id, result, error } = e.data,
        job = waiting.get(id);
      if (!job) return;
      waiting.delete(id);
      if (error) job.reject(Error(error));
      else job.resolve(result);
    };
    worker.onerror = () => {
      // The worker cannot start: do the waiting jobs inline, then stay inline.
      const jobs = [...waiting.values()];
      waiting.clear();
      worker.terminate?.();
      worker = false;
      for (const j of jobs) j.inline();
    };
  } catch {
    worker = false;
  }
  return worker;
}

function call(op, args) {
  const w = typeof Worker === "function" ? startWorker() : false,
    inline = () => Promise.resolve().then(() => INLINE[op](args));
  if (!w) return inline();
  return new Promise((resolve, reject) => {
    const id = nextId++;
    waiting.set(id, {
      resolve,
      reject,
      inline: () => inline().then(resolve, reject),
    });
    w.postMessage({ id, op, args });
  });
}

// text -> { title, points, sampled }
export const readGpxOffThread = (text, fileName = "") =>
  call("analyse", { text, fileName });
// points -> at most `max` of them, chosen to hold the router to the track
export const reduceTrackOffThread = (points, max) =>
  call("reduce", { points, max });
