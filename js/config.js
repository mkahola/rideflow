// App configuration: endpoints, base maps, storage keys and tuning constants.
export const ORS_PROXY = "https://ors-proxy.mika-kahola.workers.dev";
// Two base maps. Street: MapTiler Topo (OpenStreetMap until a key is set). Topographic: the National Land Survey
// of Finland's Maastokartta, served through the Worker (which holds the API
// key). The open NLS tiles stop at zoom 16; closer views scale those tiles up.
// MapTiler Topo (https://cloud.maptiler.com): the street map in 2D (raster
// tiles) and in 3D (vector style). Paste your MapTiler API key here and, in the
// MapTiler account, restrict it to the host(s) the app runs on (the key is
// visible in the page, so the restriction is what protects it). While the key is
// empty the app keeps using OpenStreetMap / OpenFreeMap.
export const MAPTILER_KEY = "y8bZoLFNgiCQT17iyiKa";
export const MAPTILER_MAP = "openstreetmap";
export const MAPTILER_MAP_DARK = "openstreetmap-dark";
export const MAPTILER_MAP_3D = "topo-v4";
export const MAPTILER_MAP_3D_DARK = "topo-v4-dark";
export const MAPTILER_ATTRIBUTION =
  '<a href="https://www.maptiler.com/copyright/" target="_blank" rel="noopener">© MapTiler</a> ' +
  '<a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">© OpenStreetMap contributors</a>';
// 512 px (@2x) images in 256 px tiles: sharp on phone screens.
export const maptilerTileUrl = (key = MAPTILER_KEY) =>
  `https://api.maptiler.com/maps/${MAPTILER_MAP}/256/{z}/{x}/{y}@2x.png?key=${encodeURIComponent(key)}`;
export const maptiler3DTileUrl = (key = MAPTILER_KEY) =>
  `https://api.maptiler.com/maps/${MAPTILER_MAP_3D}/256/{z}/{x}/{y}@2x.png?key=${encodeURIComponent(key)}`;
export const maptilerStyleUrl = (night = false, key = MAPTILER_KEY) =>
  `https://api.maptiler.com/maps/${night ? MAPTILER_MAP_DARK : MAPTILER_MAP}/style.json?key=${encodeURIComponent(key)}`;
export const maptiler3DStyleUrl = (night = false, key = MAPTILER_KEY) =>
  `https://api.maptiler.com/maps/${night ? MAPTILER_MAP_3D_DARK : MAPTILER_MAP_3D}/style.json?key=${encodeURIComponent(key)}`;
// Elevation tiles (Mapbox-style RGB) for clamping the 3D view's markers to the
// ground when the map style brings no terrain of its own.
export const maptilerTerrainUrl = (key = MAPTILER_KEY) =>
  `https://api.maptiler.com/tiles/terrain-rgb-v2/tiles.json?key=${encodeURIComponent(key)}`;
export const BASE_MAPS = {
  street: MAPTILER_KEY
    ? {
        label: "Street map",
        url: maptilerTileUrl(),
        options: {
          maxZoom: 19,
          crossOrigin: "anonymous",
          attribution: MAPTILER_ATTRIBUTION,
        },
        navMinZoom: 17,
      }
    : {
        label: "Street map",
        url: "https://tile.openstreetmap.de/{z}/{x}/{y}.png",
        options: { maxZoom: 19, attribution: "© OpenStreetMap contributors" },
        navMinZoom: 17,
      },
  topo: {
    label: "Maastokartta",
    url: `${ORS_PROXY}/tiles/{z}/{x}/{y}.png`,
    options: {
      maxZoom: 19,
      maxNativeZoom: 16,
      crossOrigin: "anonymous", // the Worker only answers requests with an Origin
      attribution: "Maastokartta © Maanmittauslaitos (NLS Finland)",
    },
    navMinZoom: 16,
  },
  // The street map as a tilted 3D view (MapLibre + OpenFreeMap, see
  // js/map3d.js). The flat street map shows while it loads and if it cannot.
  street3d: {
    label: "Street map 3D",
    url: maptiler3DTileUrl(),
    three: true,
    options: {
      maxZoom: 19,
      attribution: MAPTILER_ATTRIBUTION,
    },
    navMinZoom: 18,
  },
};
export const MAP_KEY = "rideflow-basemap";
export const HOME_KEY = "kafferacer-home"; // the saved home address
export const REROUTE_AFTER_FIXES = 5;
export const REROUTE_COOLDOWN_MS = 20000;
export const ARRIVAL_M = 30;
export const TURN_BANNER_M = 500; // the turn instruction box shows this close to a turn
export const TURN_ZOOM_DELTA = 1; // zoom in this many levels near a turn (capped at 19)
export const IDLE_ZOOM = 16; // default zoom when not navigating
export const ZOOM_KEY = "kafferacer-zoom";
export const PROMPT_LANG_KEY = "rideflow-prompt-lang",
  PROMPT_OPTIONS = ["en", "fi", "en-rally", "fi-rally"];
export const ROUTE_OPTS_KEY = "rideflow-route-options";
export const OVERPASS_DIRECT = [
  "https://overpass-api.de/api/interpreter",
  "https://overpass.kumi.systems/api/interpreter",
  "https://overpass.private.coffee/api/interpreter",
  "https://overpass.openstreetmap.fr/api/interpreter",
  //  "https://maps.mail.ru/osm/tools/overpass/api/interpreter",
];
export const FUEL_MIN_ZOOM = 11,
  FUEL_MAX_SHOWN = 150,
  FUEL_LOGOS = {
    abc: "./assets/fuel-abc.svg",
    gulf: "./assets/fuel-gulf.png",
    neste: "./assets/fuel-neste.png",
    seo: "./assets/fuel-seo.jpg",
    st1: "./assets/fuel-st1.png",
    teboil: "./assets/fuel-teboil.png",
    other: "./assets/fuel-station.svg",
  },
  FUEL_BRAND_NAMES = {
    abc: "ABC",
    gulf: "Gulf",
    neste: "Neste",
    seo: "SEO",
    st1: "ST1",
    teboil: "Teboil",
  };
// Free riding looks up the roads in a circle around the rider, not just under
// the rider: at motorway speed the answer would otherwise arrive after the
// road is behind. A new circle is asked for before the rider reaches its edge.
export const IDLE_WAYS_RADIUS_M = 1500,
  IDLE_LIMIT_NEAR_M = 250, // no limit known here: look again after this far
  IDLE_LIMIT_REFRESH_M = 700,
  IDLE_LIMIT_RETRY_MS = 10000;
// Group ride: storage keys, how often the position is sent, and how long a
// silent rider stays on the map.
export const GROUP_KEY = "kafferacer-group",
  RIDER_KEY = "kafferacer-rider-id",
  GROUP_SEND_MS = 1000,
  GROUP_STALE_SHOW_MS = 15 * 60 * 1000;
// Navigation camera: the rider arrow rests at 75% of the screen height (25%
// above the bottom). The map follows as soon as the arrow drifts more than this
// share of the screen height away from there, so it never gets near 50% from
// the bottom (a drift of 25%). Standing still allows more, to ignore GPS jitter.
export const NAV_FOLLOW_MOVING = 0.01,
  NAV_FOLLOW_STILL = 0.12,
  NAV_PAN_MS = 1000; // one fix per second: a steady, linear scroll
// Intercom on/off (kept between launches)
export const INTERCOM_KEY = "kafferacer-intercom";
