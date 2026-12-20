import { test } from "node:test";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { createVoiceChat } from "../js/voice.js";
import { VOICE_FRAME, VOICE_RATE, encodeMu } from "../js/voice-codec.js";
import { deriveVoiceKey, openFrame, sealFrame } from "../js/voice-crypto.js";

class FakeNode {
  connect(n) {
    (this.to ??= []).push(n);
  }
  disconnect() {}
}
let ctx;
class FakeCtx {
  constructor(opts) {
    ctx = this;
    this.sampleRate = opts?.sampleRate ?? 48000;
    this.currentTime = 10;
    this.state = "running";
    this.started = [];
    this.destination = new FakeNode();
    this.audioWorklet = { addModule: async (url) => (this.module = url) };
  }
  createMediaStreamSource() {
    return new FakeNode();
  }
  createGain() {
    const g = new FakeNode();
    g.gain = { value: 1 };
    return g;
  }
  createBuffer(ch, n, rate) {
    return {
      n,
      rate,
      data: null,
      copyToChannel(d) {
        this.data = d;
      },
    };
  }
  createBufferSource() {
    const src = new FakeNode();
    src.start = (at) => this.started.push({ at, buffer: src.buffer });
    return src;
  }
  async resume() {}
  close() {
    this.closed = true;
  }
}
globalThis.AudioWorkletNode = class extends FakeNode {
  constructor() {
    super();
    this.port = {};
  }
};

const track = {
  stopped: false,
  stop() {
    this.stopped = true;
  },
};
const media = { getTracks: () => [track] };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const make = (extra = {}) => {
  const sent = [],
    speaking = [],
    transmit = [];
  const chat = createVoiceChat({
    send: (b) => sent.push(b),
    onSpeaking: (tag, on) => speaking.push([tag, on]),
    onTransmit: (on) => transmit.push(on),
    AudioCtx: FakeCtx,
    getUserMedia: async (c) => {
      chat.constraints = c;
      return media;
    },
    ...extra,
  });
  return { chat, sent, speaking, transmit };
};
const noise = () =>
  Float32Array.from(
    { length: VOICE_FRAME },
    () => (Math.random() - 0.5) * 0.002,
  );
const voiced = (t) =>
  Float32Array.from({ length: VOICE_FRAME }, (_, i) => {
    const n = i + t * VOICE_FRAME;
    return (
      0.2 *
      (0.6 + 0.4 * Math.sin((2 * Math.PI * 3 * n) / VOICE_RATE)) *
      (Math.sin((2 * Math.PI * 300 * n) / VOICE_RATE) +
        0.6 * Math.sin((2 * Math.PI * 900 * n) / VOICE_RATE))
    );
  });

test("intercom: asks for the microphone with echo cancellation, no AGC", async () => {
  const { chat } = make();
  await chat.enable();
  assert.equal(chat.active, true);
  assert.equal(chat.constraints.audio.echoCancellation, true);
  assert.equal(
    chat.constraints.audio.autoGainControl,
    false,
    "each listener's app levels the voices",
  );
  assert.equal(ctx.module, "./js/mic-worklet.js");
  chat.disable();
});

test("intercom: frames from the worklet go through the detector", async () => {
  let worklet;
  globalThis.AudioWorkletNode = class extends FakeNode {
    constructor() {
      super();
      this.port = {};
      worklet = this;
    }
  };
  const { chat, sent, transmit } = make();
  await chat.setGroup("ride-1");
  const key = await deriveVoiceKey("ride-1");
  await chat.enable();
  const feed = (f) => worklet.port.onmessage({ data: f });
  for (let i = 0; i < 40; i++) feed(noise()); // quiet: nothing is sent
  assert.equal(sent.length, 0);
  assert.deepEqual(transmit, []);
  for (let t = 0; t < 12; t++) feed(voiced(t)); // speaking
  await sleep(50); // the frames are encrypted one by one
  assert.ok(sent.length >= 10, `sent ${sent.length} frames`);
  assert.equal(transmit.at(-1), true);
  for (const b of sent) {
    assert.equal(b[0], 1, "type: voice to the server");
    assert.equal(b.length, 1 + 12 + VOICE_FRAME + 16, "IV + sealed 640 bytes");
    assert.equal((await openFrame(key, b.subarray(1))).length, VOICE_FRAME);
  }
  for (let i = 0; i < 30; i++) feed(noise()); // quiet again: stops after the hang time
  assert.equal(transmit.at(-1), false);
  await sleep(50);
  const total = sent.length;
  for (let i = 0; i < 20; i++) feed(noise());
  assert.equal(sent.length, total, "nothing more once quiet");
  chat.disable();
  assert.equal(track.stopped, true, "microphone released");
  assert.equal(ctx.closed, true);
  assert.equal(chat.active, false);
});

test("intercom: other riders' voices are played in order, with a small delay, and show who talks", async () => {
  const { chat, speaking } = make();
  await chat.setGroup("ride-1");
  const key = await deriveVoiceKey("ride-1");
  await chat.enable();
  const mu = encodeMu(
    Float32Array.from({ length: VOICE_FRAME }, (_, i) => 0.1 * Math.sin(i / 5)),
  );
  const sealed = await sealFrame(key, mu);
  const frame = (tag = "rider-aa") => {
    const b = new Uint8Array(1 + 8 + sealed.length);
    b[0] = 2;
    for (let i = 0; i < 8; i++) b[1 + i] = tag.charCodeAt(i);
    b.set(sealed, 9);
    return b.buffer;
  };
  const play = async (buf) => {
    await chat.play(buf);
  };
  ctx.started.length = 0;
  await play(frame());
  await play(frame());
  await play(frame());
  assert.equal(ctx.started.length, 3);
  const [a, b, c] = ctx.started.map((s) => s.at);
  assert.ok(a > ctx.currentTime, "starts a little later (jitter buffer)");
  assert.ok(
    Math.abs(b - a - 0.04) < 1e-9 && Math.abs(c - b - 0.04) < 1e-9,
    "back to back, 40 ms each",
  );
  assert.equal(ctx.started[0].buffer.rate, 16000);
  assert.equal(ctx.started[0].buffer.n, VOICE_FRAME);
  assert.deepEqual(
    speaking,
    [["rider-aa", true]],
    "one start event per talker",
  );
  // a second rider is scheduled on its own timeline
  await play(frame("rider-bb"));
  assert.ok(Math.abs(ctx.started.at(-1).at - a) < 1e-9);
  assert.deepEqual(speaking.at(-1), ["rider-bb", true]);
  // frames that pile up too far ahead are dropped to keep the delay small
  for (let i = 0; i < 40; i++) await play(frame());
  const queued = ctx.started.filter((s) => s.at - ctx.currentTime > 0.7);
  assert.equal(queued.length, 0, "never more than about 0.6 s ahead");
  // an underrun starts over with the small delay
  ctx.currentTime += 5;
  const before = ctx.started.length;
  await play(frame());
  assert.ok(ctx.started[before].at - ctx.currentTime < 0.2);
  // not the right type: ignored
  const bad = new Uint8Array(frame());
  bad[0] = 1;
  await play(bad.buffer);
  assert.equal(ctx.started.length, before + 1);
  // sealed with another group's key, or not sealed at all: not played
  const wrong = new Uint8Array(
    1 + 8 + (await sealFrame(await deriveVoiceKey("other-ride"), mu)).length,
  );
  wrong[0] = 2;
  wrong.set(await sealFrame(await deriveVoiceKey("other-ride"), mu), 9);
  await play(wrong.buffer);
  const plain = new Uint8Array(1 + 8 + VOICE_FRAME + 28);
  plain[0] = 2;
  plain.set(mu, 9);
  await play(plain.buffer);
  assert.equal(ctx.started.length, before + 1, "only this group's voice plays");
  chat.setGroup(null);
  await play(frame());
  assert.equal(ctx.started.length, before + 1, "nothing once out of the group");
  // after the voice stops, "talking" ends
  await new Promise((r) => setTimeout(r, 450));
  assert.deepEqual(speaking.filter((s) => s[0] === "rider-aa").at(-1), [
    "rider-aa",
    false,
  ]);
  chat.disable();
});

test("intercom: a refused microphone throws and leaves nothing running", async () => {
  const { chat } = make({
    getUserMedia: async () => {
      throw new Error("denied");
    },
  });
  await assert.rejects(chat.enable(), /denied/);
  assert.equal(chat.active, false);
  chat.play(new Uint8Array(20).buffer); // harmless when off
});

test("the site's Permissions-Policy lets the page use the microphone", () => {
  const headers = readFileSync(new URL("../_headers", import.meta.url), "utf8");
  const policy = headers.match(/Permissions-Policy:(.*)/)[1];
  assert.match(policy, /microphone=\(self\)/);
});
