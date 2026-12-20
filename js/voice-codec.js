// Intercom audio: the wire format, the G.711 mu-law codec and the voice
// activity detector. Pure functions and classes, no browser APIs.
//
// Wire format (WebSocket binary messages), 16 kHz mono, 40 ms frames:
//   rider -> server:  [0x01] + sealed frame
//   server -> riders: [0x02] + 8 ASCII bytes (start of the speaker's rider id)
//                     + the same sealed frame
// A sealed frame is the 640 mu-law bytes encrypted (js/voice-crypto.js).
// The server mirrors the constants (worker/ors-proxy.js); a test keeps them equal.
export const VOICE_RATE = 16000,
  VOICE_FRAME_MS = 40,
  VOICE_FRAME = (VOICE_RATE * VOICE_FRAME_MS) / 1000, // samples per frame
  VOICE_TO_SERVER = 1,
  VOICE_FROM_SERVER = 2,
  VOICE_TAG_LEN = 8;

const BIAS = 0x84,
  CLIP = 32635;
export function linearToMu(sample) {
  let s = Math.max(-32768, Math.min(32767, Math.round(sample)));
  const sign = s < 0 ? 0x80 : 0;
  if (sign) s = -s;
  if (s > CLIP) s = CLIP;
  s += BIAS;
  let exp = 7;
  for (let mask = 0x4000; (s & mask) === 0 && exp > 0; mask >>= 1) exp--;
  const mant = (s >> (exp + 3)) & 0x0f;
  return ~(sign | (exp << 4) | mant) & 0xff;
}
export function muToLinear(byte) {
  const u = ~byte & 0xff,
    exp = (u >> 4) & 7,
    mant = u & 0x0f,
    s = (((mant << 3) + BIAS) << exp) - BIAS;
  return u & 0x80 ? -s : s;
}
// Float32 samples (-1..1) -> mu-law bytes, and back.
export function encodeMu(floats) {
  const out = new Uint8Array(floats.length);
  for (let i = 0; i < floats.length; i++)
    out[i] = linearToMu(floats[i] * 32767);
  return out;
}
export function decodeMu(bytes, offset = 0) {
  const out = new Float32Array(bytes.length - offset);
  for (let i = offset; i < bytes.length; i++)
    out[i - offset] = muToLinear(bytes[i]) / 32768;
  return out;
}
// Linear resampling to the voice rate (the context may run at 44.1 / 48 kHz).
export function resample(input, fromRate, toRate = VOICE_RATE) {
  if (fromRate === toRate) return input;
  const n = Math.round((input.length * toRate) / fromRate),
    out = new Float32Array(n),
    ratio = fromRate / toRate;
  for (let i = 0; i < n; i++) {
    const pos = i * ratio,
      i0 = Math.floor(pos),
      i1 = Math.min(input.length - 1, i0 + 1),
      f = pos - i0;
    out[i] = input[i0] * (1 - f) + input[i1] * f;
  }
  return out;
}
// Automatic gain for one speaker, done on the listener's phone (the voice is
// encrypted on the way, so the server cannot do it): aims at a steady speech level. The gain
// drops fast when someone is loud and rises slowly, silence leaves it alone,
// and a soft limiter keeps peaks from clipping.
export const LEVEL_TARGET = 0.08, // RMS, about -22 dBFS
  LEVEL_GATE = 0.004, // below this a frame is background, not speech
  LEVEL_MIN_GAIN = 0.15,
  LEVEL_MAX_GAIN = 10,
  LEVEL_ATTACK = 0.6,
  LEVEL_RELEASE = 0.08,
  LEVEL_IDLE_MS = 1500; // a new utterance starts from a fresh gain
export class VoiceLeveler {
  constructor() {
    this.gain = 1;
    this.lastAt = 0;
  }
  // bytes: mu-law frame -> mu-law frame at the target level
  process(bytes, now = Date.now()) {
    const n = bytes.length,
      x = new Float32Array(n);
    let sum = 0;
    for (let i = 0; i < n; i++) {
      x[i] = muToLinear(bytes[i]) / 32768;
      sum += x[i] * x[i];
    }
    const rms = Math.sqrt(sum / Math.max(1, n)),
      fresh = now - this.lastAt > LEVEL_IDLE_MS;
    this.lastAt = now;
    const from = this.gain;
    if (rms > LEVEL_GATE) {
      const want = Math.min(
        LEVEL_MAX_GAIN,
        Math.max(LEVEL_MIN_GAIN, LEVEL_TARGET / rms),
      );
      this.gain = fresh
        ? want
        : this.gain +
          (want - this.gain) *
            (want < this.gain ? LEVEL_ATTACK : LEVEL_RELEASE);
    }
    const out = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      // ramp the gain over the frame so it never steps
      let v = x[i] * (from + ((this.gain - from) * (i + 1)) / n);
      const a = Math.abs(v);
      if (a > 0.7) v = Math.sign(v) * (0.7 + 0.3 * Math.tanh((a - 0.7) / 0.3));
      out[i] = linearToMu(v * 32767);
    }
    return out;
  }
}

// The first frames (0.4 s) after starting only measure the background noise.
const CALIBRATE_FRAMES = 10,
  STEADY_FRAMES = 25, // 1 s
  STEADY_DB = 2.5;
export const frameDb = (floats) => {
  let sum = 0;
  for (const v of floats) sum += v * v;
  return 10 * Math.log10(sum / Math.max(1, floats.length) + 1e-12);
};

// Voice activity detector for a helmet microphone: wind and engine rumble are
// loud but low, so the level is measured after a high-pass filter and against a
// noise floor that follows the surroundings. Speech starts after ONSET frames
// above the floor (the frames before it are kept, so no word starts clipped)
// and ends HANG frames after the last loud one.
export class VoiceActivity {
  constructor({
    marginDb = 9, // how far above the noise floor speech must be
    minDb = -50, // never speech below this level (dBFS)
    onsetFrames = 2,
    hangFrames = 10, // 400 ms
    preRoll = 3,
    highPassHz = 250,
  } = {}) {
    Object.assign(this, { marginDb, minDb, onsetFrames, hangFrames, preRoll });
    this.floor = -60;
    this.history = [];
    this.frames = 0; // the first ones only measure the surroundings
    this.speaking = false;
    this.voiced = 0;
    this.hang = 0;
    this.recent = [];
    const rc = 1 / (2 * Math.PI * highPassHz),
      dt = 1 / VOICE_RATE;
    this.alpha = rc / (rc + dt);
    this.prevIn = 0;
    this.prevOut = 0;
  }
  #level(frame) {
    // one-pole high-pass, state carried from frame to frame
    let sum = 0,
      px = this.prevIn,
      py = this.prevOut;
    for (const x of frame) {
      const y = this.alpha * (py + x - px);
      px = x;
      py = y;
      sum += y * y;
    }
    this.prevIn = px;
    this.prevOut = py;
    return 10 * Math.log10(sum / Math.max(1, frame.length) + 1e-12);
  }
  // Returns the frames to send now: none while quiet, the buffered lead-in and
  // the frame itself when speech starts, each frame while it goes on.
  process(frame) {
    const db = this.#level(frame);
    if (this.frames++ < CALIBRATE_FRAMES) {
      this.floor =
        this.frames === 1 ? db : this.floor + (db - this.floor) * 0.4;
      this.recent.push(frame);
      if (this.recent.length > this.preRoll) this.recent.shift();
      return [];
    }
    const threshold = Math.max(this.minDb, this.floor + this.marginDb),
      loud = db > threshold;
    // The floor falls quickly to a quieter background and rises slowly, but
    // never because of speech. Wind and engine noise are steady while speech
    // rises and falls from syllable to syllable: a level that stays within a
    // few dB for a whole second is background, however loud, and the floor
    // catches up with it.
    this.history.push(db);
    if (this.history.length > STEADY_FRAMES) this.history.shift();
    const steady =
      this.history.length === STEADY_FRAMES &&
      Math.max(...this.history) - Math.min(...this.history) < STEADY_DB;
    if (steady) this.floor += (db - this.floor) * 0.15;
    else if (!this.speaking)
      this.floor += (db - this.floor) * (db < this.floor ? 0.3 : 0.02);
    if (this.speaking) {
      if (loud) this.hang = this.hangFrames;
      else if (--this.hang <= 0) {
        this.speaking = false;
        this.voiced = 0;
        this.recent = [];
      }
      return [frame];
    }
    if (!loud) {
      this.voiced = 0;
      this.recent.push(frame);
      if (this.recent.length > this.preRoll) this.recent.shift();
      return [];
    }
    this.voiced++;
    this.recent.push(frame);
    if (this.voiced < this.onsetFrames) {
      if (this.recent.length > this.preRoll + this.onsetFrames)
        this.recent.shift();
      return [];
    }
    this.speaking = true;
    this.hang = this.hangFrames;
    const out = this.recent;
    this.recent = [];
    return out;
  }
}
