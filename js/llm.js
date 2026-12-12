// Talks to the AI provider chosen in Settings. Everything runs in the browser:
// each person's API key stays in their own browser (localStorage).
//
// messages: [{ role: "user" | "assistant", text }]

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
  constructor(message, { status, friendly } = {}) {
    super(message);
    this.status = status;
    this.friendly = friendly || message;
  }
}

export async function chat(settings, { system, messages, json = false, purpose = "chat" }) {
  const p = settings.provider;
  if (!settings.keys?.[p]) {
    throw new LLMError("No API key", { friendly: "Add an API key in Settings first (it’s free for Gemini)." });
  }
  if (p === "gemini") return geminiChat(settings, { system, messages, json });
  if (p === "openrouter") return openrouterChat(settings, { system, messages, json });
  if (p === "claude") return claudeChat(settings, { system, messages, purpose });
  throw new LLMError(`Unknown provider ${p}`);
}

function friendlyHttp(status, provider) {
  if (status === 400) return "The AI rejected the request. Check your API key and model in Settings.";
  if (status === 401 || status === 403) return `Your ${provider} API key wasn’t accepted. Double-check it in Settings.`;
  if (status === 404) return "That model wasn’t found. Open Settings and pick another model (or leave it on Auto).";
  if (status === 429) return "You’ve hit the free usage limit for now. Wait a minute and try again.";
  if (status >= 500) return `${provider} is having trouble right now. Try again in a moment.`;
  return `Request failed (${status}).`;
}

// ── Google Gemini ──────────────────────────────────────────────────────────
const GEMINI_BASE = "https://generativelanguage.googleapis.com/v1beta";

// Find the newest stable "flash" model on this key, since model names change over time.
export async function discoverGeminiModel(key) {
  const res = await fetch(`${GEMINI_BASE}/models?pageSize=200`, { headers: { "x-goog-api-key": key } });
  if (!res.ok) throw new LLMError(`list models ${res.status}`, { status: res.status, friendly: friendlyHttp(res.status, "Gemini") });
  const data = await res.json();
  const names = (data.models || [])
    .filter((m) => (m.supportedGenerationMethods || []).includes("generateContent"))
    .map((m) => m.name.replace(/^models\//, ""))
    .filter((n) => /^gemini-[\d.]+-flash/.test(n))
    .filter((n) => !/(tts|image|audio|live|native|exp|thinking|embedding|lite)/.test(n));
  const version = (n) => parseFloat(n.match(/^gemini-([\d.]+)/)[1]);
  const stable = (n) => (/(preview|latest|\d{3,})/.test(n) ? 0 : 1);
  names.sort((a, b) => stable(b) - stable(a) || version(b) - version(a) || a.length - b.length);
  return names[0] || "gemini-2.5-flash";
}

async function geminiChat(settings, { system, messages, json }) {
  const key = settings.keys.gemini;
  let model = settings.models?.gemini;
  if (!model || model === "auto") {
    model = settings._geminiAuto || (settings._geminiAuto = await discoverGeminiModel(key));
  }
  const body = {
    systemInstruction: { parts: [{ text: system }] },
    contents: messages.map((m) => ({ role: m.role === "assistant" ? "model" : "user", parts: [{ text: m.text }] })),
    generationConfig: { temperature: json ? 0.4 : 0.9, maxOutputTokens: 8192 },
  };
  if (json) body.generationConfig.responseMimeType = "application/json";
  const res = await fetch(`${GEMINI_BASE}/models/${encodeURIComponent(model)}:generateContent`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": key },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    if (res.status === 404) settings._geminiAuto = null;
    const detail = await res.text().catch(() => "");
    throw new LLMError(`Gemini ${res.status}: ${detail.slice(0, 300)}`, { status: res.status, friendly: friendlyHttp(res.status, "Gemini") });
  }
  const data = await res.json();
  const cand = data.candidates?.[0];
  const text = (cand?.content?.parts || []).filter((p) => !p.thought && p.text).map((p) => p.text).join("").trim();
  if (!text) {
    const reason = cand?.finishReason || data.promptFeedback?.blockReason || "empty";
    throw new LLMError(`Gemini returned no text (${reason})`, { friendly: "The AI didn’t reply that time. Try rephrasing or sending again." });
  }
  return text;
}

// ── OpenRouter ─────────────────────────────────────────────────────────────
async function openrouterChat(settings, { system, messages, json }) {
  const model = settings.models?.openrouter || "openrouter/free";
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
      temperature: json ? 0.4 : 0.9,
      messages: [{ role: "system", content: system }, ...messages.map((m) => ({ role: m.role, content: m.text }))],
    }),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new LLMError(`OpenRouter ${res.status}: ${detail.slice(0, 300)}`, { status: res.status, friendly: friendlyHttp(res.status, "OpenRouter") });
  }
  const data = await res.json();
  const text = data.choices?.[0]?.message?.content?.trim();
  if (!text) throw new LLMError("OpenRouter returned no text", { friendly: "The AI didn’t reply that time. Try sending again." });
  return text;
}

// ── Anthropic Claude (official SDK, loaded only when used) ────────────────
let anthropicModule;
async function claudeChat(settings, { system, messages, purpose }) {
  if (!anthropicModule) anthropicModule = await import("https://esm.sh/@anthropic-ai/sdk");
  const Anthropic = anthropicModule.default;
  const client = new Anthropic({ apiKey: settings.keys.claude, dangerouslyAllowBrowser: true });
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
    response = await client.beta.messages.create(params);
  } catch (err) {
    if (err instanceof Anthropic.AuthenticationError) throw new LLMError(err.message, { status: 401, friendly: friendlyHttp(401, "Claude") });
    if (err instanceof Anthropic.RateLimitError) throw new LLMError(err.message, { status: 429, friendly: "Claude rate limit reached. Wait a moment and try again." });
    if (err instanceof Anthropic.NotFoundError) throw new LLMError(err.message, { status: 404, friendly: friendlyHttp(404, "Claude") });
    if (err instanceof Anthropic.APIError) throw new LLMError(err.message, { status: err.status, friendly: friendlyHttp(err.status || 0, "Claude") });
    throw new LLMError(err.message || String(err), { friendly: "Couldn’t reach Claude. Check your internet connection." });
  }
  if (response.stop_reason === "refusal") {
    throw new LLMError("refusal", { friendly: "The AI declined to answer that turn. Try rephrasing." });
  }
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
