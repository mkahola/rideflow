// Group ride intercom: microphone -> voice activity detector -> server, and the
// voices of the other riders -> speaker. Only speech is sent (the detector
// gates the microphone), the server levels each speaker and never sends a
// rider's own voice back (worker/ors-proxy.js).
import {
  VOICE_FRAME,
  VOICE_FROM_SERVER,
  VOICE_RATE,
  VOICE_TAG_LEN,
  VOICE_TO_SERVER,
  VoiceActivity,
  decodeMu,
  encodeMu,
  resample,
} from "./voice-codec.js";

const PLAY_DELAY_S = 0.12, // jitter buffer before a voice starts playing
  PLAY_MAX_AHEAD_S = 0.6, // never let the playback queue grow beyond this
  TALK_HOLD_MS = 350; // "talking" stays on this long after the last frame

// send(bytes): sends a binary message to the group. onSpeaking(tag, on): a
// rider (start of their rider id) started or stopped talking. onTransmit(on):
// this rider's own voice is being sent or not.
export function createVoiceChat({
  send,
  onSpeaking = () => {},
  onTransmit = () => {},
  AudioCtx = globalThis.AudioContext,
  getUserMedia = (c) => navigator.mediaDevices.getUserMedia(c),
  workletUrl = "./js/mic-worklet.js",
}) {
  let ctx = null,
    stream = null,
    source = null,
    node = null,
    sink = null,
    vad = null,
    sending = false;
  const talkers = new Map(); // tag -> { next, timer }

  function onBlock(block) {
    const frame = resample(block, ctx.sampleRate, VOICE_RATE);
    if (frame.length !== VOICE_FRAME) return;
    const out = vad.process(frame);
    if (vad.speaking !== sending) onTransmit((sending = vad.speaking));
    for (const f of out) {
      const bytes = new Uint8Array(1 + VOICE_FRAME);
      bytes[0] = VOICE_TO_SERVER;
      bytes.set(encodeMu(f), 1);
      send(bytes);
    }
  }

  // Throws when the microphone is refused or missing.
  async function enable() {
    if (ctx) return;
    const media = await getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true, // the speaker must not feed back into the mic
        noiseSuppression: true,
        autoGainControl: false, // the server levels the voices
      },
    });
    try {
      try {
        ctx = new AudioCtx({
          sampleRate: VOICE_RATE,
          latencyHint: "interactive",
        });
      } catch {
        ctx = new AudioCtx({ latencyHint: "interactive" });
      }
      await ctx.audioWorklet.addModule(workletUrl);
      stream = media;
      source = ctx.createMediaStreamSource(media);
      node = new AudioWorkletNode(ctx, "kafferacer-capture");
      node.port.onmessage = (e) => onBlock(e.data);
      // A worklet is only run while it leads to the destination: via silence.
      sink = ctx.createGain();
      sink.gain.value = 0;
      source.connect(node);
      node.connect(sink);
      sink.connect(ctx.destination);
      vad = new VoiceActivity();
      await ctx.resume?.();
    } catch (e) {
      media.getTracks().forEach((t) => t.stop());
      ctx?.close?.();
      ctx = stream = source = node = sink = null;
      throw e;
    }
  }

  function disable() {
    if (!ctx) return;
    if (sending) onTransmit((sending = false));
    stream?.getTracks().forEach((t) => t.stop());
    try {
      source?.disconnect();
      node?.disconnect();
    } catch {}
    ctx.close?.();
    ctx = stream = source = node = sink = vad = null;
    for (const [tag, t] of talkers) {
      clearTimeout(t.timer);
      onSpeaking(tag, false);
    }
    talkers.clear();
  }

  // A voice frame from the server: [2] + tag + mu-law.
  function play(buffer) {
    const bytes = new Uint8Array(buffer);
    if (
      !ctx ||
      bytes[0] !== VOICE_FROM_SERVER ||
      bytes.length < 1 + VOICE_TAG_LEN + 8
    )
      return;
    const tag = String.fromCharCode(...bytes.subarray(1, 1 + VOICE_TAG_LEN)),
      samples = decodeMu(bytes, 1 + VOICE_TAG_LEN),
      audio = ctx.createBuffer(1, samples.length, VOICE_RATE),
      t = talkers.get(tag) ?? { next: 0, timer: 0 },
      now = ctx.currentTime;
    if (t.next < now)
      t.next = now + PLAY_DELAY_S; // first frame, or an underrun
    else if (t.next - now > PLAY_MAX_AHEAD_S) return; // too far behind: drop
    audio.copyToChannel(samples, 0);
    const src = ctx.createBufferSource();
    src.buffer = audio;
    src.connect(ctx.destination);
    src.start(t.next);
    t.next += samples.length / VOICE_RATE;
    if (!talkers.has(tag)) onSpeaking(tag, true);
    clearTimeout(t.timer);
    t.timer = setTimeout(() => {
      talkers.delete(tag);
      onSpeaking(tag, false);
    }, TALK_HOLD_MS);
    t.timer.unref?.();
    talkers.set(tag, t);
  }

  return {
    enable,
    disable,
    play,
    // Browsers keep audio paused until the rider has touched the screen.
    resume: () => ctx?.state === "suspended" && ctx.resume(),
    get active() {
      return ctx !== null;
    },
  };
}
