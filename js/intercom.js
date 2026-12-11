// Rally car intercom effect for the co-driver's pace notes. The browser's
// speech synthesis cannot be routed through audio filters, so the voice itself
// stays clean; the radio feel comes from what is played around it: a mic
// click when the co-driver keys in, a bed of band-limited static while he
// talks, and a squelch tail when he lets go.
export function createIntercom() {
  let ctx = null,
    noise = null,
    hiss = null;
  const make = () => {
    const AC = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!AC) return null;
    try {
      ctx = new AC();
      noise = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate);
      const d = noise.getChannelData(0);
      for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
    } catch {
      ctx = null;
    }
    return ctx;
  };
  // Band-limited noise through a filter at the given gain, for a while.
  const burst = (seconds, gain, freq, q = 0.8, loop = false) => {
    const src = ctx.createBufferSource(),
      band = ctx.createBiquadFilter(),
      amp = ctx.createGain(),
      t = ctx.currentTime;
    src.buffer = noise;
    src.loop = loop;
    band.type = "bandpass";
    band.frequency.value = freq;
    band.Q.value = q;
    amp.gain.setValueAtTime(0, t);
    amp.gain.linearRampToValueAtTime(gain, t + 0.008);
    if (!loop) amp.gain.exponentialRampToValueAtTime(0.0001, t + seconds);
    src.connect(band).connect(amp).connect(ctx.destination);
    src.start(t);
    if (!loop) src.stop(t + seconds + 0.02);
    return { src, amp };
  };
  return {
    // Call from a tap (the Navigate button) so the browser lets audio start.
    unlock() {
      if (!ctx && !make()) return;
      ctx.resume?.().catch(() => {});
    },
    // Mic key: click, then the static bed starts. Returns the delay (ms) the
    // caller should wait before the voice.
    open() {
      if (!ctx || ctx.state !== "running") return 0;
      burst(0.07, 0.3, 2600, 1.2);
      hiss?.amp.gain.cancelScheduledValues(0);
      hiss = burst(0, 0.045, 1700, 0.6, true);
      return 90;
    },
    // Mic release: static stops with a short squelch.
    close() {
      if (!ctx || !hiss) return;
      const { src, amp } = hiss;
      hiss = null;
      const t = ctx.currentTime;
      amp.gain.cancelScheduledValues(t);
      amp.gain.setValueAtTime(amp.gain.value, t);
      amp.gain.linearRampToValueAtTime(0, t + 0.05);
      src.stop(t + 0.06);
      burst(0.09, 0.22, 2200, 0.9);
    },
  };
}
