// Spoken prompts: the prompt language option (English / Finnish, with or
// without rally style pace notes) and the speech synthesis with the rally car
// intercom effect.
import { PROMPT_LANG_KEY, PROMPT_OPTIONS } from "./config.js";
import { createIntercom } from "./intercom.js";
import { normalizePromptLang, speechLocale } from "./nav-core.js";

// `isMuted()` tells whether the rider has muted the voice.
export function createSpeech({ isMuted }) {
  const intercom = createIntercom();
  const speech = {
    intercom,
    option: "en",
    lang: "en",
    rally: false, // pace notes instead of turn instructions
    setOption(option) {
      speech.option = PROMPT_OPTIONS.includes(option) ? option : "en";
      speech.lang = normalizePromptLang(speech.option.slice(0, 2));
      speech.rally = speech.option.endsWith("-rally");
    },
    save() {
      try {
        localStorage.setItem(PROMPT_LANG_KEY, speech.option);
      } catch {}
    },
    // Turn instructions are spoken only with the normal prompts; the rally ones
    // leave turns to the banner at the top and speak just the pace notes.
    speakTurn(text) {
      if (!speech.rally) speech.speak(text);
    },
    // Navigation news that is not a warning (back on route, rerouting, new
    // route, arrival). The rally modes say nothing of it: there the voice is for
    // the pace notes and the warnings only (cameras, off route, no signal).
    speakInfo(text) {
      if (!speech.rally) speech.speak(text);
    },
    // { radio: true } plays the pace note over the rally car intercom.
    speak(text, { radio = false } = {}) {
      if (isMuted() || !("speechSynthesis" in window)) return;
      speechSynthesis.cancel();
      intercom.close();
      const locale = speechLocale(speech.lang);
      const u = new SpeechSynthesisUtterance(text);
      u.lang = locale;
      if (typeof speechSynthesis.getVoices === "function") {
        const langPrefix = locale.slice(0, 2).toLowerCase();
        const voices = speechSynthesis.getVoices() || [];
        const match =
          voices.find(
            (v) => String(v.lang || "").toLowerCase() === locale.toLowerCase(),
          ) ||
          voices.find((v) =>
            String(v.lang || "")
              .toLowerCase()
              .startsWith(langPrefix),
          );
        if (match) u.voice = match;
      }
      u.rate = 1.02;
      u.volume = 1;
      if (radio) {
        // A co-driver reads fast, a touch low, straight into the mic.
        u.rate = 1.12;
        u.pitch = 0.9;
        const stop = () => intercom.close();
        u.onend = u.onerror = stop;
        const delay = intercom.open();
        // Never leave the static running if the voice never starts or ends.
        setTimeout(stop, 15000 + delay);
        setTimeout(() => speechSynthesis.speak(u), delay);
        return;
      }
      speechSynthesis.speak(u);
    },
  };
  try {
    speech.setOption(localStorage.getItem(PROMPT_LANG_KEY));
  } catch {}
  return speech;
}
