// When to throttle the idle GPS watch. Standing still does not need a
// high-accuracy fix every second (the GNSS radio stays hot, every fix wakes the
// CPU), so after STILL_AFTER_MS below STILL_SPEED the watch drops to low
// accuracy. Fixes from that watch usually carry NO speed (network/fused
// locations), so speed alone can never end the throttling: moving is also
// recognised by distance from where it started, and the caller probes with a
// high-accuracy watch every PROBE_MS whatever happens.
export const STILL_SPEED = 1.5, // m/s, the app's "moving" threshold elsewhere
  EXIT_SPEED = 3, // m/s, ~10.8 km/h: riding again
  STILL_AFTER_MS = 5000,
  EXIT_MOVE_M = 60, // moved this far (or twice the accuracy): riding again
  PROBE_MS = 60000;

// distance(a, b) in metres between [lon, lat] points.
export function createGpsTier(distance) {
  let throttled = false,
    slowSince = null,
    anchor = null;
  const reset = () => {
    throttled = false;
    slowSince = null;
    anchor = null;
  };
  return {
    get throttled() {
      return throttled;
    },
    reset,
    // "throttle" / "live" when the watch should change tier, else null
    onFix({ speed, lat, lon, accuracy }, now) {
      const v = Number.isFinite(speed) ? speed : NaN;
      if (throttled) {
        const need = Math.max(
          EXIT_MOVE_M,
          2 * (Number.isFinite(accuracy) ? accuracy : 0),
        );
        if (
          v >= EXIT_SPEED ||
          (anchor && distance(anchor, [lon, lat]) >= need)
        ) {
          reset();
          return "live";
        }
        return null;
      }
      if (!(v < STILL_SPEED)) {
        slowSince = null; // riding, in between, or no speed: not standing
        return null;
      }
      slowSince ??= now;
      if (now - slowSince < STILL_AFTER_MS) return null;
      throttled = true;
      anchor = [lon, lat];
      slowSince = null;
      return "throttle";
    },
  };
}
