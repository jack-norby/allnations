// Free, built-in browser voice: speech-to-text (SpeechRecognition) and
// text-to-speech (speechSynthesis). Works best in Chrome, Edge and Safari.

const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
export const canListen = !!SR;
export const canSpeak = "speechSynthesis" in window;

// ── Listening ──────────────────────────────────────────────────────────────
// mode "ptt": listen while the button is held, return the text on release.
// mode "call": listen continuously; after a pause in speech, hand the text off.
export class Listener {
  constructor({ onInterim, onFinal, onState, onError, pauseMs = 1000 }) {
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
        this.onError?.(navigator.standalone
          ? "The microphone isn’t available in the home-screen app on this device. Open All Nations in Safari to talk out loud, or type instead."
          : "Microphone access was blocked. Allow the mic for this site in your browser, then try again.");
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

// ── Recording (for iPhone home-screen apps) ───────────────────────────────
// Apple doesn't give home-screen web apps the speech recognition above: the
// button lights up but no words ever arrive. So there we record the voice
// ourselves and hand it to `transcribe` (Gemini) to write down.
// Same interface as Listener: start(mode), release(), pause(), stop(), active.
const AC = window.AudioContext || window.webkitAudioContext;
export const canRecord = !!(navigator.mediaDevices?.getUserMedia && AC);

export class Recorder {
  constructor({ onInterim, onFinal, onAudio, onState, onError, onNotice, onStatus, onLevel, transcribe, warmUp, pauseMs = 1000 }) {
    Object.assign(this, { onInterim, onFinal, onAudio, onState, onError, onNotice, onStatus, onLevel, transcribe, warmUp, pauseMs });
    this.active = false;
    this.mode = "ptt";
    this.capturing = false;
    this.busy = false; // writing down the last recording
    this.ring = [];    // the last half second, so a word said as you press isn't lost
    this._reset();
    // Let go of the mic while the app is in the background; it comes back on the next turn.
    document.addEventListener("visibilitychange", () => {
      if (document.hidden && !this.capturing && !this.active) this._close();
    });
  }

  // False while the mic is still starting up (the app shows "One moment…").
  get ready() { return !this.active || this.capturing; }

  start(mode) {
    if (this.busy) { this.onNotice?.("One moment, still writing down what you said…"); return; }
    this.mode = mode;
    this.active = true;
    this.pressedAt = performance.now();
    this._reset();
    this._wakeAudio();
    this.onState?.("listening");
    this.warmUp?.();
    const attempt = (this._attempt = (this._attempt || 0) + 1);
    this._open()
      .then(() => this._waitRunning())
      .then((running) => {
        if (attempt !== this._attempt) return;
        if (!this.active) { // let go before the mic was ready
          if (this.mode === "ptt") this.onNotice?.("The mic was still starting. Hold the button a moment longer.");
          return;
        }
        if (!running) return this._fail("Tap the microphone button to keep talking.");
        if (this.mode === "ptt") { this.chunks = this.ring.slice(-3); this.onInterim?.("…"); }
        this.capturing = true;
        this.onState?.("listening");
        this._watch(attempt, false);
      })
      .catch((err) => {
        if (attempt !== this._attempt) return;
        this._fail(err?.name === "NotAllowedError"
          ? "Microphone access was blocked. Allow the microphone for All Nations in your iPhone’s Settings, then try again."
          : "Couldn’t turn on the microphone. Tap the mic to try again.");
      });
  }

  // Push-to-talk: finished holding the button. Keep a moment more so
  // the last word isn't clipped, then send.
  release() {
    if (!this.active) return;
    this.active = false;
    this.onState?.("idle");
    if (!this.capturing) return; // still starting: start() explains
    if (performance.now() - this.pressedAt < 350) { // a tap, not speech
      this.capturing = false;
      this.chunks = [];
      this.onLevel?.(0);
      this.onInterim?.("");
      this.onNotice?.("Hold the button while you talk, then let go.");
      return;
    }
    const attempt = this._attempt;
    setTimeout(() => {
      if (attempt !== this._attempt || !this.capturing) return;
      this.capturing = false;
      this.onLevel?.(0);
      this._deliver(this._take());
    }, 150);
  }

  // Stop listening without sending (e.g. while the other person talks).
  // The mic itself stays on for the conversation, so the next turn starts instantly.
  pause() {
    this._attempt = (this._attempt || 0) + 1;
    this.active = false;
    this.capturing = false;
    this._reset();
    this.onLevel?.(0);
    this.onState?.("idle");
  }

  // The conversation is over: turn the mic off.
  stop() {
    this.pause();
    this._close();
  }

  _reset() {
    this.chunks = [];
    this.heard = 0;
    this.voicedMs = 0;
    this.lastVoice = 0;
    this.winFrames = 0;
    this.winPeak = 0;
  }

  // iPhones only let audio start during a tap. If the audio engine went to
  // sleep (after a reply played, or the app was in the background), wake it,
  // or replace it with a fresh one while we still have the tap.
  _wakeAudio() {
    const inTap = navigator.userActivation ? navigator.userActivation.isActive : true;
    if (!this.ctx || this.ctx.state === "closed" || (inTap && this.ctx.state !== "running")) {
      try { if (this.ctx && this.ctx.state !== "closed") this.ctx.close(); } catch {}
      this.ctx = new AC();
    }
    if (this.ctx.state !== "running") this.ctx.resume().catch(() => {});
  }

  async _waitRunning() {
    for (let i = 0; i < 15 && this.ctx.state !== "running"; i++) {
      this.ctx.resume().catch(() => {});
      await new Promise((r) => setTimeout(r, 100));
    }
    return this.ctx.state === "running";
  }

  async _open() {
    const track = this.stream?.getAudioTracks()[0];
    if (!track || track.readyState !== "live") {
      this._close();
      this.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    }
    if (this.graphCtx !== this.ctx || !this.proc) {
      try { this.src?.disconnect(); this.proc?.disconnect(); } catch {}
      this.rate = this.ctx.sampleRate;
      this.ring = [];
      this.src = this.ctx.createMediaStreamSource(this.stream);
      this.proc = this.ctx.createScriptProcessor(4096, 1, 1);
      this.proc.onaudioprocess = (e) => this._onAudio(e.inputBuffer.getChannelData(0));
      this.src.connect(this.proc);
      this.proc.connect(this.ctx.destination); // silent; Safari only runs it when connected
      this.graphCtx = this.ctx;
    }
  }

  _close() {
    try { this.src?.disconnect(); this.proc?.disconnect(); } catch {}
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = this.src = this.proc = this.graphCtx = null;
    this.ring = [];
  }

  // Keep checking while listening: if sound stops arriving altogether (the
  // phone dropped the mic, or a call or another app took the audio), start the
  // mic again; if it still hears nothing, say so instead of sitting there.
  _watch(attempt, retried) {
    this.winFrames = 0;
    this.winPeak = 0;
    setTimeout(async () => {
      if (attempt !== this._attempt || !this.capturing) return;
      const track = this.stream?.getAudioTracks()[0];
      const alive = this.winFrames > 0 && this.winPeak > 0 && track?.readyState === "live";
      if (alive) return this._watch(attempt, false);
      if (retried) { this._close(); return this._fail("The microphone isn’t picking anything up. Tap the mic to try again."); }
      this._close();
      this._wakeAudio();
      try {
        await this._open();
        if (!(await this._waitRunning())) return this._fail("Tap the microphone button to keep talking.");
      } catch { return this._fail("Couldn’t turn on the microphone. Tap the mic to try again."); }
      if (attempt !== this._attempt) return;
      this._watch(attempt, true);
    }, 1500);
  }

  _fail(message) {
    this._attempt = (this._attempt || 0) + 1;
    this.active = false;
    this.capturing = false;
    this.onLevel?.(0);
    this.onInterim?.("");
    this.onState?.("idle");
    this.onError?.(message);
  }

  _onAudio(data) {
    const frame = new Float32Array(data);
    let sum = 0, peak = 0;
    for (let i = 0; i < frame.length; i++) { const x = frame[i]; sum += x * x; if (x > peak) peak = x; else if (-x > peak) peak = -x; }
    const rms = Math.sqrt(sum / frame.length);
    this.ring.push(frame);
    if (this.ring.length > 6) this.ring.shift();
    if (!this.capturing) return;
    this.winFrames++;
    if (peak > this.winPeak) this.winPeak = peak;
    this.onLevel?.(rms);
    if (this.mode === "ptt") {
      if (this.chunks.length * 4096 < this.rate * 90) this.chunks.push(frame); // 90-second limit
      return;
    }
    // Phone call: wait for speech, then send after a pause.
    if (this.heard >= 2 && performance.now() - (this._warmed || 0) > 15000) { this._warmed = performance.now(); this.warmUp?.(); }
    // How loud the room is when nobody's talking: the quietest moment of the
    // last few seconds. A pop as the mic switches on, or your own voice,
    // doesn't count, and it still follows a noisy room up and down.
    const recent = (this.levels ||= []);
    recent.push(rms);
    if (recent.length > 70) recent.shift(); // about 6 seconds
    const floor = Math.min(0.04, ...recent);
    const now = performance.now();
    const threshold = Math.max(0.006, floor * 3);
    const voiced = rms > threshold;
    // How long the sound actually lasted, to a hundredth of a second, so a
    // cough or a click can be told apart from a short "yeah".
    if (voiced) {
      const step = Math.round(this.rate / 100);
      for (let i = 0; i + step <= frame.length; i += step) {
        let e = 0;
        for (let j = i; j < i + step; j++) e += frame[j] * frame[j];
        if (Math.sqrt(e / step) > threshold) this.voicedMs = (this.voicedMs || 0) + 10;
      }
    }
    if (voiced) { this.heard++; this.lastVoice = now; }
    if (this.heard < 2) { if (!voiced) { this.heard = 0; this.voicedMs = 0; } return; } // not talking yet
    if (!this.chunks.length) { this.chunks = this.ring.slice(-4); this.onInterim?.("…"); } // include the lead-in
    else this.chunks.push(frame);
    const tooLong = this.chunks.length * 4096 > this.rate * 90;
    if (now - this.lastVoice > this.pauseMs && this.voicedMs < 280) {
      // Only a cough, a click or a bump: ignore it and keep listening.
      this.chunks = [];
      this.heard = 0;
      this.voicedMs = 0;
      this.onInterim?.("");
      return;
    }
    if (now - this.lastVoice > this.pauseMs || tooLong) {
      this.capturing = false;
      this.active = false;
      this.onLevel?.(0);
      this.onState?.("idle");
      this._deliver(this._take());
    }
  }

  _take() {
    const n = this.chunks.reduce((a, c) => a + c.length, 0);
    const out = new Float32Array(n);
    let o = 0;
    for (const c of this.chunks) { out.set(c, o); o += c.length; }
    this.chunks = [];
    return out;
  }

  async _deliver(samples) {
    if (samples.length < this.rate * 0.35) { // a tap, or a cough or click: not speech
      this.onInterim?.("");
      if (this.mode === "ptt") this.onNotice?.("Hold the button while you talk, then let go.");
      else this._again(); // on a call, keep listening
      return;
    }
    samples = trimSilence(samples, this.rate);
    const wav = toWavBase64(samples, this.rate);
    // The app can take the recording itself (the AI listens to it directly).
    if (this.onAudio?.(wav)) { this.onInterim?.(""); return; }
    this.busy = true;
    this.onStatus?.("Writing down what you said…");
    try {
      const text = await this.transcribe(wav);
      this.busy = false;
      this.onStatus?.("");
      if (text) this.onFinal?.(text);
      else { this.onInterim?.(""); this.onNotice?.("I didn’t catch that. Try again."); this._again(); }
    } catch (err) {
      this.busy = false;
      this.onStatus?.("");
      this.onInterim?.("");
      this.onNotice?.(err?.friendly || "Couldn’t hear that. Try again, or type instead.");
      this._again();
    }
  }

  // In a phone call, keep listening after a miss.
  _again() { if (this.mode === "call" && this.stream) this.start("call"); }
}

// Cut the quiet before and after the person talks: less to send and to process.
function trimSilence(samples, rate) {
  const size = Math.round(rate * 0.02);
  const levels = [];
  for (let i = 0; i + size <= samples.length; i += size) {
    let sum = 0;
    for (let j = i; j < i + size; j++) sum += samples[j] * samples[j];
    levels.push(Math.sqrt(sum / size));
  }
  if (levels.length < 10) return samples;
  const sorted = [...levels].sort((a, b) => a - b);
  const floor = sorted[Math.floor(sorted.length * 0.1)];
  const peak = sorted[sorted.length - 1];
  const threshold = Math.max(0.004, Math.min(floor * 3, peak * 0.15));
  const first = levels.findIndex((l) => l > threshold);
  if (first < 0) return samples; // let Gemini decide
  let last = levels.length - 1;
  while (last > first && levels[last] <= threshold) last--;
  const pad = Math.round(rate * 0.3);
  return samples.subarray(Math.max(0, first * size - pad), Math.min(samples.length, (last + 1) * size + pad));
}

// 16 kHz mono WAV, base64: small to send, and every Gemini model accepts it.
function toWavBase64(samples, rate) {
  const target = 16000;
  const ratio = rate / target;
  const n = Math.floor(samples.length / ratio);
  const buf = new ArrayBuffer(44 + n * 2);
  const v = new DataView(buf);
  const str = (o, t) => { for (let i = 0; i < t.length; i++) v.setUint8(o + i, t.charCodeAt(i)); };
  str(0, "RIFF"); v.setUint32(4, 36 + n * 2, true); str(8, "WAVE");
  str(12, "fmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, target, true); v.setUint32(28, target * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  str(36, "data"); v.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) {
    const a = Math.floor(i * ratio), b = Math.min(samples.length, Math.floor((i + 1) * ratio));
    let sum = 0;
    for (let j = a; j < b; j++) sum += samples[j];
    const x = Math.max(-1, Math.min(1, sum / Math.max(1, b - a)));
    v.setInt16(44 + i * 2, x < 0 ? x * 0x8000 : x * 0x7fff, true);
  }
  const bytes = new Uint8Array(buf);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

// ── Speaking ───────────────────────────────────────────────────────────────
const FEMALE_HINTS = /(samantha|victoria|karen|moira|tessa|fiona|zira|aria|jenny|ava|allison|susan|serena|female|woman|libby|sonia|natasha|google us english$|google uk english female)/i;
const MALE_HINTS = /(aaron|evan|nathan|tom|alex|daniel|arthur|oliver|rishi|david|guy|mark|ryan|male|\bman\b|google uk english male)/i;
// Apple's joke and retro voices (robot, singing, whispering). Never use them.
const NOVELTY = /\b(fred|ralph|albert|junior|kathy|vicki|agnes|bruce|princess|zarvox|trinoids|whisper|wobble|jester|superstar|organ|cellos|bells|boing|bubbles|bahh|bad news|good news|deranged|hysterical|grandpa|grandma|eddy|flo|reed|rocko|sandy|shelley)\b/i;
// Most natural-sounding first; Siri-quality voices on iPhone lead.
const BEST = { m: ["aaron", "evan", "nathan", "tom", "alex", "daniel", "arthur", "oliver", "rishi"], f: ["samantha", "ava", "zoe", "allison", "susan", "serena", "karen", "moira", "tessa", "fiona"] };
const quality = (v) => /premium|enhanced|natural|neural|siri|online/i.test(v.name + " " + v.voiceURI);

export function englishVoices() {
  if (!canSpeak) return [];
  return speechSynthesis.getVoices().filter((v) => /^en[-_]/i.test(v.lang) && !NOVELTY.test(v.name) && !/eloquence/i.test(v.voiceURI));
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
  const best = BEST[gender === "f" ? "f" : "m"];
  const rank = (v) => { const i = best.findIndex((n) => new RegExp(`\\b${n}\\b`, "i").test(v.name)); return i < 0 ? 0 : (best.length - i) / best.length; };
  const score = (v) =>
    (hint.test(v.name) ? 4 : 0) - (other.test(v.name) ? 4 : 0) +
    (quality(v) ? 3 : 0) + rank(v) * 2 +
    (/^en-us/i.test(v.lang) ? 0.5 : 0);
  return voices.slice().sort((a, b) => score(b) - score(a))[0] || null;
}

// iOS/Safari only allow speech after a user gesture; call this from a click.
export function unlockSpeech() {
  unlockPlayer();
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
  if (player && !player.paused) player.pause();
  done?.();
}

// Speak a reply that is still arriving: push() each finished sentence as it
// comes in, then end(). `done` resolves when everything is spoken or stopped.
export function speakStream({ voice, rate = 1 } = {}) {
  stopSpeaking();
  const token = speakToken;
  const queue = [];
  let ended = false, busy = false, watchdog;
  let resolveDone;
  const done = new Promise((r) => (resolveDone = r));
  const finish = () => {
    clearTimeout(watchdog);
    if (finishSpeaking === finish) finishSpeaking = null;
    currentUtterance = null;
    queue.length = 0;
    resolveDone();
  };
  finishSpeaking = finish;
  const pump = () => {
    clearTimeout(watchdog);
    if (token !== speakToken) return finish();
    if (!queue.length) {
      busy = false;
      currentUtterance = null;
      if (ended) finish();
      return;
    }
    busy = true;
    const chunk = queue.shift();
    const u = new SpeechSynthesisUtterance(chunk);
    currentUtterance = u;
    const advance = () => { if (currentUtterance === u) pump(); }; // each sentence advances once
    // If the browser never reports the end of a sentence, move on anyway.
    watchdog = setTimeout(advance, 4000 + (chunk.length * 120) / rate);
    if (voice) { u.voice = voice; u.lang = voice.lang; }
    u.rate = rate;
    u.onend = advance;
    u.onerror = advance;
    speechSynthesis.speak(u);
  };
  if (!canSpeak) finish();
  return {
    push(sentence) {
      sentence = sentence?.trim();
      if (!sentence || token !== speakToken || !canSpeak) return;
      queue.push(sentence);
      if (!busy) pump();
    },
    end() { ended = true; if (!busy) pump(); },
    done,
  };
}

// Split text into finished sentences plus whatever is still being written.
// (A sentence is finished once its . ! or ? is followed by a space.)
export function splitSentences(text) {
  const re = /[\s\S]*?[.!?…]+["”’)]*(?=\s)/g;
  const done = [];
  let m, last = 0;
  while ((m = re.exec(text))) { if (m[0].trim()) done.push(m[0].trim()); last = re.lastIndex; }
  return { done, rest: text.slice(last).trim() };
}

// Speak a whole piece of text, sentence by sentence (long utterances get cut
// off in some browsers). Resolves when finished or stopped.
// ── Natural voices ─────────────────────────────────────────────────────────
// Audio made by Gemini plays through one <audio> element. iPhones only let a
// page play sound after a tap, so unlockSpeech() wakes it during the tap; an
// <audio> element also keeps playing with the ringer switch on silent.
let player = null;
const SILENT_WAV = "data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQAAAAA=";
function unlockPlayer() {
  if (typeof Audio === "undefined") return;
  if (!player) { player = new Audio(); player.playsInline = true; player.preload = "auto"; }
  if (player.dataset.unlocked) return;
  player.src = SILENT_WAV;
  player.play().then(() => { player.dataset.unlocked = "1"; }).catch(() => {});
}

// Natural voices from Gemini, with the same push / end / done interface as
// speakStream. The whole reply is voiced in one request (free limits are
// small). If that fails for any reason, the device voice reads it instead.
export function speakNatural({ synth, fallbackVoice, rate = 1, onFallback } = {}) {
  stopSpeaking();
  const token = speakToken;
  const parts = [];
  let resolveDone, url = null;
  const done = new Promise((r) => (resolveDone = r));
  const finish = () => {
    if (finishSpeaking === finish) finishSpeaking = null;
    if (url) { URL.revokeObjectURL(url); url = null; }
    resolveDone();
  };
  finishSpeaking = finish;
  const fallback = (err) => {
    if (token !== speakToken) return finish();
    onFallback?.(err);
    finishSpeaking = null;
    const text = parts.join(" ");
    speak(text, { voice: fallbackVoice, rate }).then(finish);
    // stopSpeaking() during the fallback must still end this one
    const inner = finishSpeaking;
    finishSpeaking = () => { inner?.(); finish(); };
  };
  return {
    push(sentence) { sentence = sentence?.trim(); if (sentence && token === speakToken) parts.push(sentence); },
    async end() {
      if (token !== speakToken || !parts.length) return finish();
      let audio;
      try { audio = await synth(parts.join(" ")); }
      catch (err) { return fallback(err); }
      if (token !== speakToken) return finish();
      try {
        unlockPlayer();
        url = URL.createObjectURL(toWavBlob(audio));
        player.src = url;
        player.playbackRate = rate;
        player.onended = finish;
        player.onerror = () => fallback(new Error("Couldn’t play the audio"));
        // If the audio never reports finishing, move on anyway.
        player.onloadedmetadata = () => {
          const ms = (player.duration / rate) * 1000 + 4000;
          if (isFinite(ms)) setTimeout(() => { if (finishSpeaking === finish && token === speakToken) finish(); }, ms);
        };
        await player.play();
      } catch (err) {
        fallback(err);
      }
    },
    done,
  };
}

// Gemini sends raw 16-bit PCM (or a WAV file); <audio> needs a WAV file.
function toWavBlob({ data, mimeType = "" }) {
  const bin = atob(data);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  if (/wav/i.test(mimeType) || (bin.slice(0, 4) === "RIFF")) return new Blob([bytes], { type: "audio/wav" });
  const rate = parseInt(mimeType.match(/rate=(\d+)/)?.[1] || "24000", 10);
  const head = new DataView(new ArrayBuffer(44));
  const str = (o, t) => { for (let i = 0; i < t.length; i++) head.setUint8(o + i, t.charCodeAt(i)); };
  str(0, "RIFF"); head.setUint32(4, 36 + bytes.length, true); str(8, "WAVE");
  str(12, "fmt "); head.setUint32(16, 16, true); head.setUint16(20, 1, true); head.setUint16(22, 1, true);
  head.setUint32(24, rate, true); head.setUint32(28, rate * 2, true); head.setUint16(32, 2, true); head.setUint16(34, 16, true);
  str(36, "data"); head.setUint32(40, bytes.length, true);
  return new Blob([head.buffer, bytes], { type: "audio/wav" });
}

// Gemini's voices, picked to sound like ordinary people chatting.
const NATURAL_VOICES = {
  m: ["Achird", "Umbriel", "Zubenelgenubi", "Algieba", "Puck", "Iapetus", "Sadachbia", "Charon"],
  f: ["Aoede", "Callirrhoe", "Sulafat", "Despina", "Leda", "Vindemiatrix", "Achernar", "Kore"],
};
export const naturalVoiceNames = NATURAL_VOICES;
// The same person always gets the same voice.
export function naturalVoiceFor(person, preferred) {
  if (preferred) return preferred;
  const list = NATURAL_VOICES[person.gender === "f" ? "f" : "m"];
  let h = 0;
  for (const c of person.name || "") h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return list[h % list.length];
}

export function speak(text, { voice, rate = 1 } = {}) {
  if (!canSpeak || !text) return Promise.resolve();
  const s = speakStream({ voice, rate });
  const { done, rest } = splitSentences(text.replace(/\s+/g, " ") + " ");
  [...done, rest].forEach((x) => s.push(x));
  s.end();
  return s.done;
}
