// The zoom the rider chose is remembered per base map: "idle" when standing or
// viewing, "nav" while navigating or moving in idle mode.
import { ZOOM_KEY } from "./config.js";

export function createZoomMemory(currentMap) {
  let memory = {};
  try {
    memory = JSON.parse(localStorage.getItem(ZOOM_KEY) || "{}") || {};
  } catch {}
  return {
    get(kind) {
      const z = Number(memory[currentMap()]?.[kind]);
      return Number.isFinite(z) && z >= 1 && z <= 19 ? z : null;
    },
    set(kind, zoom) {
      if (!Number.isFinite(zoom)) return;
      const key = currentMap();
      memory[key] = {
        ...memory[key],
        [kind]: Math.min(19, Math.max(1, Math.round(zoom * 100) / 100)),
      };
      try {
        localStorage.setItem(ZOOM_KEY, JSON.stringify(memory));
      } catch {}
    },
  };
}
