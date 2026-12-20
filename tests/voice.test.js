import { test } from "node:test";
import assert from "node:assert/strict";
import {
  VOICE_FRAME,
  VOICE_RATE,
  LEVEL_TARGET,
  VoiceActivity,
  VoiceLeveler,
  linearToMu,
  muToLinear,
  decodeMu,
  encodeMu,
  frameDb,
  resample,
} from "../js/voice-codec.js";

// ---- codec ---------------------------------------------------------------
const sine = (amp, hz = 500, n = VOICE_FRAME, phase = 0) =>
  Float32Array.from(
    { length: n },
    (_, i) => amp * Math.sin((2 * Math.PI * hz * (i + phase)) / VOICE_RATE),
  );

test("mu-law keeps speech recognisable: error stays small relative to the level", () => {
  const x = sine(0.3);
  const y = decodeMu(encodeMu(x));
  assert.equal(y.length, x.length);
  let err = 0,
    sig = 0;
  for (let i = 0; i < x.length; i++) {
    err += (x[i] - y[i]) ** 2;
    sig += x[i] ** 2;
  }
  assert.ok(
    10 * Math.log10(sig / err) > 30,
    "better than 30 dB signal-to-noise",
  );
});

test("resample: 48 kHz and 44.1 kHz blocks become exactly one 640 sample frame", () => {
  assert.equal(resample(new Float32Array(1920), 48000).length, VOICE_FRAME);
  assert.equal(resample(new Float32Array(1764), 44100).length, VOICE_FRAME);
  const same = new Float32Array(640);
  assert.equal(resample(same, 16000), same);
  // a 300 Hz tone keeps its shape
  const up = resample(
    sine(0.5, 300, 1920, 0).map(
      (_, i) => 0.5 * Math.sin((2 * Math.PI * 300 * i) / 48000),
    ),
    48000,
  );
  const want = sine(0.5, 300);
  let worst = 0;
  for (let i = 1; i < up.length - 1; i++)
    worst = Math.max(worst, Math.abs(up[i] - want[i]));
  assert.ok(worst < 0.02, `max error ${worst}`);
});

// ---- voice activity detector --------------------------------------------
// deterministic "wind": broadband-ish low frequency rumble plus hiss
let seed = 7;
const rand = () =>
  ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32) * 2 - 1;
const wind = (amp) => {
  const f = new Float32Array(VOICE_FRAME);
  let low = 0;
  for (let i = 0; i < f.length; i++) {
    low += (rand() - low) * 0.02; // low-pass noise: mostly rumble
    f[i] = amp * (6 * low + 0.15 * rand());
  }
  return f;
};
const speech = (amp, t) => {
  // vowel-like: a 180 Hz voice with harmonics in the speech band
  const f = new Float32Array(VOICE_FRAME);
  for (let i = 0; i < f.length; i++) {
    const n = i + t * VOICE_FRAME;
    for (const [h, a] of [
      [1, 1],
      [2, 0.8],
      [4, 0.7],
      [8, 0.5],
      [12, 0.3],
    ])
      f[i] +=
        amp *
        a *
        0.4 *
        // syllables: the level rises and falls about 3.5 times a second
        (0.55 + 0.45 * Math.sin((2 * Math.PI * 3.5 * n) / VOICE_RATE)) *
        Math.sin((2 * Math.PI * 180 * h * n) / VOICE_RATE);
  }
  return f;
};

function run(vad, frames) {
  const sent = [];
  let starts = 0,
    was = false;
  frames.forEach((f, i) => {
    const out = vad.process(f);
    if (vad.speaking && !was) starts++;
    was = vad.speaking;
    sent.push(out.length);
  });
  return { sent, starts };
}

test("VAD: silence and steady wind are never sent", () => {
  const vad = new VoiceActivity();
  const r = run(
    vad,
    Array.from({ length: 250 }, () => wind(0.02)),
  );
  assert.equal(r.starts, 0);
  assert.equal(
    r.sent.reduce((a, b) => a + b, 0),
    0,
    "nothing sent in 10 s",
  );
  const quiet = run(
    new VoiceActivity(),
    Array.from({ length: 100 }, () => new Float32Array(VOICE_FRAME)),
  );
  assert.equal(
    quiet.sent.reduce((a, b) => a + b, 0),
    0,
  );
});

test("VAD: speech over wind is sent with a lead-in and a hang time, then stops", () => {
  const vad = new VoiceActivity();
  const frames = [
    ...Array.from({ length: 50 }, () => wind(0.02)), // 2 s of wind: floor learned
    ...Array.from({ length: 25 }, (_, t) => {
      const f = speech(0.25, t),
        w = wind(0.02);
      return f.map((v, i) => v + w[i]);
    }), // 1 s of speech
    ...Array.from({ length: 40 }, () => wind(0.02)),
  ];
  const { sent, starts } = run(vad, frames);
  assert.equal(starts, 1, "one utterance");
  const first = sent.findIndex((n) => n > 0);
  assert.ok(
    first >= 50 && first <= 53,
    `starts with the speech, frame ${first}`,
  );
  assert.ok(sent[first] >= 3, "the lead-in frames come with the start");
  const total = sent.reduce((a, b) => a + b, 0);
  // 25 speech frames + lead-in (the frames before onset) + hang time (10)
  assert.ok(total >= 25 + 10 && total <= 25 + 10 + 6, `sent ${total} frames`);
  assert.equal(sent.at(-1), 0, "quiet again at the end");
  assert.equal(vad.speaking, false);
});

test("VAD: a short click or bump is not speech (needs two loud frames)", () => {
  const vad = new VoiceActivity();
  const frames = Array.from({ length: 60 }, () => wind(0.02));
  // a 10 ms bump in the middle of one frame, then the wind goes on
  for (let i = 300; i < 460; i++)
    frames[30][i] +=
      0.5 * Math.sin((Math.PI * (i - 300)) / 160) * Math.sin(i * 0.4);
  const r = run(vad, frames);
  assert.equal(r.starts, 0);
});

test("VAD: the noise floor follows louder surroundings", () => {
  const vad = new VoiceActivity();
  run(
    vad,
    Array.from({ length: 50 }, () => wind(0.01)),
  );
  const quietFloor = vad.floor;
  run(
    vad,
    Array.from({ length: 300 }, () => wind(0.06)),
  );
  assert.ok(vad.floor > quietFloor + 3, `floor ${quietFloor} -> ${vad.floor}`);
  // (calibration frames count too: history must not hold speech back)
  // ...and the louder wind is by then not mistaken for speech
  const r = run(
    vad,
    Array.from({ length: 50 }, () => wind(0.06)),
  );
  assert.equal(r.starts, 0);
});

test("frameDb: full scale sine is about -3 dB, silence very low", () => {
  assert.ok(Math.abs(frameDb(sine(1)) + 3) < 0.2);
  assert.ok(frameDb(new Float32Array(640)) < -100);
});

test("VAD: a long sentence is not cut, and wind that suddenly gets louder stops being sent", () => {
  const vad = new VoiceActivity();
  const warm = Array.from({ length: 40 }, () => wind(0.01));
  const talk = Array.from({ length: 100 }, (_, t) => speech(0.25, t)); // 4 s
  const r = run(vad, [...warm, ...talk]);
  assert.equal(r.starts, 1, "one unbroken utterance");
  assert.ok(vad.speaking, "still speaking at the end");

  const gust = new VoiceActivity();
  const g = run(gust, [
    ...Array.from({ length: 40 }, () => wind(0.01)),
    ...Array.from({ length: 250 }, () => wind(0.08)), // 10 s of strong wind
  ]);
  const sentFrames = g.sent.reduce((a, b) => a + b, 0);
  assert.ok(
    sentFrames < 60,
    `the gust is sent for ${sentFrames} frames at most`,
  );
  assert.equal(
    g.sent.slice(-100).reduce((a, b) => a + b, 0),
    0,
    "quiet by the end",
  );
});

// ---- leveler (on the listener's phone) -------------------------------------
const tone = (rms, hz = 300) =>
  Uint8Array.from({ length: VOICE_FRAME }, (_, i) =>
    linearToMu(
      Math.sin((2 * Math.PI * hz * i) / 16000) * rms * Math.SQRT2 * 32768,
    ),
  );
const rmsOf = (bytes) =>
  Math.sqrt(
    bytes.reduce((a, b) => a + (muToLinear(b) / 32768) ** 2, 0) / bytes.length,
  );

test("leveler: quiet and loud speakers come out at the same level, silence is left alone", () => {
  let now = 1_000_000;
  const settle = (rms) => {
    const lv = new VoiceLeveler();
    let out;
    for (let i = 0; i < 40; i++) out = lv.process(tone(rms), (now += 40));
    return { out, lv };
  };
  const quiet = settle(0.012),
    loud = settle(0.4);
  assert.ok(
    Math.abs(rmsOf(quiet.out) - LEVEL_TARGET) < 0.012,
    `quiet ${rmsOf(quiet.out)}`,
  );
  assert.ok(
    Math.abs(rmsOf(loud.out) - LEVEL_TARGET) < 0.012,
    `loud ${rmsOf(loud.out)}`,
  );
  // background noise below the gate gets no boost
  const hiss = settle(0.001);
  assert.ok(rmsOf(hiss.out) < 0.0025, "hiss is not amplified");
  assert.equal(hiss.lv.gain, 1);
  // peaks never clip: even a very loud frame stays inside the mu-law range
  const lv = new VoiceLeveler();
  const shout = lv.process(tone(0.7), (now += 40));
  assert.ok(Math.max(...shout.map((b) => Math.abs(muToLinear(b)))) <= 32124);
  // The gain falls faster than it rises: one frame moves it this share of the
  // way to what the new level needs.
  const share = (first, second) => {
    const lv = new VoiceLeveler();
    for (let i = 0; i < 40; i++) lv.process(tone(first), (now += 40));
    const g0 = lv.gain;
    lv.process(tone(second), (now += 40));
    return (lv.gain - g0) / (LEVEL_TARGET / second - g0);
  };
  assert.ok(Math.abs(share(0.02, 0.2) - 0.6) < 0.05, "louder: fast attack");
  assert.ok(Math.abs(share(0.2, 0.02) - 0.08) < 0.02, "quieter: slow release");
});
