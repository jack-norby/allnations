// Talks to the AI provider chosen in Settings. Everything runs in the browser:
// each person's API key stays in their own browser (localStorage).
//
// messages: [{ role: "user" | "assistant", text }]
//
// Replies stream in: pass onText(delta) to get the words as they arrive.
// Every request has a time limit, and short hiccups (busy servers, per-minute
// limits, dropped connections) are retried automatically.

export const PROVIDERS = {
  gemini: {
    label: "Google Gemini (free tier)",
    keyUrl: "https://aistudio.google.com/apikey",
    keyHint: "Free. Sign in with a Google account and click “Create API key”.",
  },
  openrouter: {
    label: "OpenRouter (free models)",
    keyUrl: "https://openrouter.ai/settings/keys",
    keyHint: "Free account. Uses OpenRouter’s free model router, with daily limits.",
  },
  claude: {
    label: "Anthropic Claude (paid, best quality)",
    keyUrl: "https://platform.claude.com/settings/keys",
    keyHint: "Paid per use. Best role-play and coaching quality.",
  },
};

export const CLAUDE_MODELS = [
  { id: "claude-opus-5-5", label: "Claude Opus 5.5 (best)" },
  { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" },
  { id: "claude-haiku-5-5", label: "Claude Haiku 5.5 (cheapest)" },
];

export class LLMError extends Error {
  constructor(message, { status, friendly, retryable = false, waitMs, daily = false } = {}) {
    super(message);
    this.status = status;
    this.friendly = friendly || message;
    this.retryable = retryable; // worth trying again by itself
    this.waitMs = waitMs;       // how long the server asked us to wait
    this.daily = daily;         // the free daily allowance is used up
  }
}

// How long to wait for the AI before giving up on one attempt (ms without any data).
const TIMEOUT = { chat: 30000, coach: 90000 };

export async function chat(settings, { system, messages, json = false, purpose = "chat", onText, onRetry }) {
  const p = settings.provider;
  if (!settings.keys?.[p]) {
    throw new LLMError("No API key", { friendly: "Add an API key in Settings first (it’s free for Gemini)." });
  }
  const timeout = TIMEOUT[purpose] || TIMEOUT.chat;
  const args = { system, messages, json, purpose, onText, timeout };
  // Claude's own SDK already retries and times out by itself.
  if (p === "claude") return claudeChat(settings, args);
  const once = p === "gemini" ? () => geminiChat(settings, args) : () => openrouterChat(settings, args);
  return withRetries(once, onRetry);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function withRetries(fn, onRetry) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      // Never retry once words have reached the screen: they'd be repeated.
      const again = err instanceof LLMError && err.retryable && !err.streamed && attempt < 3;
      if (!again) throw err;
      onRetry?.(err, attempt);
      await sleep(err.waitMs ?? 1500 * attempt);
    }
  }
}

function friendlyHttp(status, provider) {
  if (status === 400) return "The AI rejected the request. Check your API key and model in Settings.";
  if (status === 401 || status === 403) return `Your ${provider} API key wasn’t accepted. Double-check it in Settings.`;
  if (status === 404) return "That model wasn’t found. Open Settings and pick another model (or leave it on Auto).";
  if (status === 429) return "The AI is getting too many requests right now. Wait a minute and try again.";
  if (status >= 500) return `${provider} is busy right now. Try again in a moment.`;
  return `Request failed (${status}).`;
}

// A timer that cancels the request if no data arrives for `ms`.
function idleTimer(ms) {
  const ctrl = new AbortController();
  let t;
  const reset = () => { clearTimeout(t); t = setTimeout(() => ctrl.abort(), ms); };
  reset();
  return { signal: ctrl.signal, reset, clear: () => clearTimeout(t) };
}

// Wraps fetch + reading so timeouts and dropped connections become friendly errors.
async function guard(provider, work) {
  try {
    return await work();
  } catch (err) {
    if (err instanceof LLMError) throw err;
    const e = err?.name === "AbortError"
      ? new LLMError(`${provider} timed out`, { retryable: true, waitMs: 0, friendly: `${provider} took too long to answer. Try again.` })
      : new LLMError(`${provider} connection: ${err?.message || err}`, {
          retryable: true,
          friendly: err?.streamed ? "The reply got cut off partway. Try again." : "Couldn’t reach the AI. Check your internet connection.",
        });
    e.streamed = err?.streamed; // words already on screen: don't retry
    throw e;
  }
}

// Reads a server-sent-events stream, calling onData with each `data:` payload.
async function readSSE(res, idle, onData) {
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  const flush = (final) => {
    let i;
    while ((i = buf.indexOf("\n")) >= 0 || (final && buf)) {
      const line = (i >= 0 ? buf.slice(0, i) : buf).replace(/\r$/, "");
      buf = i >= 0 ? buf.slice(i + 1) : "";
      if (line.startsWith("data:")) {
        const d = line.slice(5).trim();
        if (d && d !== "[DONE]") onData(d);
      }
    }
  };
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    idle.reset();
    buf += dec.decode(value, { stream: true });
    flush(false);
  }
  flush(true);
}

// ── Google Gemini ──────────────────────────────────────────────────────────
const GEMINI_BASE = "https://generativelanguage.googleapis.com/v1beta";

// Rank the Gemini models this key can use. Flash-Lite comes first: it answers
// fastest and has a much bigger free daily allowance than full Flash. The rest
// are backups, used when a model's free allowance for the day runs out.
export async function discoverGeminiModels(key) {
  const res = await fetch(`${GEMINI_BASE}/models?pageSize=200`, { headers: { "x-goog-api-key": key } });
  if (!res.ok) throw new LLMError(`list models ${res.status}`, { status: res.status, friendly: friendlyHttp(res.status, "Gemini") });
  const data = await res.json();
  const names = (data.models || [])
    .filter((m) => (m.supportedGenerationMethods || []).includes("generateContent"))
    .map((m) => m.name.replace(/^models\//, ""))
    .filter((n) => /^gemini-[\d.]+-flash/.test(n))
    .filter((n) => !/(tts|image|audio|live|native|exp|thinking|embedding|computer)/.test(n));
  const version = (n) => parseFloat(n.match(/^gemini-([\d.]+)/)[1]);
  const stable = (n) => (/(preview|latest|\d{3,})/.test(n) ? 0 : 1);
  const lite = (n) => (/lite/.test(n) ? 1 : 0);
  names.sort((a, b) => stable(b) - stable(a) || lite(b) - lite(a) || version(b) - version(a) || a.length - b.length);
  return names.length ? names.slice(0, 6) : ["gemini-2.5-flash-lite", "gemini-2.5-flash"];
}
// Kept for anything that wants just the top pick.
export async function discoverGeminiModel(key) { return (await discoverGeminiModels(key))[0]; }

// Turn "thinking" down for live conversation: it adds seconds to every reply.
// Flash-Lite already thinks very little, so it's left alone.
function geminiThinking(model, purpose) {
  const v = parseFloat(model.match(/^gemini-([\d.]+)/)?.[1] || "0");
  // Writing down what someone said needs no thinking at all, on any model.
  if (purpose === "transcribe") return v >= 3 ? { thinkingLevel: "minimal" } : v >= 2.5 ? { thinkingBudget: 0 } : null;
  if (purpose !== "chat" || /lite/.test(model)) return null;
  if (v >= 3) return { thinkingLevel: "low" };
  if (v >= 2.5 && /flash/.test(model)) return { thinkingBudget: 0 };
  return null;
}

async function geminiChat(settings, { system, messages, json, purpose, onText, timeout, temperature, maxTokens }) {
  const key = settings.keys.gemini;
  const auto = !settings.models?.gemini || settings.models.gemini === "auto";
  if (auto && !settings._geminiAuto?.length) settings._geminiAuto = await guard("Gemini", () => discoverGeminiModels(key));
  const model = auto ? settings._geminiAuto[0] : settings.models.gemini;

  const noThink = (settings._geminiNoThinkCfg ||= {});
  const thinking = noThink[model] ? null : geminiThinking(model, purpose);
  const body = {
    systemInstruction: { parts: [{ text: system }] },
    contents: messages.map((m) => ({
      role: m.role === "assistant" ? "model" : "user",
      parts: m.audio ? [{ inlineData: { mimeType: "audio/wav", data: m.audio } }, { text: m.text }] : [{ text: m.text }],
    })),
    generationConfig: { temperature: temperature ?? (json ? 0.4 : 0.9), maxOutputTokens: maxTokens || 8192 },
  };
  if (json) body.generationConfig.responseMimeType = "application/json";
  if (thinking) body.generationConfig.thinkingConfig = thinking;

  const stream = !!onText && !json;
  const url = `${GEMINI_BASE}/models/${encodeURIComponent(model)}:${stream ? "streamGenerateContent?alt=sse" : "generateContent"}`;
  const idle = idleTimer(timeout);
  try {
    return await guard("Gemini", async () => {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": key },
        body: JSON.stringify(body),
        signal: idle.signal,
      });
      if (!res.ok) throw await geminiHttpError(res, { settings, auto, model, thinking, noThink });

      let text = "", reason = "", streamed = false;
      const take = (data) => {
        const cand = data.candidates?.[0];
        if (cand?.finishReason) reason = cand.finishReason;
        if (!cand && data.promptFeedback?.blockReason) reason = data.promptFeedback.blockReason;
        const piece = (cand?.content?.parts || []).filter((p) => !p.thought && p.text).map((p) => p.text).join("");
        if (piece) {
          text += piece;
          if (stream) { streamed = true; onText(piece); }
        }
      };
      try {
        if (stream) await readSSE(res, idle, (d) => { try { take(JSON.parse(d)); } catch {} });
        else take(await res.json());
      } catch (err) {
        if (streamed) err.streamed = true;
        throw err;
      }
      text = text.trim();
      if (!text) {
        throw new LLMError(`Gemini returned no text (${reason || "empty"})`, {
          retryable: !reason || reason === "STOP" || reason === "MAX_TOKENS" || reason === "OTHER",
          friendly: "The AI didn’t reply that time. Try rephrasing or sending again.",
        });
      }
      return text;
    });
  } finally {
    idle.clear();
  }
}

// Turn a failed Gemini response into an error that says whether to try again.
async function geminiHttpError(res, { settings, auto, model, thinking, noThink }) {
  const detail = await res.text().catch(() => "");
  const status = res.status;
  const msg = `Gemini ${status}: ${detail.slice(0, 300)}`;

  // Some models don't accept our thinking setting: send it again without one.
  if (status === 400 && thinking && /thinking/i.test(detail)) {
    noThink[model] = true;
    return new LLMError(msg, { status, retryable: true, waitMs: 0 });
  }
  // This model is gone or out of free replies for today: move on to the next one.
  const daily = status === 429 && /per[ _]?day|PerDay|daily/i.test(detail);
  if (auto && (status === 404 || daily) && settings._geminiAuto?.length > 1) {
    settings._geminiAuto = settings._geminiAuto.slice(1);
    return new LLMError(msg, { status, retryable: true, waitMs: 0 });
  }
  if (status === 404 && auto) settings._geminiAuto = null;
  if (daily) {
    return new LLMError(msg, {
      status, daily: true,
      friendly: "You’ve used today’s free Gemini replies on this key. They come back at midnight Pacific time. To keep going now, switch to OpenRouter (also free) in Settings.",
    });
  }
  if (status === 429) {
    const secs = parseFloat(detail.match(/"retryDelay":\s*"([\d.]+)s"/)?.[1] || "");
    const waitMs = secs ? Math.min(secs, 20) * 1000 : 4000;
    return new LLMError(msg, { status, retryable: !secs || secs <= 20, waitMs, friendly: friendlyHttp(429, "Gemini") });
  }
  return new LLMError(msg, { status, retryable: status >= 500, friendly: friendlyHttp(status, "Gemini") });
}

// ── Hearing speech from a recording ────────────────────────────────────────
// iPhones don't allow the browser's own speech recognition in home-screen
// apps, so there the app records your voice and Gemini writes down what you
// said. This uses the Gemini key even if conversations use another provider.
const TRANSCRIBE_PROMPT = "You write down exactly what a person said in a short voice recording. Reply with only their words, with normal punctuation. Don't answer, translate or add anything. If nobody is speaking, reply with exactly: [silence]";

export async function transcribeAudio(settings, wavBase64) {
  if (!settings.keys?.gemini) {
    throw new LLMError("No Gemini key for voice", {
      friendly: "To talk out loud in the home-screen app, add a free Gemini key in Settings. Or open All Nations in Safari, or type instead.",
    });
  }
  const text = await withRetries(() => geminiChat(settings, {
    system: TRANSCRIBE_PROMPT,
    messages: [{ role: "user", text: "Write down what is said in this recording.", audio: wavBase64 }],
    purpose: "transcribe",
    timeout: TIMEOUT.chat,
    temperature: 0,
    maxTokens: 2048,
  }));
  return /^\[?silence\]?\.?$/i.test(text.trim()) ? "" : text.trim();
}

// Open the connection to Google while the person is still talking, so the
// recording doesn't wait for it afterward. Free: listing models uses no quota.
let lastWarm = 0;
export function warmUpGemini(settings) {
  const key = settings.keys?.gemini;
  if (!key || Date.now() - lastWarm < 20000) return;
  lastWarm = Date.now();
  const auto = !settings.models?.gemini || settings.models.gemini === "auto";
  if (auto && !settings._geminiAuto?.length) {
    discoverGeminiModels(key).then((m) => { settings._geminiAuto ||= m; }).catch(() => {});
    return;
  }
  const model = auto ? settings._geminiAuto[0] : settings.models.gemini;
  fetch(`${GEMINI_BASE}/models/${encodeURIComponent(model)}`, { headers: { "x-goog-api-key": key } }).catch(() => {});
}

// ── Natural voices (Gemini text-to-speech) ────────────────────────────────
// Turns a reply into lifelike speech. Returns { data (base64), mimeType }.
// Free-tier limits for this aren't published and may be small, so the app
// falls back to the device's own voice whenever this fails.
const tts = { key: null, models: null, api: {} };

async function ttsModels(key) {
  if (tts.key === key && tts.models?.length) return tts.models;
  const res = await fetch(`${GEMINI_BASE}/models?pageSize=200`, { headers: { "x-goog-api-key": key } });
  if (!res.ok) throw new LLMError(`list models ${res.status}`, { status: res.status, friendly: friendlyHttp(res.status, "Gemini") });
  const data = await res.json();
  const names = (data.models || []).map((m) => m.name.replace(/^models\//, "")).filter((n) => /^gemini-.*tts/.test(n) && !/pro/.test(n));
  const version = (n) => parseFloat(n.match(/^gemini-([\d.]+)/)?.[1] || "0");
  const stable = (n) => (/(preview|exp|latest)/.test(n) ? 0 : 1);
  // Full Flash first: its voices sound best; Lite next; previews last.
  names.sort((a, b) => stable(b) - stable(a) || (/lite/.test(a) ? 1 : 0) - (/lite/.test(b) ? 1 : 0) || version(b) - version(a));
  tts.key = key;
  tts.models = names.length ? names : ["gemini-2.5-flash-preview-tts"];
  return tts.models;
}

// Get the voice ready while the person is still talking: look up the voice
// models and open the connection, so the reply's audio request starts at once.
// This sends no text and uses none of the free voice allowance.
let speechWarmed = 0;
export function warmUpSpeech(settings) {
  const key = settings.keys?.gemini;
  if (!key || Date.now() - speechWarmed < 10 * 60 * 1000) return;
  speechWarmed = Date.now();
  ttsModels(key).then((models) => {
    const api = tts.api[models[0]] === "interactions" ? "interactions" : `models/${encodeURIComponent(models[0])}:generateContent`;
    // A bare GET is refused straight away, but it clears the browser's
    // permission check for this address and keeps the connection open.
    fetch(`${GEMINI_BASE}/${api}`, { headers: { "x-goog-api-key": key } }).catch(() => {});
  }).catch(() => { speechWarmed = 0; });
}

// Find the audio in a response, whichever shape it comes back in.
function findAudio(node) {
  if (!node || typeof node !== "object") return null;
  const inline = node.inlineData || node.inline_data;
  if (inline?.data) return { data: inline.data, mimeType: inline.mimeType || inline.mime_type || "audio/L16;rate=24000" };
  if (typeof node.data === "string" && node.data.length > 100 && (node.type === "audio" || /audio/.test(node.mime_type || node.mimeType || ""))) {
    return { data: node.data, mimeType: node.mime_type || node.mimeType || "audio/wav" };
  }
  for (const v of Array.isArray(node) ? node : Object.values(node)) {
    const found = findAudio(v);
    if (found) return found;
  }
  return null;
}

async function ttsRequest(key, model, text, voice, api, signal) {
  const [url, body] = api === "interactions"
    ? [`${GEMINI_BASE}/interactions`, {
        model,
        input: [{ type: "user_input", content: [{ type: "text", text }] }],
        response_format: { type: "audio" },
        generation_config: { speech_config: [{ voice }] },
      }]
    : [`${GEMINI_BASE}/models/${encodeURIComponent(model)}:generateContent`, {
        contents: [{ role: "user", parts: [{ text }] }],
        generationConfig: { responseModalities: ["AUDIO"], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } } },
      }];
  return fetch(url, { method: "POST", headers: { "Content-Type": "application/json", "x-goog-api-key": key }, body: JSON.stringify(body), signal });
}

export async function speechAudio(settings, text, voice) {
  const key = settings.keys?.gemini;
  if (!key) throw new LLMError("No Gemini key for natural voices", { friendly: "Natural voices need a Gemini key." });
  const idle = idleTimer(25000);
  try {
    return await guard("Gemini", async () => {
      const models = await ttsModels(key);
      let last;
      for (const model of [...models]) {
        // Try the usual way first, then the newer "interactions" way.
        const apis = tts.api[model] === "interactions" ? ["interactions", "generate"] : ["generate", "interactions"];
        for (const api of apis) {
          const res = await ttsRequest(key, model, text, voice, api, idle.signal);
          if (res.ok) {
            const audio = findAudio(await res.json());
            if (audio) { tts.api[model] = api; return audio; }
            last = new LLMError("No audio in reply", { friendly: "The natural voice didn’t send any audio." });
            continue;
          }
          const err = await geminiHttpError(res, { settings: {}, auto: false, model, thinking: null, noThink: {} }).catch(() => null);
          last = err instanceof LLMError ? err : new LLMError(`TTS ${res.status}`, { status: res.status, friendly: friendlyHttp(res.status, "Gemini") });
          if (res.status === 401 || res.status === 403) throw last;
          if (res.status === 429 && !last.daily) throw last; // busy right now: just use the device voice this time
          if (res.status === 429 || res.status === 404) break; // used up or gone: next model
        }
        if (last?.daily || last?.status === 404) tts.models = tts.models.filter((m) => m !== model);
      }
      if (!tts.models.length) tts.models = null;
      throw last || new LLMError("No natural voice available", { friendly: "Natural voices aren’t available right now." });
    });
  } finally {
    idle.clear();
  }
}

// ── OpenRouter ─────────────────────────────────────────────────────────────
async function openrouterChat(settings, { system, messages, json, onText, timeout }) {
  const model = settings.models?.openrouter || "openrouter/free";
  const stream = !!onText && !json;
  const idle = idleTimer(timeout);
  try {
    return await guard("OpenRouter", async () => {
      const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${settings.keys.openrouter}`,
          "HTTP-Referer": location.origin,
          "X-Title": "All Nations",
        },
        body: JSON.stringify({
          model,
          stream,
          temperature: json ? 0.4 : 0.9,
          messages: [{ role: "system", content: system }, ...messages.map((m) => ({ role: m.role, content: m.text }))],
        }),
        signal: idle.signal,
      });
      if (!res.ok) {
        const detail = await res.text().catch(() => "");
        const status = res.status;
        throw new LLMError(`OpenRouter ${status}: ${detail.slice(0, 300)}`, {
          status,
          retryable: status === 429 || status >= 500,
          waitMs: status === 429 ? 4000 : undefined,
          friendly: friendlyHttp(status, "OpenRouter"),
        });
      }
      let text = "", streamed = false;
      try {
        if (stream) {
          await readSSE(res, idle, (d) => {
            let data;
            try { data = JSON.parse(d); } catch { return; }
            if (data.error) throw new LLMError(`OpenRouter stream: ${data.error.message || "error"}`, { retryable: !streamed, friendly: "The AI stopped partway. Try again." });
            const piece = data.choices?.[0]?.delta?.content;
            if (piece) { text += piece; streamed = true; onText(piece); }
          });
        } else {
          const data = await res.json();
          text = data.choices?.[0]?.message?.content || "";
        }
      } catch (err) {
        if (streamed) err.streamed = true;
        throw err;
      }
      text = text.trim();
      if (!text) throw new LLMError("OpenRouter returned no text", { retryable: true, friendly: "The AI didn’t reply that time. Try sending again." });
      return text;
    });
  } finally {
    idle.clear();
  }
}

// ── Anthropic Claude (official SDK, loaded only when used) ────────────────
let anthropicModule;
async function claudeChat(settings, { system, messages, purpose, onText, timeout }) {
  if (!anthropicModule) {
    try { anthropicModule = await import("https://esm.sh/@anthropic-ai/sdk"); }
    catch { throw new LLMError("SDK load failed", { friendly: "Couldn’t load the Claude connection. Check your internet and try again." }); }
  }
  const Anthropic = anthropicModule.default;
  const client = new Anthropic({ apiKey: settings.keys.claude, dangerouslyAllowBrowser: true, timeout: timeout * 2, maxRetries: 2 });
  const model = settings.models?.claude || "claude-opus-5-5";

  const params = {
    model,
    max_tokens: 16000,
    system,
    messages: messages.map((m) => ({ role: m.role, content: m.text })),
    // Quick replies for live conversation; a bit more thought for coaching.
    output_config: { effort: purpose === "coach" ? "medium" : "low" },
  };
  // If a safety check declines a turn, let the API retry it on a fallback model.
  if (model !== "claude-haiku-5-5") {
    params.betas = ["server-side-fallback-2026-07-01"];
    params.fallbacks = "default";
  }

  let response;
  try {
    if (onText) {
      const stream = client.beta.messages.stream(params);
      stream.on("text", (delta) => onText(delta));
      response = await stream.finalMessage();
    } else {
      response = await client.beta.messages.create(params);
    }
  } catch (err) {
    if (err instanceof Anthropic.AuthenticationError) throw new LLMError(err.message, { status: 401, friendly: friendlyHttp(401, "Claude") });
    if (err instanceof Anthropic.RateLimitError) throw new LLMError(err.message, { status: 429, friendly: "Claude rate limit reached. Wait a moment and try again." });
    if (err instanceof Anthropic.NotFoundError) throw new LLMError(err.message, { status: 404, friendly: friendlyHttp(404, "Claude") });
    if (err instanceof Anthropic.APIConnectionTimeoutError) throw new LLMError(err.message, { friendly: "Claude took too long to answer. Try again." });
    if (err instanceof Anthropic.APIConnectionError) throw new LLMError(err.message, { friendly: "Couldn’t reach Claude. Check your internet connection." });
    if (err instanceof Anthropic.APIError) throw new LLMError(err.message, { status: err.status, friendly: friendlyHttp(err.status || 0, "Claude") });
    throw new LLMError(err.message || String(err), { friendly: "Couldn’t reach Claude. Check your internet connection." });
  }
  if (response.stop_reason === "refusal") {
    throw new LLMError("refusal", { friendly: "The AI declined to answer that turn. Try rephrasing." });
  }
  // The final message is the source of truth (e.g. if a fallback model answered).
  const text = response.content.filter((b) => b.type === "text").map((b) => b.text).join("").trim();
  if (!text) throw new LLMError("Claude returned no text", { friendly: "The AI didn’t reply that time. Try sending again." });
  return text;
}

// Pull a JSON object out of a model reply (handles ```json fences and stray text).
export function parseJSON(text) {
  try { return JSON.parse(text); } catch {}
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fenced) { try { return JSON.parse(fenced[1]); } catch {} }
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start >= 0 && end > start) { try { return JSON.parse(text.slice(start, end + 1)); } catch {} }
  return null;
}
