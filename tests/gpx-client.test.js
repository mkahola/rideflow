import test from "node:test";
import assert from "node:assert/strict";

const text = `<gpx><trk><name>X</name><trkseg>${Array.from({ length: 80 }, (_, i) => `<trkpt lat="${60 + i * 0.01}" lon="${24 + Math.sin(i) * 0.02}"/>`).join("")}</trkseg></trk></gpx>`;

test("without Worker support the work is done inline", async () => {
  const { readGpxOffThread, reduceTrackOffThread } =
    await import("../js/gpx-client.js");
  assert.equal(typeof Worker, "undefined");
  const r = await readGpxOffThread(text, "x.gpx");
  assert.equal(r.title, "X");
  assert.equal(r.points.length, 80);
  const reduced = await reduceTrackOffThread(r.points, 20);
  assert.ok(reduced.length <= 20 && reduced.length >= 2);
  await assert.rejects(readGpxOffThread("nope"), /could not be read/);
});

test("with a Worker the job goes there and the answer comes back", async () => {
  const sent = [];
  globalThis.Worker = class {
    constructor(url, opts) {
      this.url = String(url);
      this.opts = opts;
      globalThis.__w = this;
    }
    postMessage(m) {
      sent.push(m);
      queueMicrotask(() =>
        this.onmessage({
          data:
            m.op === "analyse" && m.args.text === "bad"
              ? { id: m.id, error: "boom" }
              : { id: m.id, result: { from: "worker", op: m.op } },
        }),
      );
    }
  };
  // a fresh module instance, so the worker is created under the fake
  const { readGpxOffThread, reduceTrackOffThread } =
    await import("../js/gpx-client.js?worker");
  assert.deepEqual(await readGpxOffThread("<gpx/>", "a.gpx"), {
    from: "worker",
    op: "analyse",
  });
  assert.deepEqual(await reduceTrackOffThread([], 5), {
    from: "worker",
    op: "reduce",
  });
  await assert.rejects(readGpxOffThread("bad"), /boom/);
  assert.match(globalThis.__w.url, /gpx-worker\.js$/);
  assert.equal(globalThis.__w.opts.type, "module");
  assert.equal(sent[0].args.fileName, "a.gpx");
  delete globalThis.Worker;
});

test("a worker that cannot start falls back to inline work", async () => {
  globalThis.Worker = class {
    postMessage() {
      queueMicrotask(() => this.onerror(new Event("error")));
    }
    terminate() {}
  };
  const { readGpxOffThread } = await import("../js/gpx-client.js?broken");
  const r = await readGpxOffThread(text, "x.gpx");
  assert.equal(r.points.length, 80);
  // and it stays inline afterwards
  assert.equal((await readGpxOffThread(text, "x.gpx")).title, "X");
  delete globalThis.Worker;
});
