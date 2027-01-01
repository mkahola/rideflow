// Reading a GPX file, without touching the page: it runs in a Web Worker (see
// gpx-worker.js) so a big recording cannot freeze the map, and inline where
// workers are missing. DOMParser does not exist in workers, so the file is read
// with a small tolerant tokenizer instead.

import { haversine, sampleGpxPoints } from "./nav-core.js";

const unescapeXml = (s) =>
  s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&(#x[0-9a-f]+|#\d+|lt|gt|amp|quot|apos);/gi, (_, e) => {
      const k = e.toLowerCase();
      if (k[0] === "#")
        return String.fromCodePoint(
          k[1] === "x" ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10),
        );
      return { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" }[k];
    })
    .trim();

const attr = (attrs, name) =>
  new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`)
    .exec(attrs)
    ?.slice(1)
    .find((v) => v !== undefined);

const firstName = (body) => {
  const m = /<name\b[^>]*>([\s\S]*?)<\/name>/.exec(body);
  return m ? unescapeXml(m[1]) : "";
};

// All <tag lat=".." lon="..">..</tag> elements, in file order.
function readPoints(xml, tag) {
  const out = [],
    re = new RegExp(`<${tag}\\b([^>]*?)(?:/>|>([\\s\\S]*?)</${tag}\\s*>)`, "g");
  for (let m; (m = re.exec(xml));) {
    const lat = Number(attr(m[1], "lat")),
      lon = Number(attr(m[1], "lon"));
    if (
      attr(m[1], "lat") !== undefined &&
      attr(m[1], "lon") !== undefined &&
      Number.isFinite(lat) &&
      Number.isFinite(lon)
    )
      out.push({ lat, lon, name: m[2] ? firstName(m[2]) : "" });
  }
  return out;
}

// The name of the track, the route or the file, in that order of appearance.
function readTitle(xml) {
  const stripped = xml
    .replace(/<(author|copyright|link)\b[\s\S]*?<\/\1\s*>/g, "")
    .replace(/<(trkseg|rtept|trkpt|wpt)\b[\s\S]*$/, "");
  for (const m of stripped.matchAll(
    /<(trk|rte|metadata)\b[^>]*>([\s\S]*?)(?=<\/\1\s*>|<(?:trk|rte|metadata)\b|$)/g,
  )) {
    const name = firstName(m[2]);
    if (name) return name;
  }
  return "";
}

// text -> { title, points: [{lat, lon, name}] }; throws readable errors.
export function readGpx(text, fileName = "") {
  const xml = String(text).replace(/^\uFEFF/, "");
  if (!/<gpx[\s>]/i.test(xml)) throw Error("This GPX file could not be read.");
  // The path is the track (or route); stand-alone waypoints only lend their
  // names to the path points they sit on.
  let points = readPoints(xml, "trkpt");
  if (points.length < 2) points = readPoints(xml, "rtept");
  const waypoints = readPoints(xml, "wpt");
  if (points.length < 2) points = waypoints;
  else
    for (const w of waypoints) {
      let best = null,
        bestD = 60;
      for (const p of points) {
        const d = haversine([w.lon, w.lat], [p.lon, p.lat]);
        if (d < bestD) ((bestD = d), (best = p));
      }
      if (best && !best.name) best.name = w.name;
    }
  if (points.length < 2)
    throw Error("GPX needs at least two track or route points.");
  return {
    title: readTitle(xml) || fileName.replace(/\.gpx$/i, "") || "GPX track",
    points,
  };
}

// readGpx plus the reduced point list used for the stop list.
export function analyseGpx(text, fileName = "") {
  const { title, points } = readGpx(text, fileName);
  return { title, points, sampled: sampleGpxPoints(points) };
}
