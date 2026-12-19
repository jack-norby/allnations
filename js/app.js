import { WORLDVIEWS, RELATIONSHIPS, DIFFICULTIES, GROUP_ORDER, pick, makePerson } from "./personas.js";
import { personaSystemPrompt, KICKOFF, coachSystemPrompt, transcriptForCoach } from "./prompts.js";
import { chat, parseJSON, PROVIDERS, CLAUDE_MODELS, LLMError, transcribeAudio, warmUpGemini, speechAudio, warmUpSpeech } from "./llm.js";
import { Listener, Recorder, canListen, canRecord, canSpeak, speak, speakStream, splitSentences, stopSpeaking, pickVoice, englishVoices, onVoicesReady, unlockSpeech, speakNatural, naturalVoiceFor, naturalVoiceNames } from "./voice.js";

// ── Storage ────────────────────────────────────────────────────────────────
const store = {
  get(key, fallback) {
    try { const v = localStorage.getItem(key); return v ? JSON.parse(v) : fallback; } catch { return fallback; }
  },
  set(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) { toast("Couldn’t save (storage full?)"); }
  },
};

const DEFAULT_SETTINGS = {
  provider: "gemini",
  keys: {},
  models: { gemini: "auto", openrouter: "openrouter/free", claude: "claude-opus-5-5" },
  voiceM: "", voiceF: "", rate: 1, pauseMs: 1000, speak: true,
  voiceStyle: "natural", naturalM: "", naturalF: "",
};
let settings = { ...DEFAULT_SETTINGS, ...store.get("ra.settings", {}) };
settings.models = { ...DEFAULT_SETTINGS.models, ...settings.models };
if (settings.pauseMs === 1600) settings.pauseMs = DEFAULT_SETTINGS.pauseMs; // the old default was slow
// iPhone home-screen apps don't get the browser's speech recognition, so there
// (and in browsers without it) the app records your voice and Gemini writes it down.
const standalone = matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const useRecorder = canRecord && (!canListen || (isIOS && standalone));
const canTalk = useRecorder || canListen;

let selection = { worldviewId: "surprise", relationshipId: "coffee", difficultyId: "easy", mode: canTalk ? "ptt" : "type", ...store.get("ra.selection", {}) };
let history = store.get("ra.history", []);

const saveSettings = () => { const { _geminiAuto, _geminiNoThinkCfg, ...s } = settings; store.set("ra.settings", s); };
const saveSelection = () => store.set("ra.selection", selection);
const saveHistory = () => store.set("ra.history", history.slice(0, 100));

// ── Small DOM helpers ──────────────────────────────────────────────────────
const $ = (sel) => document.querySelector(sel);
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat()) if (c != null && c !== false) el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return el;
}
let toastTimer;
function toast(text) {
  const t = $("#toast");
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 3500);
}

const VIEWS = ["home", "chat", "feedback", "history", "settings"];
function show(name) {
  for (const v of VIEWS) $(`#view-${v}`).hidden = v !== name;
  window.scrollTo(0, 0);
  if (name === "home") renderHome();
  if (name === "history") renderHistory();
  if (name === "settings") renderSettings();
}
document.addEventListener("click", (e) => {
  const go = e.target.closest("[data-go]");
  if (go) show(go.dataset.go);
});

const byId = (list, id) => list.find((x) => x.id === id);

// Shift the background light to match the worldview family.
function setTint(worldviewId) {
  const group = byId(WORLDVIEWS, worldviewId)?.group;
  if (group) document.body.dataset.tint = group;
  else delete document.body.dataset.tint;
}

// ── Home / setup ───────────────────────────────────────────────────────────
function renderHome() {
  $("#setup-banner").hidden = !!settings.keys[settings.provider];
  setTint(selection.worldviewId);

  renderResume();
  renderInstall();

  const last = history.find((r) => r.feedback?.focus);
  const lf = $("#last-focus");
  lf.hidden = !last;
  if (last) lf.replaceChildren(h("strong", {}, "Last time’s focus: "), last.feedback.focus);

  // Worldviews, grouped
  const list = $("#worldview-list");
  list.replaceChildren();
  const wvButton = (id, label, blurb, extra = "") =>
    h("button", {
      class: `wv ${extra}`, "aria-pressed": String(selection.worldviewId === id),
      onclick: () => { selection.worldviewId = id; saveSelection(); renderHome(); },
    }, h("strong", {}, label), h("span", {}, blurb));
  list.append(h("div", { class: "grid" }, wvButton("surprise", "Surprise me", "Random worldview and person", "surprise")));
  for (const group of GROUP_ORDER) {
    list.append(h("div", { class: "group-label" }, group));
    list.append(h("div", { class: "grid" }, WORLDVIEWS.filter((w) => w.group === group).map((w) => wvButton(w.id, w.label, w.blurb))));
  }

  $("#relationship-list").replaceChildren(
    ...RELATIONSHIPS.map((r) => h("button", {
      class: "chip", "aria-pressed": String(selection.relationshipId === r.id),
      onclick: () => { selection.relationshipId = r.id; saveSelection(); renderHome(); },
    }, r.label)),
  );

  $("#difficulty-list").replaceChildren(
    ...DIFFICULTIES.map((d) => h("button", {
      class: "seg", "aria-pressed": String(selection.difficultyId === d.id),
      onclick: () => { selection.difficultyId = d.id; saveSelection(); renderHome(); },
    }, h("strong", {}, d.label), h("span", {}, d.hint))),
  );

  for (const btn of document.querySelectorAll("#mode-list .mode")) {
    const m = btn.dataset.mode;
    btn.disabled = m !== "type" && !canTalk;
    btn.setAttribute("aria-pressed", String(selection.mode === m));
    btn.onclick = () => { selection.mode = m; saveSelection(); renderHome(); };
  }
  const note = $("#voice-support-note");
  note.hidden = canTalk;
  note.textContent = "Voice input isn’t supported in this browser. Use Chrome, Edge or Safari to talk out loud; typing works everywhere.";
}

function renderResume() {
  const c = getCurrent();
  const el = $("#resume-banner");
  const wv = c && byId(WORLDVIEWS, c.worldviewId);
  el.hidden = !wv;
  if (!wv) return;
  const rel = byId(RELATIONSHIPS, c.relationshipId);
  el.replaceChildren(
    h("div", {}, h("strong", {}, "Unfinished conversation: "), `${c.person.name} · ${wv.label}${rel ? " · " + rel.label : ""}`),
    h("div", { class: "banner-actions" },
      h("button", { class: "btn primary small", onclick: () => { unlockSpeech(); resumeConversation(c); } }, "Continue"),
      h("button", { class: "btn small", onclick: () => { const s = rebuildSession(c); if (s) runCoach(s); } }, "Get feedback"),
      h("button", { class: "btn ghost small", onclick: () => {
        if (!confirm(`Delete your unfinished conversation with ${c.person.name}?`)) return;
        clearCurrent(); renderHome();
      } }, "Delete"),
    ),
  );
}

$("#start-btn").addEventListener("click", () => {
  if (!settings.keys[settings.provider]) {
    toast("First, add a free AI key in Settings.");
    show("settings");
    return;
  }
  unlockSpeech();
  startConversation();
});

// ── Shareable scenario links ──────────────────────────────────────────────
// e.g. …/allnations/?w=lds&r=coworker&d=medium opens with that scenario picked,
// so a small group can all practice the same conversation.
function scenarioLabel() {
  const wv = selection.worldviewId === "surprise" ? "Surprise me" : byId(WORLDVIEWS, selection.worldviewId)?.label;
  return [wv, byId(RELATIONSHIPS, selection.relationshipId)?.label, byId(DIFFICULTIES, selection.difficultyId)?.label].filter(Boolean).join(" · ");
}

function applyScenarioLink() {
  const q = new URLSearchParams(location.search);
  if (!q.has("w") && !q.has("r") && !q.has("d")) return false;
  const w = q.get("w"), r = q.get("r"), d = q.get("d");
  if (w && (w === "surprise" || byId(WORLDVIEWS, w))) selection.worldviewId = w;
  if (r && byId(RELATIONSHIPS, r)) selection.relationshipId = r;
  if (d && byId(DIFFICULTIES, d)) selection.difficultyId = d;
  saveSelection();
  window.history.replaceState(null, "", location.pathname); // tidy the address bar
  return true;
}

$("#share-btn").addEventListener("click", async () => {
  const url = `${location.origin}${location.pathname}?` + new URLSearchParams({ w: selection.worldviewId, r: selection.relationshipId, d: selection.difficultyId });
  const text = `Practice this conversation on All Nations: ${scenarioLabel()}`;
  if (navigator.share) {
    try { await navigator.share({ title: "All Nations", text, url }); } catch {}
    return;
  }
  try { await navigator.clipboard.writeText(url); toast("Link copied. Send it to your group!"); }
  catch { prompt("Copy this link:", url); }
});

// ── Install to home screen ────────────────────────────────────────────────
let installPrompt = null;

if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); installPrompt = e; if (!$("#view-home").hidden) renderInstall(); });
addEventListener("appinstalled", () => { installPrompt = null; renderInstall(); });

function renderInstall() {
  const card = $("#install-card");
  const show = !standalone && !store.get("ra.installDismissed", false) && (installPrompt || isIOS);
  card.hidden = !show;
  if (!show) return;
  $("#install-btn").hidden = !installPrompt;
  $("#install-how").textContent = installPrompt
    ? "It opens full-screen, like an app. No app store needed."
    : "In Safari, tap the Share button, then “Add to Home Screen.” It opens full-screen, like an app.";
}
$("#install-btn").addEventListener("click", async () => {
  if (!installPrompt) return;
  installPrompt.prompt();
  await installPrompt.userChoice.catch(() => {});
  installPrompt = null;
  renderInstall();
});
$("#install-dismiss").addEventListener("click", () => { store.set("ra.installDismissed", true); renderInstall(); });

// ── Conversation ───────────────────────────────────────────────────────────
let session = null;
let callActive = false;
let isSpeaking = false;
let interimEl = null;

const listener = new (useRecorder ? Recorder : Listener)({
  onInterim: (text) => (text ? showInterim(text) : clearInterim()),
  onFinal: (text) => { clearInterim(); sendUser(text); },
  // Recorder only: with Gemini, the AI listens to the recording directly.
  onAudio: (wav) => { if (settings.provider !== "gemini" || !settings.keys?.gemini) return false; sendVoice(wav); return true; },
  onState: () => updateMicUI(),
  onError: (msg) => { callActive = false; clearInterim(); updateMicUI(); toast(msg); },
  // Recorder only:
  onNotice: (msg) => toast(msg),
  onStatus: (text) => setStatus(text),
  // The ring on the mic grows with your voice, so you can see it hearing you.
  onLevel: (rms) => {
    const mic = $("#mic-btn");
    if (!mic) return;
    mic.style.setProperty("--lvl", rms ? Math.min(1, Math.sqrt(rms / 0.08)).toFixed(2) : "0");
    if (rms && mic.classList.contains("starting")) updateMicUI();
  },
  transcribe: (wav) => transcribeAudio(settings, wav),
  warmUp: () => { warmUpGemini(settings); if (useNaturalVoice()) warmUpSpeech(settings); },
});

// ── Unfinished conversation, saved after every message ─────────────────────
// So closing the tab, a phone call or a crash never loses a conversation.
const saveCurrent = () => {
  if (!session) return;
  const { id, startedAt, worldview, relationship, difficulty, person, mode, messages } = session;
  store.set("ra.current", { id, startedAt, worldviewId: worldview.id, relationshipId: relationship.id, difficultyId: difficulty.id, person, mode,
    messages: messages.map(({ audio, ...m }) => m) }); // recordings are too big to keep
};
const getCurrent = () => {
  const c = store.get("ra.current", null);
  return c?.messages?.some((m) => m.role === "user" && !m.hidden) ? c : null;
};
const clearCurrent = () => { try { localStorage.removeItem("ra.current"); } catch {} };

// Rebuild a conversation from what was saved (unfinished, or from History).
function rebuildSession(saved) {
  const worldview = byId(WORLDVIEWS, saved.worldviewId);
  if (!worldview || !saved.person) return null;
  const s = {
    id: saved.id,
    startedAt: saved.startedAt || saved.date,
    worldview,
    relationship: byId(RELATIONSHIPS, saved.relationshipId) || RELATIONSHIPS[0],
    difficulty: byId(DIFFICULTIES, saved.difficultyId) || DIFFICULTIES[0],
    person: saved.person,
    mode: saved.mode === "type" || canTalk ? saved.mode || "type" : "type",
    messages: saved.messages.map((m) => ({ ...m })),
    busy: false,
  };
  s.system = personaSystemPrompt(s);
  return s;
}

// Starting something new: keep the unfinished one in History instead of losing it.
function shelveCurrent() {
  const c = getCurrent();
  if (!c) return;
  const s = rebuildSession(c);
  if (s) { saveRecord(recordFor(s)); toast(`Your conversation with ${s.person.name} was saved to History.`); }
  clearCurrent();
}

function resumeConversation(saved) {
  const s = rebuildSession(saved);
  if (!s) { clearCurrent(); toast("That conversation couldn’t be reopened."); renderHome(); return; }
  session = s;
  openChat();
  for (const m of s.messages) if (!m.hidden) addBubble(m.role, m.text);
  const last = s.messages[s.messages.length - 1];
  if (last.role === "user") requestReply(); // their reply never arrived: ask again
  else setStatus("Welcome back. It’s your turn.");
}

function startConversation({ worldviewId } = {}) {
  shelveCurrent();
  const wvId = worldviewId || selection.worldviewId;
  const worldview = (wvId !== "surprise" && byId(WORLDVIEWS, wvId)) || pick(WORLDVIEWS);
  const relationship = byId(RELATIONSHIPS, selection.relationshipId) || RELATIONSHIPS[0];
  const difficulty = byId(DIFFICULTIES, selection.difficultyId) || DIFFICULTIES[0];
  const person = makePerson(worldview);
  session = {
    id: Date.now().toString(36),
    startedAt: new Date().toISOString(),
    worldview, relationship, difficulty, person,
    mode: selection.mode,
    messages: [{ role: "user", text: KICKOFF, hidden: true }],
    busy: false,
  };
  session.system = personaSystemPrompt(session);
  openChat();
  requestReply();
}

// Set up the conversation screen for `session`.
function openChat() {
  const { worldview, relationship, difficulty, person } = session;
  callActive = false;
  if (settings.speak && useNaturalVoice()) warmUpSpeech(settings); // their first line comes sooner
  setTint(worldview.id);

  $("#chat-avatar").textContent = person.name[0];
  $("#chat-name").textContent = person.name;
  $("#chat-sub").textContent = `${worldview.label} · ${relationship.short || relationship.label} · ${difficulty.label}`;
  $("#speaker-toggle").setAttribute("aria-pressed", String(settings.speak));
  $("#voice-row").hidden = session.mode === "type";
  $("#text-input").value = "";
  $("#text-input").placeholder = session.mode === "type" ? "Type your reply…" : "Or type a reply…";

  const msgs = $("#messages");
  msgs.replaceChildren(h("div", { class: "scene" }, relationship.scene(`${person.name} (${person.age})`) + ` ${person.gender === "m" ? "He" : "She"}’s ${aOrAn(worldview.label)} ${worldview.label}.`));
  show("chat");
  updateMicUI();
}

function aOrAn(word) { return /^[aeiou]/i.test(word) ? "an" : "a"; }

function addBubble(role, text) {
  const el = h("div", { class: `msg ${role === "user" ? "me" : "them"}` }, text);
  $("#messages").append(el);
  scrollDown();
  return el;
}
function scrollDown() { const m = $("#messages"); m.scrollTop = m.scrollHeight; }

function showInterim(text) {
  if (!text) return;
  if (!interimEl) { interimEl = h("div", { class: "msg me interim" }); $("#messages").append(interimEl); }
  interimEl.textContent = text;
  scrollDown();
}
function clearInterim() { interimEl?.remove(); interimEl = null; }

function setStatus(text, onclick) {
  const s = $("#status");
  s.textContent = text || "";
  s.style.cursor = onclick ? "pointer" : "";
  s.onclick = onclick || null;
}

function sendUser(text) {
  text = text.trim();
  if (!text || !session) return;
  if (session.busy) { toast("Hang on, they’re still replying."); return; }
  stopSpeaking();
  clearErrors();
  session.messages.push({ role: "user", text });
  saveCurrent();
  addBubble("user", text);
  requestReply();
}

// A spoken turn when the AI hears the recording itself: their reply starts
// right away, and your words are written down at the same time for the
// screen, the history and the coaching.
const HEARD_NOTE = "(They said this out loud. The recording is attached: reply to what they said.)";
function sendVoice(wav) {
  if (!session) return;
  if (session.busy) { toast("Hang on, they’re still replying."); return; }
  stopSpeaking();
  clearErrors();
  clearInterim();
  const s = session;
  const msg = { role: "user", text: "…", audio: wav };
  s.messages.push(msg);
  const bubble = addBubble("user", "…");
  bubble.classList.add("interim");
  // The reply matters most, so its upload goes first and gets the whole
  // connection; your words are written down once their reply starts arriving.
  let started = false;
  const writeDown = () => {
    if (started) return;
    started = true;
    transcribeAudio(settings, wav)
      .then((text) => text || "(couldn’t make out the words)")
      .catch(() => "(spoken message)")
      .then((text) => {
        msg.text = text;
        bubble.textContent = text;
        bubble.classList.remove("interim");
        if (s.messages.at(-1) !== msg) delete msg.audio; // they've replied: no need to send it again
        if (session === s) { saveCurrent(); scrollDown(); }
      });
  };
  requestReply({ onFirstText: writeDown }).finally(writeDown);
}

// Merge back-to-back turns from the same side (e.g. after a failed reply).
function apiMessages() {
  const out = [];
  for (const m of session.messages) {
    const text = m.audio ? HEARD_NOTE : m.text;
    const last = out[out.length - 1];
    if (last && last.role === m.role) { last.text += "\n\n" + text; if (m.audio) last.audio = m.audio; }
    else out.push({ role: m.role, text, ...(m.audio ? { audio: m.audio } : {}) });
  }
  return out;
}

// "*leans back*", "*takes a sip*", "*laughs*" are stage directions; "*really*" is emphasis.
const ACTION_WORDS = /^(smiles?|grins?|laughs?|chuckles?|sighs?|nods?|shrugs?|pauses?|winks?|frowns?|blinks?|beams?|smirks?)$/i;
function isAction(inner) {
  const words = inner.trim().split(/\s+/);
  if (words.length === 1) return ACTION_WORDS.test(words[0].replace(/[^a-z]/gi, ""));
  return /^[a-z]+(s|ed)$/i.test(words[0]) && !/^(is|was|has|does|this|yes|always|perhaps|unless|across|thus|less|plus)$/i.test(words[0]);
}

function cleanReply(text, name) {
  return text
    .replace(/\*{1,2}([^*]{1,80})\*{1,2}/g, (m, inner) => (isAction(inner) ? "" : inner)) // drop *smiles*, keep *really*
    .replace(/\([^)]*(smiles|laughs|pauses|sighs|nods)[^)]*\)/gi, "")
    .replace(new RegExp(`^\\s*${name}\\s*:\\s*`, "i"), "")
    .replace(/^"(.*)"$/s, "$1")
    .replace(/[ \t]+/g, " ")
    .trim();
}

function clearErrors() { document.querySelectorAll("#messages .msg.error").forEach((e) => e.remove()); }

// The same clean-up for a reply that is still arriving: hide a half-written
// *action* and an opening quote mark until the rest comes in.
function cleanPartial(text, name) {
  const stars = (text.match(/\*/g) || []).length;
  if (stars % 2) text = text.slice(0, text.lastIndexOf("*"));
  return text
    .replace(/\*{1,2}([^*]{1,80})\*{1,2}/g, (m, inner) => (isAction(inner) ? "" : inner))
    .replace(/\([^)]*(smiles|laughs|pauses|sighs|nods)[^)]*\)/gi, "")
    .replace(new RegExp(`^\\s*${name}\\s*:\\s*`, "i"), "")
    .replace(/^\s*"/, "")
    .replace(/[ \t]+/g, " ")
    .trimStart();
}

// ── Natural voices ─────────────────────────────────────────────────────────
const pacificDay = () => new Date().toLocaleDateString("en-CA", { timeZone: "America/Los_Angeles" });
let naturalWarned = false;
function useNaturalVoice() {
  return settings.voiceStyle !== "device" && !!settings.keys?.gemini && store.get("ra.naturalOff", "") !== pacificDay();
}
function naturalVoiceFailed(err) {
  console.warn("Natural voice failed, using the device voice:", err);
  if (err?.daily) {
    store.set("ra.naturalOff", pacificDay());
    toast("Today’s free natural voices are used up, so replies use this device’s voice until tomorrow.");
  } else if (!naturalWarned) {
    toast("The natural voice didn’t load, so this reply used the device’s voice.");
  }
  naturalWarned = true;
}

async function requestReply({ onFirstText } = {}) {
  const s = session;
  const name = s.person.name;
  clearErrors();
  s.busy = true;
  updateMicUI();
  setStatus(`${name} is thinking…`);
  const typing = h("div", { class: "msg them typing" }, h("i"), h("i"), h("i"));
  $("#messages").append(typing);
  scrollDown();

  // Natural (Gemini) voices speak the whole reply once it's written;
  // the device voice speaks as words arrive, a sentence at a time.
  let raw = "", bubble = null, spoken = 0, speaker = null;
  const voiceOn = () => settings.speak && canSpeak && session === s;
  const say = (sentence) => {
    if (!voiceOn()) return;
    if (!speaker) {
      const deviceVoice = pickVoice(s.person.gender, s.person.gender === "m" ? settings.voiceM : settings.voiceF);
      speaker = useNaturalVoice()
        ? speakNatural({
            synth: (text) => speechAudio(settings, text, naturalVoiceFor(s.person, s.person.gender === "m" ? settings.naturalM : settings.naturalF)),
            fallbackVoice: deviceVoice, rate: settings.rate, onFallback: naturalVoiceFailed,
          })
        : speakStream({ voice: deviceVoice, rate: settings.rate });
      $("#chat-avatar").classList.add("speaking");
      isSpeaking = true;
      setStatus(s.mode === "call" ? `${name} is talking. Tap here to interrupt.` : `${name} is talking. Tap here to skip.`, () => stopSpeaking());
      updateMicUI();
      speaker.done.then(() => {
        isSpeaking = false;
        $("#chat-avatar").classList.remove("speaking");
        if (session === s) updateMicUI();
      });
    }
    speaker.push(sentence);
  };
  const onText = (delta) => {
    if (session !== s) return;
    if (onFirstText) { onFirstText(); onFirstText = null; }
    raw += delta;
    const shown = cleanPartial(raw, name);
    if (!shown) return;
    if (!bubble) { typing.remove(); bubble = addBubble("assistant", ""); }
    bubble.textContent = shown;
    scrollDown();
    const { done } = splitSentences(shown);
    for (; spoken < done.length; spoken++) say(done[spoken]);
  };
  const onRetry = () => { if (session === s && !bubble) setStatus(`${name} is thinking… (the AI is busy, trying again)`); };

  try {
    const full = await chat(settings, { system: s.system, messages: apiMessages(), purpose: "chat", onText, onRetry });
    if (session !== s) return;
    const text = cleanReply(full, name) || full;
    typing.remove();
    if (!bubble) bubble = addBubble("assistant", "");
    bubble.textContent = text;
    scrollDown();
    s.messages.push({ role: "assistant", text });
    // Once a recording is answered and written down, the words are enough.
    for (const m of s.messages) if (m.audio && m.text !== "…") delete m.audio;
    saveCurrent();
    s.busy = false;
    // Speak whatever hasn't been spoken yet (or all of it, if nothing streamed).
    const { done, rest } = splitSentences(cleanPartial(full, name).replace(/"\s*$/, ""));
    for (; spoken < done.length; spoken++) say(done[spoken]);
    if (rest) say(rest);
    if (speaker) {
      speaker.end();
      await speaker.done;
    }
    if (!isSpeaking && session === s) setStatus("");
  } catch (err) {
    if (session !== s) return;
    typing.remove();
    bubble?.remove(); // a half-finished reply is dropped; "Try again" asks for a fresh one
    if (speaker) stopSpeaking();
    s.busy = false;
    const friendly = err instanceof LLMError ? err.friendly : "Something went wrong.";
    console.error(err);
    const errEl = h("div", { class: "msg error" }, friendly + " ",
      h("button", { class: "btn small", onclick: () => { errEl.remove(); requestReply(); } }, "Try again"));
    $("#messages").append(errEl);
    scrollDown();
    setStatus("");
    if (s.mode === "call" && callActive) listener.start("call");
    updateMicUI();
    return;
  }
  // A newer turn may have started while they were talking (e.g. you typed over them).
  if (session !== s || s.busy) return;
  afterReply();
}

function afterReply() {
  setStatus("");
  if (session.mode === "call" && callActive) listener.start("call");
  updateMicUI();
}

function updateMicUI() {
  if (!session) return;
  const mic = $("#mic-btn");
  const label = $("#mic-label");
  mic.classList.remove("live", "in-call", "held", "starting");
  const listening = listener.active;
  const starting = listening && listener.ready === false; // the mic is still switching on
  if (starting) mic.classList.add("starting");
  if (session.mode === "ptt") {
    mic.setAttribute("aria-label", "Hold to talk");
    if (listening) { mic.classList.add("live", "held"); label.textContent = starting ? "Mic starting…" : "Listening… release to send"; }
    else label.textContent = matchMedia("(pointer: fine)").matches ? "Hold to talk (or hold Space)" : "Hold to talk";
  } else if (session.mode === "call") {
    if (!callActive) { label.textContent = "Tap to start the call"; mic.setAttribute("aria-label", "Start call"); }
    else {
      mic.classList.add(listening ? "live" : "in-call");
      mic.setAttribute("aria-label", "End call");
      label.textContent = starting ? "Mic starting…" : listening ? "Listening… (tap to end call)" : isSpeaking ? "Tap to interrupt" : "On the call (tap to end)";
      if (listening) setStatus("Your turn. Just talk.");
    }
  }
  if (session.busy && !isSpeaking) label.textContent = session.mode === "call" && callActive ? "On the call (tap to end)" : "Wait for their reply…";
}

// Push-to-talk: hold the mic button or the space bar.
const mic = $("#mic-btn");
mic.addEventListener("contextmenu", (e) => e.preventDefault());
mic.addEventListener("pointerdown", (e) => {
  if (!session) return;
  if (session.mode === "ptt") {
    e.preventDefault();
    mic.setPointerCapture?.(e.pointerId);
    pttDown();
  }
});
const pttUp = () => { if (session?.mode === "ptt" && listener.active) listener.release(); updateMicUI(); };
mic.addEventListener("pointerup", pttUp);
mic.addEventListener("pointercancel", pttUp);
mic.addEventListener("click", () => {
  if (session?.mode !== "call") return;
  if (callActive && isSpeaking) { stopSpeaking(); return; } // interrupt them, stay on the call
  if (callActive) {
    callActive = false;
    listener.stop();
    clearInterim();
    setStatus("Call paused. Tap the button to keep talking.");
  } else {
    callActive = true;
    stopSpeaking();
    if (!session.busy) listener.start("call");
  }
  updateMicUI();
});

function pttDown() {
  if (session.busy) { toast("Wait for their reply first."); return; }
  stopSpeaking();
  setStatus("");
  listener.start("ptt");
  updateMicUI();
}

let spaceHeld = false;
document.addEventListener("keydown", (e) => {
  if (e.code !== "Space" || e.repeat || $("#view-chat").hidden || session?.mode !== "ptt") return;
  if (["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement?.tagName)) return;
  e.preventDefault();
  spaceHeld = true;
  pttDown();
});
document.addEventListener("keyup", (e) => {
  if (e.code !== "Space" || !spaceHeld) return;
  e.preventDefault();
  spaceHeld = false;
  pttUp();
});

$("#text-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const input = $("#text-input");
  if (session?.busy) { toast("Hang on, they’re still replying."); return; }
  const text = input.value;
  input.value = "";
  if (callActive) listener.pause();
  sendUser(text);
});

$("#speaker-toggle").addEventListener("click", () => {
  settings.speak = !settings.speak;
  saveSettings();
  $("#speaker-toggle").setAttribute("aria-pressed", String(settings.speak));
  if (!settings.speak) stopSpeaking();
  toast(settings.speak ? "Replies will be read aloud." : "Replies won’t be read aloud.");
});

function userTurns() { return session ? session.messages.filter((m) => m.role === "user" && !m.hidden).length : 0; }

function endConversation() {
  callActive = false;
  listener.stop();
  stopSpeaking();
  clearInterim();
}

$("#chat-back").addEventListener("click", () => {
  // Nothing is lost: it stays saved, and Home offers to continue it.
  if (userTurns() === 0) clearCurrent();
  endConversation();
  session = null;
  show("home");
});

$("#finish-btn").addEventListener("click", () => {
  if (!session) return;
  const turns = userTurns();
  if (turns === 0) { toast("Say something first!"); return; }
  if (turns < 3 && !confirm("That was a short conversation. Get feedback anyway?")) return;
  endConversation();
  runCoach(session);
});

// ── Coaching ───────────────────────────────────────────────────────────────
async function runCoach(s) {
  show("feedback");
  const body = $("#feedback-body");
  body.replaceChildren(h("div", { class: "loading" }, h("div", { class: "spinner" }), "Your coach is reviewing the conversation…"));
  const record = recordFor(s);
  try {
    const raw = await chat(settings, {
      system: coachSystemPrompt(),
      messages: [{ role: "user", text: transcriptForCoach(s) }],
      json: true,
      purpose: "coach",
    });
    record.feedback = parseJSON(raw);
    if (!record.feedback) throw new LLMError("bad json", { friendly: "The coach’s reply couldn’t be read. Try again." });
  } catch (err) {
    console.error(err);
    body.replaceChildren(
      h("div", { class: "loading" },
        h("p", {}, err instanceof LLMError ? err.friendly : "Something went wrong getting feedback."),
        h("div", { class: "fb-actions" },
          h("button", { class: "btn primary", onclick: () => runCoach(s) }, "Try again"),
          h("button", { class: "btn", onclick: () => { saveRecord(record); clearCurrent(); show("home"); } }, "Save without feedback"),
        ),
      ),
    );
    return;
  }
  saveRecord(record);
  if (store.get("ra.current", null)?.id === record.id) clearCurrent();
  renderFeedback(record, true);
}

function recordFor(s) {
  return {
    id: s.id,
    date: s.startedAt,
    worldviewId: s.worldview.id,
    worldview: s.worldview.label,
    relationship: s.relationship.label,
    relationshipId: s.relationship.id,
    difficulty: s.difficulty.label,
    difficultyId: s.difficulty.id,
    mode: s.mode,
    person: s.person,
    messages: s.messages.filter((m) => !m.hidden).map(({ role, text }) => ({ role, text })),
    feedback: null,
  };
}

function saveRecord(record) {
  history = [record, ...history.filter((r) => r.id !== record.id)];
  saveHistory();
}

function pips(n) {
  n = Math.max(0, Math.min(5, Math.round(Number(n) || 0)));
  return h("div", { class: "pips", "aria-label": `${n} out of 5` }, "●".repeat(n), h("span", { class: "off" }, "●".repeat(5 - n)));
}

function fmtDate(iso) {
  return new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

function renderFeedback(record, fresh = false) {
  setTint(record.worldviewId);
  const f = record.feedback || {};
  const list = (items) => h("ul", {}, (items || []).map((t) => h("li", {}, t)));
  const card = (dot, title, ...content) => h("section", { class: "card" }, h("h3", {}, h("span", { class: `dot ${dot}` }), title), ...content);

  const parts = [
    h("div", { class: "fb-head" },
      h("h2", { style: "margin:0 0 2px" }, `Conversation with ${record.person.name}`),
      h("div", { class: "meta" }, `${record.worldview} · ${record.relationship} · ${record.difficulty} · ${fmtDate(record.date)}`)),
  ];
  if (!record.feedback) {
    const again = rebuildSession(record);
    parts.push(h("section", { class: "card" },
      h("p", { style: "margin:0 0 12px" }, "This conversation hasn’t been coached yet."),
      again ? h("button", { class: "btn primary small", onclick: () => runCoach(again) }, "Get coaching now") : null));
  } else {
    parts.push(h("section", { class: "card" }, h("p", { class: "summary", style: "margin:0" }, f.summary || "")));
    if (f.scores) {
      const labels = { listening: "Listening", clarity: "Clarity", answers: "Answers", grace: "Gentleness" };
      parts.push(h("section", { class: "card" }, h("div", { class: "scores" },
        Object.entries(labels).map(([k, l]) => h("div", { class: "score" }, pips(f.scores[k]), h("div", { class: "lbl" }, l))))));
    }
    if (f.strengths?.length) parts.push(card("good", "What went well", list(f.strengths)));
    if (f.growth?.length) parts.push(card("grow", "To work on", list(f.growth)));
    if (f.missed?.length) parts.push(card("miss", "Moments to try differently",
      // The AI sometimes sends plain sentences instead of the asked-for shape.
      f.missed.map((m) => typeof m === "string" || !m?.moment
        ? h("div", { class: "missed" }, h("div", { class: "a" }, typeof m === "string" ? m : m?.suggestion || ""))
        : h("div", { class: "missed" }, h("div", { class: "q" }, `“${m.moment}”`), m.suggestion ? h("div", { class: "a" }, m.suggestion) : ""))));
    if (f.scriptures?.length) parts.push(card("word", "Scripture to study",
      h("ul", {}, f.scriptures.map((s) => typeof s === "string" || !s?.ref
        ? h("li", {}, typeof s === "string" ? s : s?.why || "")
        : h("li", {}, h("strong", {}, s.ref), s.why ? ` — ${s.why}` : "")))));
    if (f.focus) parts.push(h("section", { class: "card focus" }, h("h3", {}, "Focus for next time"), h("p", {}, f.focus)));
  }
  parts.push(h("details", { class: "card transcript" }, h("summary", {}, "Transcript"),
    record.messages.map((m) => h("div", { class: "line" }, h("b", {}, m.role === "user" ? "You: " : `${record.person.name}: `), m.text))));
  parts.push(h("div", { class: "fb-actions" },
    h("button", { class: "btn primary", onclick: () => {
      selection.relationshipId = record.relationshipId || selection.relationshipId;
      selection.difficultyId = record.difficultyId || selection.difficultyId;
      unlockSpeech();
      startConversation({ worldviewId: record.worldviewId });
    } }, `Practice again: ${record.worldview}`),
    h("button", { class: "btn", onclick: () => show("home") }, "New conversation"),
    fresh ? null : h("button", { class: "btn", onclick: () => show("history") }, "Back to history"),
  ));
  $("#feedback-body").replaceChildren(...parts);
}

// ── History ────────────────────────────────────────────────────────────────
function renderHistory() {
  const body = $("#history-body");
  if (!history.length) {
    body.replaceChildren(h("div", { class: "empty" }, "No conversations yet. Your practice will show up here."));
    return;
  }
  const kinds = new Set(history.map((r) => r.worldviewId));
  const counts = {};
  for (const r of history) counts[r.worldview] = (counts[r.worldview] || 0) + 1;
  const top = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
  body.replaceChildren(
    h("p", { class: "hist-stats" },
      `${history.length} conversation${history.length === 1 ? "" : "s"} · ${kinds.size} worldview${kinds.size === 1 ? "" : "s"}` +
      (history.length > 2 ? ` · most practiced: ${top[0]}` : "")),
    ...history.map((r) => h("button", { class: "hist-item", onclick: () => { show("feedback"); renderFeedback(r); } },
      h("div", { class: "t" }, `${r.person.name} · ${r.worldview}`),
      h("div", { class: "m" }, `${fmtDate(r.date)} · ${r.relationship} · ${r.difficulty}`),
      r.feedback?.focus ? h("div", { class: "f" }, `Focus: ${r.feedback.focus}`) : null,
    )),
  );
}

// ── Settings ───────────────────────────────────────────────────────────────
let draftProvider = settings.provider;
const draftKeys = {};

function renderSettings() {
  draftProvider = settings.provider;
  Object.assign(draftKeys, settings.keys);
  $("#provider-list").replaceChildren(
    ...Object.entries(PROVIDERS).map(([id, p]) => h("label", {},
      h("input", { type: "radio", name: "provider", value: id, checked: id === draftProvider, onchange: () => { stashKey(); draftProvider = id; renderProviderFields(); } }),
      h("div", {}, h("strong", {}, p.label), h("small", {}, p.keyHint)))),
  );
  renderProviderFields();
  $("#voice-style").value = settings.voiceStyle === "device" ? "device" : "natural";
  renderVoiceFields();
  $("#test-result").textContent = "";
  $("#save-result").textContent = "";
  $("#save-btn").textContent = settings.keys[settings.provider] ? "Save" : "Save & test";
}

function stashKey() { draftKeys[draftProvider] = $("#key-input").value.trim(); stashModel(); }
function stashModel() {
  const sel = $("#model-select"), inp = $("#model-input");
  settings.models[draftProvider] = (draftProvider === "claude" ? sel.value : inp.value.trim()) || DEFAULT_SETTINGS.models[draftProvider];
}

// Step-by-step instructions for getting each kind of key.
const KEY_GUIDE = {
  gemini: { prefix: /^AIza/, looks: "Gemini keys start with “AIza”", steps: [
    ["Open Google AI Studio", true],
    ["Sign in with any Google account and tap “Create API key.” If it asks about a project, the default is fine."],
    ["Copy the key, come back here and paste it below."],
    ["Tap “Save & test.” You’re done!"],
  ] },
  openrouter: { prefix: /^sk-or-/, looks: "OpenRouter keys start with “sk-or-”", steps: [
    ["Open OpenRouter", true],
    ["Make a free account, then tap “Create key.”"],
    ["Copy the key, come back here and paste it below."],
    ["Tap “Save & test.”"],
  ] },
  claude: { prefix: /^sk-ant-/, looks: "Claude keys start with “sk-ant-”", steps: [
    ["Open the Claude Console", true],
    ["Sign in, add a payment method, then create a key."],
    ["Copy the key, come back here and paste it below."],
    ["Tap “Save & test.”"],
  ] },
};

function renderKeySteps() {
  const p = PROVIDERS[draftProvider], g = KEY_GUIDE[draftProvider];
  $("#key-steps").replaceChildren(...g.steps.map(([text, isLink]) => h("li", {},
    isLink ? h("a", { class: "btn small", href: p.keyUrl, target: "_blank", rel: "noopener" }, text + " ↗") : text)));
}

function checkKeyFormat() {
  const v = $("#key-input").value.trim(), g = KEY_GUIDE[draftProvider];
  const warn = $("#key-warn");
  warn.hidden = !v || g.prefix.test(v);
  warn.textContent = `That doesn’t look like the right kind of key. ${g.looks}. Make sure you copied the whole key.`;
}

function renderProviderFields() {
  const p = PROVIDERS[draftProvider];
  renderKeySteps();
  $("#key-input").value = draftKeys[draftProvider] || "";
  checkKeyFormat();
  $("#key-hint").replaceChildren("Get a key: ", h("a", { href: p.keyUrl, target: "_blank", rel: "noopener" }, p.keyUrl.replace(/^https:\/\//, "")));
  const sel = $("#model-select"), inp = $("#model-input");
  if (draftProvider === "claude") {
    sel.hidden = false; inp.hidden = true;
    sel.replaceChildren(...CLAUDE_MODELS.map((m) => h("option", { value: m.id, selected: settings.models.claude === m.id }, m.label)));
    $("#model-hint").textContent = "Opus gives the most realistic conversations; Haiku costs the least.";
  } else {
    sel.hidden = true; inp.hidden = false;
    inp.value = settings.models[draftProvider] || "";
    $("#model-hint").textContent = draftProvider === "gemini"
      ? "Leave as “auto” for the fastest free model. If it runs out of free replies for the day, the app switches to another one."
      : "“openrouter/free” picks a free model automatically. You can enter any model ending in “:free”.";
  }
}

function renderVoiceFields() {
  const natural = $("#voice-style").value !== "device";
  $("#voice-style-hint").textContent = natural
    ? (draftKeys.gemini || settings.keys?.gemini
        ? "Lifelike voices from Gemini, using your Gemini key. Each person keeps their own voice. If today’s free limit runs out, the app uses this device’s voice until tomorrow."
        : "Natural voices need a Gemini key (add one above). Until then, this device’s voice is used.")
    : "Your phone or computer’s built-in voices. Instant, and they work offline.";
  const voices = englishVoices();
  for (const [id, gender] of [["#voice-m", "m"], ["#voice-f", "f"]]) {
    const key = natural ? (gender === "m" ? "naturalM" : "naturalF") : (gender === "m" ? "voiceM" : "voiceF");
    const names = natural ? naturalVoiceNames[gender] : voices.map((v) => v.name);
    $(id).replaceChildren(
      h("option", { value: "" }, natural ? "Automatic (varies by person)" : "Automatic"),
      ...names.map((n) => h("option", { value: n, selected: settings[key] === n }, natural ? n : `${n} (${voices.find((v) => v.name === n).lang})`)),
    );
  }
  $("#rate-input").value = settings.rate;
  $("#rate-out").textContent = `${Number(settings.rate).toFixed(2)}×`;
  $("#pause-input").value = settings.pauseMs;
  $("#pause-out").textContent = `${(settings.pauseMs / 1000).toFixed(1)}s`;
}
onVoicesReady(() => { if (!$("#view-settings").hidden) renderVoiceFields(); });
$("#voice-style").addEventListener("change", () => renderVoiceFields());

$("#rate-input").addEventListener("input", (e) => ($("#rate-out").textContent = `${Number(e.target.value).toFixed(2)}×`));
$("#pause-input").addEventListener("input", (e) => ($("#pause-out").textContent = `${(e.target.value / 1000).toFixed(1)}s`));
$("#key-input").addEventListener("input", checkKeyFormat);
if (navigator.clipboard?.readText) {
  $("#key-paste").hidden = false;
  $("#key-paste").addEventListener("click", async () => {
    try {
      const t = (await navigator.clipboard.readText()).trim();
      if (t) { $("#key-input").value = t; checkKeyFormat(); }
    } catch { toast("Couldn’t paste. Long-press the box and choose Paste."); }
  });
}
$("#key-show").addEventListener("click", () => {
  const k = $("#key-input");
  k.type = k.type === "password" ? "text" : "password";
  $("#key-show").textContent = k.type === "password" ? "Show" : "Hide";
});

function readSettingsForm() {
  stashKey();
  settings.provider = draftProvider;
  settings.keys = { ...draftKeys };
  settings._geminiAuto = null;
  settings.voiceStyle = $("#voice-style").value;
  const natural = settings.voiceStyle !== "device";
  settings[natural ? "naturalM" : "voiceM"] = $("#voice-m").value;
  settings[natural ? "naturalF" : "voiceF"] = $("#voice-f").value;
  settings.rate = Number($("#rate-input").value);
  settings.pauseMs = Number($("#pause-input").value);
  listener.pauseMs = settings.pauseMs;
}

const connectionOf = (st) => JSON.stringify([st.provider, st.keys?.[st.provider] || "", st.models?.[st.provider] || ""]);
let savedConnection = connectionOf(settings);

async function testConnection() {
  const reply = await chat(settings, { system: "You are a connection test.", messages: [{ role: "user", text: "Reply with just the word: ready" }] });
  return reply.slice(0, 40);
}

// Save, and check the key works whenever the key, provider or model changed.
$("#settings-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  readSettingsForm();
  saveSettings();
  const out = $("#save-result");
  const changed = connectionOf(settings) !== savedConnection && settings.keys[settings.provider];
  if (!changed) { toast("Settings saved."); show("home"); return; }
  const btn = $("#save-btn");
  btn.disabled = true;
  out.className = "test-result";
  out.textContent = "Checking your key…";
  try {
    await testConnection();
    savedConnection = connectionOf(settings);
    out.textContent = "";
    toast("Connected! You’re all set. Pick someone to talk with.");
    show("home");
  } catch (err) {
    console.error(err);
    out.className = "test-result bad";
    out.textContent = `Saved, but the test didn’t work: ${err instanceof LLMError ? err.friendly : "check the key."}`;
  } finally {
    btn.disabled = false;
  }
});

$("#test-ai").addEventListener("click", async () => {
  readSettingsForm();
  const out = $("#test-result");
  out.className = "test-result";
  out.textContent = "Testing…";
  try {
    const reply = await testConnection();
    out.className = "test-result ok";
    out.textContent = `Connected ✓ (${reply})`;
    saveSettings();
    savedConnection = connectionOf(settings);
  } catch (err) {
    console.error(err);
    out.className = "test-result bad";
    out.textContent = err instanceof LLMError ? err.friendly : "Failed. Check the key.";
  }
});

$("#test-voice").addEventListener("click", async () => {
  readSettingsForm();
  unlockSpeech();
  const samples = [
    ["m", "Hi, I'm one of the men you might talk with.", settings.naturalM || naturalVoiceNames.m[0], settings.voiceM],
    ["f", "And I'm one of the women you might talk with.", settings.naturalF || naturalVoiceNames.f[0], settings.voiceF],
  ];
  for (const [gender, line, naturalName, deviceName] of samples) {
    const deviceVoice = pickVoice(gender, deviceName);
    if (!useNaturalVoice()) { await speak(line, { voice: deviceVoice, rate: settings.rate }); continue; }
    const sp = speakNatural({ synth: (t) => speechAudio(settings, t, naturalName), fallbackVoice: deviceVoice, rate: settings.rate, onFallback: naturalVoiceFailed });
    sp.push(line); sp.end();
    await sp.done;
  }
});

$("#clear-history").addEventListener("click", () => {
  if (!history.length) { toast("No history to clear."); return; }
  if (!confirm(`Delete all ${history.length} saved conversations? This can’t be undone.`)) return;
  history = [];
  saveHistory();
  toast("Practice history cleared.");
});

// ── Boot ───────────────────────────────────────────────────────────────────
listener.pauseMs = settings.pauseMs;
if (!canTalk && selection.mode !== "type") selection.mode = "type";
const fromLink = applyScenarioLink();
show("home");
if (fromLink) {
  toast(`Scenario loaded: ${scenarioLabel()}. Tap Start when you’re ready.`);
  setTimeout(() => $("#start-btn").scrollIntoView({ behavior: "smooth", block: "center" }), 400);
}
