// Free, built-in browser voice: speech-to-text (SpeechRecognition) and
// text-to-speech (speechSynthesis). Works best in Chrome, Edge and Safari.

const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
export const canListen = !!SR;
export const canSpeak = "speechSynthesis" in window;

// ── Listening ──────────────────────────────────────────────────────────────
// mode "ptt": listen while the button is held, return the text on release.
// mode "call": listen continuously; after a pause in speech, hand the text off.
export class Listener {
  constructor({ onInterim, onFinal, onState, onError, pauseMs = 1600 }) {
    Object.assign(this, { onInterim, onFinal, onState, onError, pauseMs });
    this.active = false;
    this.mode = "ptt";
    this.finalText = "";
    this.interim = "";
    this.timer = null;
  }

  _make() {
    const rec = new SR();
    rec.lang = navigator.language?.startsWith("en") ? navigator.language : "en-US";
    rec.continuous = true;
    rec.interimResults = true;
    rec.onresult = (e) => {
      let interim = "";
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i];
        if (r.isFinal) this.finalText += r[0].transcript + " ";
        else interim += r[0].transcript;
      }
      this.interim = interim;
      this.onInterim?.((this.finalText + interim).trim());
      if (this.mode === "call") this._armPauseTimer();
    };
    rec.onerror = (e) => {
      if (e.error === "no-speech" || e.error === "aborted") return;
      this.active = false;
      this._pendingStart = false;
      clearTimeout(this.timer);
      if (e.error === "not-allowed" || e.error === "service-not-allowed") {
        this.onError?.("Microphone access was blocked. Allow the mic for this site in your browser, then try again.");
      } else if (e.error === "network") {
        this.onError?.("Speech recognition needs an internet connection.");
      } else {
        this.onError?.(e.error === "audio-capture" ? "No microphone was found." : `Voice input error: ${e.error}`);
      }
    };
    rec.onend = () => {
      // Browsers stop recognition on their own after silence; keep going while
      // the button is held or the call is live.
      if (this.active || this._pendingStart) {
        this._pendingStart = false;
        try { rec.start(); } catch {}
        return;
      }
      if (this.mode === "ptt" && this._releasing) {
        this._releasing = false;
        this._deliver();
      }
      this.onState?.("idle");
    };
    return rec;
  }

  _armPauseTimer() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      const text = (this.finalText + this.interim).trim();
      if (text) {
        this.pause();
        this._deliver();
      }
    }, this.pauseMs);
  }

  _deliver() {
    const text = (this.finalText + this.interim).trim();
    this.finalText = "";
    this.interim = "";
    if (text) this.onFinal?.(text);
  }

  start(mode) {
    if (!SR) return;
    this.mode = mode;
    this.finalText = "";
    this.interim = "";
    this.active = true;
    this.rec = this.rec || this._make();
    // If the previous session is still shutting down, start again once it ends.
    try { this.rec.start(); } catch { this._pendingStart = true; }
    this.onState?.("listening");
  }

  // Push-to-talk release: stop and deliver whatever was heard.
  release() {
    if (!this.rec || !this.active) return;
    this.active = false;
    if (this._pendingStart) { // never actually started: nothing was heard
      this._pendingStart = false;
      this._deliver();
      this.onState?.("idle");
      return;
    }
    this._releasing = true;
    try { this.rec.stop(); } catch { this._releasing = false; this._deliver(); }
  }

  // Stop listening without delivering (e.g. while the other person talks).
  pause() {
    clearTimeout(this.timer);
    this.active = false;
    this._pendingStart = false;
    try { this.rec?.abort(); } catch {}
    this.onState?.("idle");
  }

  stop() {
    this.pause();
    this.finalText = "";
    this.interim = "";
  }
}

// ── Speaking ───────────────────────────────────────────────────────────────
const FEMALE_HINTS = /(samantha|victoria|karen|moira|tessa|fiona|zira|aria|jenny|ava|allison|susan|serena|female|woman|libby|sonia|natasha|google us english$|google uk english female)/i;
const MALE_HINTS = /(alex|daniel|fred|tom|david|guy|mark|ryan|aaron|arthur|oliver|rishi|male|man\b|google uk english male)/i;

export function englishVoices() {
  if (!canSpeak) return [];
  return speechSynthesis.getVoices().filter((v) => /^en[-_]/i.test(v.lang));
}

export function onVoicesReady(cb) {
  if (!canSpeak) return;
  if (speechSynthesis.getVoices().length) cb();
  speechSynthesis.addEventListener?.("voiceschanged", cb);
}

export function pickVoice(gender, preferredName) {
  const voices = englishVoices();
  if (preferredName) {
    const v = voices.find((x) => x.name === preferredName);
    if (v) return v;
  }
  const hint = gender === "f" ? FEMALE_HINTS : MALE_HINTS;
  const other = gender === "f" ? MALE_HINTS : FEMALE_HINTS;
  const score = (v) =>
    (hint.test(v.name) ? 4 : 0) - (other.test(v.name) ? 4 : 0) +
    (/natural|neural|premium|enhanced|online/i.test(v.name) ? 2 : 0) +
    (/^en-us/i.test(v.lang) ? 1 : 0);
  return voices.slice().sort((a, b) => score(b) - score(a))[0] || null;
}

// iOS/Safari only allow speech after a user gesture; call this from a click.
export function unlockSpeech() {
  if (!canSpeak) return;
  const u = new SpeechSynthesisUtterance(" ");
  u.volume = 0;
  speechSynthesis.speak(u);
}

let speakToken = 0;
let finishSpeaking = null;  // resolves the current speak() promise
let currentUtterance = null; // held so Chrome doesn't garbage-collect it mid-sentence

export function stopSpeaking() {
  speakToken++;
  const done = finishSpeaking;
  finishSpeaking = null;
  if (canSpeak) speechSynthesis.cancel();
  done?.();
}

// Speak sentence by sentence (long utterances get cut off in some browsers).
// Resolves when finished or stopped.
export function speak(text, { voice, rate = 1 } = {}) {
  if (!canSpeak || !text) return Promise.resolve();
  stopSpeaking();
  const token = speakToken;
  const chunks = text.replace(/\s+/g, " ").match(/[^.!?]+[.!?]+["”’)]*|[^.!?]+$/g) || [text];
  return new Promise((resolve) => {
    let i = 0, watchdog;
    const finish = () => { clearTimeout(watchdog); if (finishSpeaking === finish) finishSpeaking = null; currentUtterance = null; resolve(); };
    finishSpeaking = finish;
    const next = () => {
      clearTimeout(watchdog);
      if (token !== speakToken || i >= chunks.length) return finish();
      const chunk = chunks[i++].trim();
      const u = new SpeechSynthesisUtterance(chunk);
      currentUtterance = u;
      // If the browser never reports the end of a sentence, move on anyway.
      const advance = () => { if (currentUtterance === u) next(); }; // each sentence advances once
      watchdog = setTimeout(advance, 4000 + (chunk.length * 120) / rate);
      if (voice) { u.voice = voice; u.lang = voice.lang; }
      u.rate = rate;
      u.onend = advance;
      u.onerror = advance;
      speechSynthesis.speak(u);
    };
    next();
  });
}
