# RIDEFLOW

Browser-based motorcycle route planning and turn-by-turn navigation. A static
PWA: no build step, no framework.

- Plan a route by tapping the map, searching places or importing a GPX file.
- Voice prompts, speed display, screen wake lock, fullscreen on Android and an
  automatic night theme while riding.
- Automatic rerouting when you leave the route; arrival announcement.
- Route options: avoid highways, toll roads, ferries.
- Offline app shell and cached map tiles (service worker).
- A built-in simulator (30 km/h, `SIM_SPEED_KMH` in `js/app.js`) for trying navigation without riding.

## Layout

| Path | Purpose |
| --- | --- |
| `rideflow.html` | The app page (`index.html` just redirects to it) |
| `css/app.css` | Styles |
| `js/app.js` | UI, map, GPS and navigation loop (ES module) |
| `js/nav-core.js` | Pure helpers: geometry, snapping, step maths, speech bands |
| `sw.js` | Service worker: app shell, tile cache |
| `worker/ors-proxy.js` | Reference Cloudflare Worker in front of OpenRouteService |
| `tests/` | `node:test` unit tests and an end-to-end navigation smoke test |

## Run locally

```sh
npm run serve        # or any static server, e.g. python3 -m http.server
npm test             # unit tests + navigation smoke test (Node 20+)
```

Geolocation, wake lock and the service worker need HTTPS or `localhost`.

## Configuration

`ORS_PROXY` at the top of `js/app.js` is the base URL of the proxy that
forwards routing (`/v2/directions/driving-car/geojson`) and place-search
(`/geocode/autocomplete`, `/geocode/search`) requests to OpenRouteService, so
the API key never ships to the browser. If you change the proxy host, also
update `connect-src` in the Content-Security-Policy `<meta>` in
`rideflow.html`.

`worker/ors-proxy.js` is a reference implementation that restricts callers by
`Origin`, whitelists paths and parameters and supports an optional rate limit.
It is untested: review and deploy it deliberately.

Place search is currently restricted to Finland (`boundary.country=FI`,
`lang=fi` in `requestPlaceSearch`).

## Notes

- Routing uses the ORS `driving-car` profile. ORS has no motorcycle profile, so
  there is no "curvy roads" option; avoid-highways/tolls/ferries are supported.
- Leaflet and the rotation plugin load from unpkg without Subresource
  Integrity hashes. Pin the plugin version and add `integrity` attributes (or
  self-host the files and list them in `sw.js`) before relying on this in
  production.
- Heading-up map rotation depends on the `leaflet-rotate` plugin exposing
  `map.setHeading`; if it does not, the map simply stays north-up.
- Bump `VERSION` in `sw.js` whenever a cached shell file changes.
- While navigating, the map element is made larger than the screen (see the
  end of `css/app.css`) so rotating it with your heading never shows blank
  corners; the camera maths in `js/app.js` use the visible screen size
  (`visibleMapSize()`). Default navigation zoom is `NAV_MIN_ZOOM` and the zoom
  change near turns is `TURN_ZOOM_DELTA` (0 = none).
