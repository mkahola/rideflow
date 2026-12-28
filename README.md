# Kafferacer (RIDEFLOW)

Browser-based motorcycle route planning and turn-by-turn navigation. A static
PWA: no build step, no framework.

- Plan a route by tapping the map, searching places or importing a GPX file.
- Voice prompts, speed display, screen wake lock, fullscreen on Android and an
  automatic night theme while riding.
- Rally voice mode calls ORS maneuvers as graded pace notes, merging nearby
  route-geometry bends so each corner is announced once. In the rally modes the
  voice says only these notes and the warnings (speed cameras, off route, no
  signal); rerouting, new route, back on route and arrival stay silent.
- Automatic rerouting when you leave the route; arrival announcement.
- Route options: avoid highways, toll roads, ferries.
- Offline app shell and cached map tiles (service worker).

## Layout

| Path                              | Purpose                                                                                                                                                                                           |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `rideflow.html`                   | The app page (`index.html` just redirects to it)                                                                                                                                                  |
| `css/app.css`                     | Styles                                                                                                                                                                                            |
| `js/app.js`                       | Wires everything together: map, route planning, GPS and the navigation loop (ES module)                                                                                                           |
| `js/config.js`                    | Configuration: Worker URL, base maps, storage keys, tuning constants                                                                                                                              |
| `js/dom.js`                       | DOM helpers (`$`, `esc`, `notify`)                                                                                                                                                                |
| `js/zoom.js`                      | Remembers the zoom the rider chose, per base map                                                                                                                                                  |
| `js/speech.js`                    | Prompt language option, speech synthesis and the rally intercom effect                                                                                                                            |
| `js/fuel.js`                      | Fuel stations: Overpass fetch, brand logos, navigate dialog                                                                                                                                       |
| `js/intercom.js`, `js/install.js` | Intercom sound effect, install prompt                                                                                                                                                             |
| `js/map3d.js`                     | Streetmap 3D: MapLibre GL canvas (MapTiler Topo or OpenFreeMap tiles, extruded buildings) that mirrors the Leaflet camera with a tilt; loaded only when chosen, falls back to the flat street map |
| `js/nav-core.js`                  | Pure helpers: geometry, snapping, step maths, speech bands                                                                                                                                        |
| `js/offline.js`                   | Offline map storage: tile download queue, saved route (Cache Storage)                                                                                                                             |
| `sw.js`                           | Service worker: app shell, tile cache, offline-map lookup                                                                                                                                         |
| `worker/ors-proxy.js`             | Reference Cloudflare Worker in front of OpenRouteService                                                                                                                                          |
| `tests/`                          | `node:test` unit tests and an end-to-end navigation smoke test                                                                                                                                    |

## Group ride

Menu → **Group ride**: enter a group name and a nickname (letters of any alphabet, such as ä, ö and å, work) and press Join. Riders
who join the same group name see each other on the map as a light blue circle
with the nickname at 10 o'clock, joined by a black line. The app sends its
position (at most every 3 s) over a WebSocket to the Worker, where one Durable
Object (`GroupRoom`) per group keeps each rider's latest `{ rider, nick, group,
lat, lon, ts }`. When a rider connects, the Worker pushes all riders of the
group, then every update. Leaving (or 30 min of silence) removes the rider.

**Intercom.** Tick _Intercom_ in the group box (needs the microphone). Voice is
sent as 16 kHz mu-law frames of 40 ms over the same WebSocket, only while you
speak: a voice activity detector (`js/voice-codec.js`, high-passed level over an
adaptive noise floor, 400 ms hang time, 120 ms lead-in) gates the microphone.
The Durable Object levels each speaker's stream to a steady volume
(`VoiceLeveler` in `worker/ors-proxy.js`) and sends it to every other rider with
the intercom on, never back to the speaker. The ring around a rider's circle
pulses while they talk. Nothing is recorded.

Worker setup: `wrangler.jsonc` needs the `GROUPS` Durable Object binding and
the `new_sqlite_classes: ["GroupRoom"]` migration (see `worker/wrangler.jsonc`),
then `npx wrangler deploy`. `ALLOWED_ORIGINS` also guards the WebSocket.
Anyone who knows a group name can see that group: pick a name that is hard to
guess.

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

## Maps: street, topographic and offline

The sidebar has a **Base map** switch: OpenStreetMap street map, or the
National Land Survey of Finland's **Maastokartta** (topographic). The choice is
remembered. Topographic tiles come through the Worker (`/tiles/{z}/{x}/{y}.png`)
so the NLS API key stays server side. NLS tiles stop at zoom 16; closer views
scale them up, so the default navigation zoom on that map is 16 (street: 17).

**Offline:** plan a route, open the menu and tap _Save maps for this route_. The
app downloads both Maastokartta and 2D street map tiles in corridors around the
route (about 5 km wide at overview zooms, narrowing to 250 m for street tiles
at zoom 17; roughly 30 KB per tile) into Cache Storage (`rideflow-offline-v1`)
together with the route itself. Without
signal, open the app, tap _Load saved route_ and _Navigate_: the map comes from
the saved tiles and guidance runs from the saved route. Rerouting and address
search need signal; if you leave the route offline the app tells you to follow
the highlighted route back. The saved route is used only when routing cannot be
reached and the destination matches. One route is stored at a time.

Deploying the Worker for this:

1. Create an NLS open-data API key (Maanmittauslaitos) and store it:
   `wrangler secret put NLS_API_KEY`.
2. Optional var `NLS_LAYER` (default `maastokartta`; `taustakartta` and
   `selkokartta` also exist).
3. `ALLOWED_ORIGINS` must contain the app origins, e.g.
   `https://route.planroute.fi,http://localhost:8080`. Tile requests are
   rejected without a matching `Origin` header.
4. Check the current NLS licence and terms before bulk-saving tiles, and keep
   the attribution (shown on the map) in place.

## Speed limit sign

The bottom left shows your current speed on a white rounded square, and to
its right a small EU-style sign (red ring, white disc) with the speed limit of
the road you are on, or a grey "-" when it is unknown. Limits are OSM
`maxspeed` tags: when navigation starts the app asks the Worker (`POST
/maxspeed`, which queries the public Overpass API) for the roads along the
route, matches them to the route once, and then just looks up your distance
along the route, so it works offline. _Save maps for this route_ stores the
limits with the route. Roads without a `maxspeed` tag show "-" (a gap shorter
than 250 m keeps the previous limit). Seasonal and variable limits are not
handled.

## Trying speed limits on a real road

`npm run try:speedlimits` fetches Kehä III (Kantatie 50) from OpenStreetMap and
runs the app's speed limit lookup on it, the same way navigation does (Worker
`/maxspeed`, falling back to Overpass). It prints where the limit changes, the
share of the road that has a limit at all, and writes `speedlimit-out/limits.html`
(open it in a browser: the road coloured by limit) and `limits.geojson`.

    npm run try:speedlimits                      # Kehä III, west to east
    npm run try:speedlimits -- --reverse         # east to west
    npm run try:speedlimits -- --direct          # skip the Worker, test Overpass only
    npm run try:speedlimits -- --route my.geojson --min-coverage 0.8

It needs internet access. `--origin` must be one of the Worker's
`ALLOWED_ORIGINS` (default `http://localhost:8080`); `--proxy` changes the Worker
URL. The unit tests run it against a fake network (`tests/try-speedlimits.test.js`).

## Notes

- Routing uses the ORS `driving-car` profile. ORS has no motorcycle profile, so
  there is no "curvy roads" option; avoid-highways/tolls/ferries are supported.
- Leaflet 1.9.4 and the rotation plugin (leaflet-rotate 0.3.0) are served from
  `vendor/` on the app's own host (listed in `sw.js`), so starting the app does
  not depend on a CDN. The 3D map library (MapLibre) still loads from unpkg,
  but only when the 3D map is first used. To update a library, replace its
  files in `vendor/` and bump `VERSION` in `sw.js`.
- Heading-up map rotation depends on the `leaflet-rotate` plugin exposing
  `map.setHeading`; if it does not, the map simply stays north-up.
- Bump `VERSION` in `sw.js` whenever a cached shell file changes.
- While navigating, the map element is made larger than the screen (see the
  end of `css/app.css`) so rotating it with your heading never shows blank
  corners; the camera maths in `js/app.js` use the visible screen size
  (`visibleMapSize()`). Default navigation zoom is `navMinZoom()` (per base map) and the zoom
  change near turns is `TURN_ZOOM_DELTA` (3 = three levels closer, capped at zoom 19; 0 = none).

## Traffic messages

Accidents, road closures, hazards and disruptions come from Fintraffic's
Digitraffic (`GET /traffic` in the Worker, which fetches the national list,
keeps it for 60 s and returns a compact version; no location is sent). They are
drawn as coloured pins (tap for details) and refreshed every minute. While
navigating, messages on the route are announced 3 km and 1 km ahead (voice and a
box under the camera box); plain disruptions such as roadworks are only shown in
the box, and rally modes speak only accidents and closures. The menu switch
"Traffic messages" turns it all off. Digitraffic covers the state road network
only and has no police checks. The upstream URL is `TRAFFIC_URL` in
`worker/ors-proxy.js`; the Worker must be redeployed.

## Fuel stations on the device

Fuel stations are kept per map tile (0.05 degrees, about 5.5 x 2.8 km) in the
phone's IndexedDB (`js/fuel-cache.js`). What is on screen shows from there at
once, also offline. Tiles never seen, or older than 30 days, are fetched when
the map is scrolled (16 tiles per request, from the Worker's `/fuel`, which
caches for a day), and while riding, idle or navigating, the tiles around the
rider and ahead (along the route, or 24 km along the heading) are fetched in
advance. At most 8000 tiles are kept; the oldest go first.

## Speed cameras

Fixed speed cameras (OpenStreetMap `highway=speed_camera` / `enforcement=maxspeed`)
along the route are shown on the map with a camera icon. While navigating, the
app warns 200 m before each camera and again when it is there, by voice and with a box under
the turn instruction bar that goes away once the camera has been passed. The
Worker needs the new `/cameras` endpoint (`worker/ors-proxy.js`).

Fuel stations are asked from the Worker's `/fuel` endpoint (a map box, grown to a
0.05° grid); the Worker caches Overpass answers for 24 hours. An older Worker
without `/fuel` makes the app ask Overpass directly.

Try it on Kehä III: `npm run try:speedlimits` also lists the cameras on the road
and replays a ride past them (`-- --speed 100`, `-- --no-cameras`).

## Monthly road data (speed limits and cameras without live lookups)

Looking up speed limits and cameras live from Overpass is slow and sometimes
throttled. `scripts/build-road-data.mjs` therefore precomputes them for all of
Finland as static files, once a month (Finland has summer and winter limits, and
`maxspeed:conditional` clauses that name months are resolved for the month of
the build). The country is cut into cells of 0.2 x 0.4 degrees (about 22 km);
each cell is one gzipped JSON file with the ways that have a speed limit
(geometry simplified to 2 m) and the cameras. `manifest.json` lists the cells.
The Worker serves them from an R2 bucket (`/roaddata/manifest.json`,
`/roaddata/cells/<id>.json.gz`), and the app (`js/roaddata.js`) uses them first
for a route and for free riding. It falls back to the live lookups abroad, when
a file is missing or fails to download, when there is no manifest, or when the
data is older than 45 days (a missed monthly build).

One-time setup:

1. `npx wrangler r2 bucket create rideflow-roaddata` (the name in `worker/wrangler.jsonc`), then redeploy the Worker.
2. In the Cloudflare dashboard create an R2 API token with Object Read & Write
   for that bucket.
3. In the GitHub repository add the secrets `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`,
   `R2_SECRET_ACCESS_KEY` and `R2_BUCKET` and run the **Road data** workflow once
   from the Actions tab. After that it runs by itself at 03:00 UTC on the first of
   every month (`.github/workflows/road-data.yml`).

The country is built as 24 shares (every 24th cell, so each share has a similar
mix of city and wilderness), two jobs at a time, about 1100 cells with one
Overpass request each, at least 6 s apart. A share is kept as a workflow artifact
(`road-data-shard-N`, 3 days) as soon as it is done, and the final **merge** job
puts the shares together and uploads to R2 only when all 24 are there and every
cell is covered. If Overpass is busy and a share fails, press **Re-run failed
jobs**: only the failed shares are built again, then merge and upload run. (Use
"Run workflow" for a fresh start; re-running an old run uses its old commit.)

A server that answers 429/502/503/504 is left alone for its Retry-After time (or
30 s, doubling to 5 min), a question is given up after 10 minutes, after 6 failed cells in a row the share lets Overpass rest for 15 min (it gives up only after 4 rests without a single good answer), "fetch failed" errors now say why, the gap widens by itself,
and cells that failed are tried again after the others. Only an answer that says
the question is too big splits a cell into quarters. Try a few cells locally:
`node scripts/build-road-data.mjs --out /tmp/rd --cells 300_62,300_63`
(cell ids are `floor(lat / 0.2)_floor(lon / 0.4)`; Helsinki is `300_62`), or one
share: `--part 3/24`, merged with `node scripts/merge-road-data.mjs --dir shards`.

## Hosting on Cloudflare Pages

The app is plain static files, so Cloudflare Pages can serve it straight from
this repository.

1. Cloudflare dashboard → **Workers & Pages** → **Create** → **Pages** →
   **Connect to Git** → pick `mkahola/rideflow`, branch `main`.
2. Build settings:
   - Framework preset: **None**
   - Build command: `npm run build:pages`
   - Build output directory: `dist`
   - Environment variable `NODE_VERSION` = `20`
3. **Save and Deploy.** Every push to `main` deploys again; other branches get
   preview URLs.
4. Project → **Custom domains** → **Set up a custom domain** →
   `route.planroute.fi`. With the domain's DNS in Cloudflare the record is
   added for you.
5. Turn GitHub Pages off (repo Settings → Pages) so the domain is not claimed
   twice. The `CNAME` file is only used by GitHub Pages and can then go.
6. Keep `ALLOWED_ORIGINS` of the Worker as `https://route.planroute.fi`
   (add the `*.pages.dev` address only if you want to test on it).

`scripts/build-pages.mjs` copies only the app (`rideflow.html`, `css/`, `js/`,
`assets/`, `sw.js`, the manifest and `_headers`) into `dist/` and fails if a
file the service worker caches is missing. `_headers` keeps `sw.js`, the page
and the manifest from being cached, so updates reach the phones quickly.
