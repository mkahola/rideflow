import test from "node:test";
import assert from "node:assert/strict";
import { analyseGpx, readGpx } from "../js/gpx.js";

const gpx = (body, head = "") =>
  `<?xml version="1.0"?>\n<gpx version="1.1" creator="t" xmlns="http://www.topografix.com/GPX/1/1">${head}${body}</gpx>`;
const trk = (pts, name = "") =>
  `<trk>${name ? `<name>${name}</name>` : ""}<trkseg>${pts}</trkseg></trk>`;
const pt = (lat, lon, name = "", tag = "trkpt") =>
  `<${tag} lat="${lat}" lon="${lon}"><ele>5</ele>${name ? `<name>${name}</name>` : ""}</${tag}>`;

test("readGpx reads a track in file order", () => {
  const r = readGpx(
    gpx(trk(pt(60.1, 24.9) + pt(60.2, 25) + pt(60.3, 25.1), "Sunday ride")),
  );
  assert.equal(r.title, "Sunday ride");
  assert.deepEqual(
    r.points.map((p) => [p.lat, p.lon]),
    [
      [60.1, 24.9],
      [60.2, 25],
      [60.3, 25.1],
    ],
  );
});

test("attributes in any order, single quotes, self-closing points, BOM", () => {
  const text =
    "\uFEFF" +
    gpx(
      `<trk><trkseg><trkpt lon='24.9' lat='60.1'/><trkpt lat="60.2"   lon = "25.0" ><name>B</name></trkpt></trkseg></trk>`,
    );
  const r = readGpx(text);
  assert.equal(r.points.length, 2);
  assert.deepEqual(r.points[0], { lat: 60.1, lon: 24.9, name: "" });
  assert.equal(r.points[1].name, "B");
});

test("names: entities and CDATA are decoded", () => {
  const r = readGpx(
    gpx(
      trk(
        pt(60, 24, "Caf&#233; &amp; Bar") +
          pt(60.1, 24.1, "<![CDATA[Ski & Lake]]>"),
      ),
    ),
  );
  assert.equal(r.points[0].name, "Café & Bar");
  assert.equal(r.points[1].name, "Ski & Lake");
});

test("a route (rtept) is used when there is no track", () => {
  const r = readGpx(
    gpx(
      `<rte><name>R</name>${pt(60, 24, "", "rtept")}${pt(60.1, 24.1, "", "rtept")}</rte>`,
    ),
  );
  assert.equal(r.title, "R");
  assert.equal(r.points.length, 2);
});

test("stand-alone waypoints name the path points they sit on, within 60 m", () => {
  const r = readGpx(
    gpx(
      pt(60.1, 24.9, "Home", "wpt") + // on the first point
        pt(60.5, 25.5, "Far", "wpt") + // nowhere near
        trk(pt(60.1, 24.9) + pt(60.2, 25)),
    ),
  );
  assert.equal(r.points[0].name, "Home");
  assert.equal(r.points[1].name, "");
  assert.equal(r.points.length, 2, "the waypoints are not part of the path");
});

test("only waypoints: they become the path", () => {
  const r = readGpx(gpx(pt(60, 24, "A", "wpt") + pt(61, 25, "B", "wpt")));
  assert.deepEqual(
    r.points.map((p) => p.name),
    ["A", "B"],
  );
});

test("title: the first of track, route and metadata name in the file (as before), never an author", () => {
  const meta = `<metadata><author><name>Someone</name></author><name>Meta name</name></metadata>`;
  const two = pt(60, 24) + pt(61, 25);
  assert.equal(readGpx(gpx(trk(two, "T")), "f.gpx").title, "T");
  assert.equal(
    readGpx(gpx(trk(two, "T"), meta), "f.gpx").title,
    "Meta name",
    "metadata comes first in the file",
  );
  assert.equal(readGpx(gpx(meta + trk(two, "T")), "f.gpx").title, "Meta name");
  assert.equal(readGpx(gpx(trk(two), meta), "f.gpx").title, "Meta name");
  const onlyAuthor = `<metadata><author><name>Someone</name></author></metadata>`;
  assert.equal(
    readGpx(gpx(trk(two), onlyAuthor), "My Trip.gpx").title,
    "My Trip",
  );
  assert.equal(readGpx(gpx(trk(two))).title, "GPX track");
});

test("errors are readable", () => {
  assert.throws(() => readGpx("not xml at all"), /could not be read/);
  assert.throws(() => readGpx(gpx(trk(pt(60, 24)))), /at least two/);
  assert.throws(
    () => readGpx(gpx(`<trk><trkseg><trkpt lat="x" lon="y"/></trkseg></trk>`)),
    /at least two/,
  );
});

test("analyseGpx also returns the reduced points (ends kept)", () => {
  const n = 500,
    pts = Array.from({ length: n }, (_, i) =>
      pt(60 + i * 0.001, 24 + Math.sin(i / 5) * 0.01),
    ).join("");
  const r = analyseGpx(gpx(trk(pts)));
  assert.equal(r.points.length, n);
  assert.ok(r.sampled.length <= 48);
  assert.equal(r.sampled[0].lat, r.points[0].lat);
  assert.equal(r.sampled.at(-1).lat, r.points.at(-1).lat);
});

test("a 40 000 point file is read quickly", () => {
  const pts = Array.from({ length: 40000 }, (_, i) =>
    pt(60 + i * 1e-5, 24 + i * 1e-5),
  ).join("");
  const text = gpx(trk(pts));
  const t0 = Date.now();
  const r = readGpx(text);
  assert.equal(r.points.length, 40000);
  assert.ok(Date.now() - t0 < 1500, `${Date.now() - t0} ms`);
});
