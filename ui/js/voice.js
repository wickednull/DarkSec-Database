import { api } from "./api.js";
import { store } from "./store.js";
import { h, panel, field, select, btn, toast } from "./components.js";

function prefGet(key, fallback = "") {
  try {
    const v = localStorage.getItem(key);
    return v == null ? fallback : v;
  } catch {
    return fallback;
  }
}
function prefSet(key, value) {
  try { localStorage.setItem(key, String(value)); } catch {}
}

function csrfToken() {
  const m = document.cookie.match(/(?:^|;\s*)darksec_csrf=([^;]+)/);
  return m ? decodeURIComponent(m[1]) : "";
}

// Browser-native speech needs no server work or model. Long replies are split
// into sentence-sized utterances because Chromium can drop very long ones.
const speechState = { chunks: [], index: 0, active: false, onState: null, audio: null, audioUrl: null, controller: null };
export const ttsRuntime = { piperAvailable: false, piperVoices: [], checked: false, status: null };

export function speechVoices() {
  try { return window.speechSynthesis ? window.speechSynthesis.getVoices() || [] : []; } catch { return []; }
}

function preferredVoice() {
  const name = prefGet("darksec.assistant.voice", "");
  const list = speechVoices();
  if (name) {
    const match = list.find(v => v.name === name);
    if (match) return match;
  }
  return null;
}

export function speechText(text) {
  return String(text || "")
    .replace(/```[\s\S]*?```/g, " Code block omitted. ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]+>/g, " ")
    .replace(/https?:\/\/\S+/g, " link ")
    .replace(/[#>*_|~]{2,}/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function speechChunks(text) {
  const clean = speechText(text);
  if (!clean) return [];
  const sentences = clean.match(/[^.!?]+[.!?]+|[^.!?]+$/g) || [clean];
  const chunks = [];
  let buf = "";
  for (const sentence of sentences) {
    const next = (buf ? `${buf} ${sentence}` : sentence).trim();
    if (next.length > 240 && buf) {
      chunks.push(buf);
      buf = sentence.trim();
    } else {
      buf = next;
    }
  }
  if (buf) chunks.push(buf);
  return chunks.slice(0, 150);
}

function syncSpeechStop(stateName) {
  const button = document.getElementById("speechStopBtn");
  if (!button) return;
  const speaking = stateName === "speaking";
  button.style.display = speaking ? "" : "none";
  button.setAttribute("aria-pressed", speaking ? "true" : "false");
}

function bindSpeechStop() {
  const button = document.getElementById("speechStopBtn");
  if (!button || button.dataset.bound) return;
  button.dataset.bound = "1";
  button.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    stopSpeaking();
  });
}

function notifySpeech(stateName) {
  bindSpeechStop();
  syncSpeechStop(stateName);
  try { speechState.onState?.(stateName); } catch {}
}

if (typeof document !== "undefined") {
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bindSpeechStop, { once: true });
  } else {
    bindSpeechStop();
  }
  // A window-wide stop shortcut; it only acts while Delamain is speaking.
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && speechState.active) stopSpeaking();
  });
}

export function isSpeaking() {
  return speechState.active;
}

export function stopSpeaking() {
  speechState.active = false;
  speechState.chunks = [];
  speechState.index = 0;
  if (speechState.controller) {
    try { speechState.controller.abort(); } catch {}
    speechState.controller = null;
  }
  try { window.speechSynthesis?.cancel(); } catch {}
  if (speechState.audio) {
    try { speechState.audio.pause(); } catch {}
    speechState.audio = null;
  }
  if (speechState.audioUrl) {
    try { URL.revokeObjectURL(speechState.audioUrl); } catch {}
    speechState.audioUrl = null;
  }
  notifySpeech("idle");
}

function browserCanSpeak() {
  return !!window.speechSynthesis && speechVoices().length > 0;
}

function prefOrSetting(key, settingKey, fallback = "") {
  const local = prefGet(key, "");
  if (local !== "") return local;
  const value = store.settings?.[settingKey];
  if (value === undefined || value === null || value === "") return fallback;
  return String(value);
}

function ttsChoice() {
  return prefOrSetting("darksec.assistant.ttsEngine", "assistant_tts_engine", "auto");
}

export async function refreshTtsRuntime() {
  try {
    const status = await api.get("/api/assistant/tts/status");
    ttsRuntime.status = status;
    ttsRuntime.piperAvailable = !!status?.piper?.ready;
    ttsRuntime.piperVoices = Array.isArray(status?.piper?.voices) ? status.piper.voices : [];
    ttsRuntime.checked = true;
    return status;
  } catch {
    ttsRuntime.checked = true;
    return null;
  }
}

async function speakServer(text, onState = null) {
  const clean = speechText(text);
  if (!clean) return false;
  if (!ttsRuntime.checked) await refreshTtsRuntime();
  stopSpeaking();
  speechState.active = true;
  speechState.onState = onState;
  notifySpeech("speaking");
  try {
    const headers = { "Content-Type": "application/json", "Accept": "audio/wav" };
    const token = csrfToken();
    if (token) headers["X-DarkSec-CSRF"] = token;
    const engineChoice = ttsChoice();
    const usePiper = ttsRuntime.piperAvailable
      && (engineChoice === "piper" || engineChoice === "auto");
    const piperVoice = prefOrSetting("darksec.assistant.piperVoice",
      "assistant_piper_voice", ttsRuntime.piperVoices[0]?.id || "");
    const sysVoice = prefOrSetting("darksec.assistant.sysVoice",
      "assistant_sys_voice", "en");
    const sysVariant = prefOrSetting("darksec.assistant.sysVariant",
      "assistant_sys_variant", "");
    const rate = Number(prefOrSetting("darksec.assistant.rate",
      "assistant_speech_rate", "0.85")) || 0.85;
    const controller = new AbortController();
    speechState.controller = controller;
    const resp = await fetch("/api/assistant/tts", {
      method: "POST", credentials: "same-origin", headers,
      signal: controller.signal,
      body: JSON.stringify({
        text: clean,
        engine: usePiper ? "piper" : "espeak",
        voice: usePiper ? piperVoice : [sysVoice, sysVariant].filter(Boolean).join("+"),
        rate,
      }),
    });
    if (!resp.ok) {
      let detail = "";
      try { const j = await resp.json(); detail = j?.detail || ""; } catch {}
      throw new Error(detail || `System speech failed (${resp.status})`);
    }
    const blob = await resp.blob();
    if (speechState.controller === controller) speechState.controller = null;
    if (!speechState.active) return false;
    const url = URL.createObjectURL(blob);
    const audio = new Audio(url);
    speechState.audio = audio;
    speechState.audioUrl = url;
    audio.onended = () => stopSpeaking();
    audio.onerror = () => { stopSpeaking(); toast("System speech playback failed", "warn"); };
    await audio.play();
    return true;
  } catch (err) {
    if (err?.name === "AbortError") return false;
    stopSpeaking();
    toast(err?.message || "System speech unavailable. Install espeak-ng or Piper for local speech.", "error");
    return false;
  }
}

function waitForVoices(ms = 500) {
  if (!window.speechSynthesis || speechVoices().length) return Promise.resolve(browserCanSpeak());
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      try { window.speechSynthesis.removeEventListener("voiceschanged", finish); } catch {}
      resolve(speechVoices().length > 0);
    };
    try { window.speechSynthesis.addEventListener("voiceschanged", finish); } catch {}
    setTimeout(finish, ms);
  });
}

function speakText(text, onState = null) {
  if (!window.speechSynthesis) {
    toast("Text-to-speech not supported in this browser", "warn");
    return false;
  }
  stopSpeaking();
  const chunks = speechChunks(text);
  if (!chunks.length) return false;
  speechState.chunks = chunks;
  speechState.index = 0;
  speechState.active = true;
  speechState.onState = onState;
  const voice = preferredVoice();
  const rate = Math.max(0.6, Math.min(1.6,
    Number(prefOrSetting("darksec.assistant.rate", "assistant_speech_rate", "0.85")) || 0.85));
  const next = () => {
    if (!speechState.active) return;
    if (speechState.index >= speechState.chunks.length) { stopSpeaking(); return; }
    const utterance = new SpeechSynthesisUtterance(speechState.chunks[speechState.index++]);
    if (voice) utterance.voice = voice;
    utterance.rate = rate;
    utterance.pitch = 1;
    utterance.onend = () => next();
    utterance.onerror = () => { if (speechState.active) next(); };
    try { window.speechSynthesis.speak(utterance); } catch { stopSpeaking(); }
  };
  notifySpeech("speaking");
  next();
  return true;
}

export async function speakAnyText(text, onState = null) {
  const choice = ttsChoice();
  if (choice === "browser") return speakText(text, onState);
  if (choice === "system" || choice === "piper") return speakServer(text, onState);
  // Chrome can populate voices asynchronously; give it a moment before
  // falling back so Windows/macOS do not get routed to a local engine needlessly.
  return (await waitForVoices()) ? speakText(text, onState) : speakServer(text, onState);
}

export async function voicePanel() {
  const status = await refreshTtsRuntime();
  const ttsVoices = Array.isArray(status?.voices) ? status.voices : [];
  const ttsVariants = Array.isArray(status?.variants) ? status.variants : [];
  const piperInfo = status?.piper || {};
  const piperVoices = Array.isArray(piperInfo.voices) ? piperInfo.voices : [];
  const piperReady = !!piperInfo.ready;

  const serverEngine = String(store.settings?.assistant_tts_engine || "auto");
  let enginePref = prefGet("darksec.assistant.ttsEngine", serverEngine);
  if (!["auto", "browser", "piper", "system"].includes(enginePref)) enginePref = "auto";
  if (enginePref === "piper" && !piperReady) enginePref = "auto";
  const engineSel = select([
    { value: "auto", label: "Auto (browser, else Piper/espeak)" },
    { value: "browser", label: "Browser voices" },
    ...(piperReady ? [{ value: "piper", label: "Piper neural (local)" }] : []),
    { value: "system", label: "espeak-ng (system)" },
  ], enginePref);

  const serverPiper = String(store.settings?.assistant_piper_voice || "");
  const preferredPiper = piperVoices.find(v => v.id === serverPiper)?.id
    || piperVoices.find(v => v.id === "en_US-danny-low")?.id
    || piperVoices.find(v => v.id === "en_US-joe-medium")?.id
    || piperVoices.find(v => v.id === "en_US-lessac-medium")?.id
    || piperVoices[0]?.id || "";
  let piperVoicePref = prefGet("darksec.assistant.piperVoice", preferredPiper);
  if (!piperVoices.some(v => v.id === piperVoicePref)) piperVoicePref = preferredPiper;
  const piperVoiceSel = select(
    piperVoices.length
      ? piperVoices.map(v => ({ value: v.id, label: v.name || v.id }))
      : [{ value: "", label: "No Piper voices found" }],
    piperVoicePref
  );
  piperVoiceSel.disabled = !piperReady;

  const serverSysVoice = String(store.settings?.assistant_sys_voice || "en");
  let sysVoicePref = prefGet("darksec.assistant.sysVoice", serverSysVoice);
  if (sysVoicePref !== "en" && !ttsVoices.some(v => v.id === sysVoicePref)) sysVoicePref = "en";
  const sysVoiceSel = select([
    { value: "en", label: "English (en)" },
    ...ttsVoices.filter(v => v.id !== "en").map(v => ({ value: v.id, label: `${v.name || v.id} (${v.id})` })),
  ], sysVoicePref);

  const serverVariant = String(store.settings?.assistant_sys_variant || "");
  let variantPref = prefGet("darksec.assistant.sysVariant", serverVariant);
  if (variantPref && !ttsVariants.some(v => v.id === variantPref)) {
    variantPref = ttsVariants.some(v => v.id === serverVariant) ? serverVariant : "";
  }
  const sysVariantSel = select([
    { value: "", label: "Default" },
    ...ttsVariants.map(v => ({ value: v.id, label: v.name || v.id })),
  ], variantPref);

  const voiceSel = select(
    [{ value: "", label: speechVoices().length ? "System default" : "No browser voices installed" }],
    prefGet("darksec.assistant.voice", "")
  );
  function fillBrowserVoices() {
    const current = prefGet("darksec.assistant.voice", "");
    voiceSel.replaceChildren(h("option", { value: "", text: "System default" }));
    for (const v of speechVoices()) {
      voiceSel.appendChild(h("option", {
        value: v.name, text: `${v.name}${v.lang ? ` · ${v.lang}` : ""}`,
      }));
    }
    voiceSel.value = current;
  }
  fillBrowserVoices();
  let voicesChangedBound = false;
  if (window.speechSynthesis) {
    try {
      window.speechSynthesis.addEventListener("voiceschanged", fillBrowserVoices);
      voicesChangedBound = true;
    } catch {}
  }

  const serverRate = Number(store.settings?.assistant_speech_rate);
  const rateDefault = Number.isFinite(serverRate) ? String(serverRate) : "0.85";
  const rateSel = select([
    { value: "0.75", label: "Very slow (0.75×)" },
    { value: "0.85", label: "Slow — default (0.85×)" },
    { value: "1", label: "Normal (1×)" },
    { value: "1.15", label: "Faster (1.15×)" },
    { value: "1.3", label: "Fast (1.3×)" },
  ], prefGet("darksec.assistant.rate", rateDefault));
  if (![...rateSel.options].some(o => o.value === rateSel.value)) rateSel.value = "0.85";

  prefSet("darksec.assistant.ttsEngine", engineSel.value);
  prefSet("darksec.assistant.piperVoice", piperVoicePref);
  prefSet("darksec.assistant.sysVoice", sysVoicePref);
  prefSet("darksec.assistant.sysVariant", variantPref);
  prefSet("darksec.assistant.rate", rateSel.value);

  function patch() {
    return {
      assistant_tts_engine: engineSel.value || "auto",
      assistant_piper_voice: piperVoiceSel.value || "",
      assistant_speech_rate: Number(rateSel.value) || 0.85,
      assistant_sys_voice: sysVoiceSel.value || "en",
      assistant_sys_variant: sysVariantSel.value || "",
    };
  }
  async function persist(showToast = false) {
    prefSet("darksec.assistant.ttsEngine", engineSel.value || "auto");
    prefSet("darksec.assistant.piperVoice", piperVoiceSel.value || "");
    prefSet("darksec.assistant.rate", rateSel.value || "0.85");
    prefSet("darksec.assistant.sysVoice", sysVoiceSel.value || "en");
    prefSet("darksec.assistant.sysVariant", sysVariantSel.value || "");
    try {
      // Silent: voice changes do not need to trigger LAN/phone/settings
      // subscribers, but the merged values remain available to the chat view.
      await store.saveSettings(patch(), { silent: true });
      if (showToast) toast("Voice settings saved for next start", "ok");
    } catch (err) {
      if (showToast) toast(err.message || "Could not save voice settings", "error");
      else console.warn("voice settings save failed", err);
    }
  }
  function forceEngine(value) {
    engineSel.value = value;
    prefSet("darksec.assistant.ttsEngine", value);
  }

  engineSel.addEventListener("change", () => persist());
  piperVoiceSel.addEventListener("change", () => {
    prefSet("darksec.assistant.piperVoice", piperVoiceSel.value || "");
    if (piperReady) forceEngine("piper");
    persist();
  });
  sysVoiceSel.addEventListener("change", () => {
    prefSet("darksec.assistant.sysVoice", sysVoiceSel.value || "en");
    forceEngine("system");
    persist();
  });
  sysVariantSel.addEventListener("change", () => {
    prefSet("darksec.assistant.sysVariant", sysVariantSel.value || "");
    forceEngine("system");
    persist();
  });
  rateSel.addEventListener("change", () => persist());
  voiceSel.addEventListener("change", () => prefSet("darksec.assistant.voice", voiceSel.value || ""));

  const note = piperReady
    ? h("div", { class: "tiny muted", text: `Piper neural TTS ready: ${piperVoices.length} voice(s). ${status?.engine || "espeak"} remains as fallback.` })
    : status?.available
      ? h("div", { class: "tiny muted", text: `System TTS via ${status.engine}; ${ttsVoices.length} voice(s), ${ttsVariants.length} style(s). ${piperInfo.error || "Install Piper for natural voices."}` })
      : h("div", { class: "tiny amber", text: status?.error || "No local speech engine. Install espeak-ng or Piper for speech when the browser has no voices." });

  const body = h("div", { class: "col gap-8" },
    field("SPEECH ENGINE", engineSel, "Auto uses a browser voice when one is installed, otherwise Piper when ready, then espeak-ng."),
    field("PIPER VOICE", piperVoiceSel, "Neural offline voice. Place .onnx + .onnx.json in fielddata/piper, ~/.local/share/piper/voices, or PIPER_VOICES."),
    field("BROWSER VOICE", voiceSel, "Only used when the browser has installed voices."),
    field("SYSTEM VOICE", sysVoiceSel, "Used by espeak-ng/espeak; stays on this device."),
    field("SYSTEM STYLE", sysVariantSel, "espeak-ng styles such as Adam, Alex, Female3 or Demonic. If a style falls back to Default, use English (en) or English (America) as the base."),
    field("SPEECH RATE", rateSel),
    note,
    h("div", { class: "row wrap gap-6" },
      btn("SAVE VOICE", { size: "sm", tone: "primary", icon: "save", onClick: () => persist(true) }),
      btn("TEST VOICE", { size: "sm", tone: "ghost", icon: "volume-2", onClick: () => speakAnyText("NightWatch voice check. Delamain is ready.") }),
      btn("STOP", { size: "sm", tone: "ghost", icon: "volume-x", onClick: stopSpeaking })),
    h("div", { class: "tiny muted", text: "Voice choices save automatically to this browser and the app settings, and reload on the next start." }),
    h("div", { class: "tiny muted", text: "MIC uses browser speech recognition where available; its offline behaviour depends on the browser, so judge it against your OPSEC posture." })
  );

  const panelNode = panel({
    title: "Voice & speech", icon: "volume-2", cls: "span-2", id: "set-voice",
    sub: piperReady ? "Piper + browser + espeak-ng" : "Browser + espeak-ng",
    body,
  });
  panelNode.__cleanup = () => {
    try { if (voicesChangedBound) window.speechSynthesis.removeEventListener("voiceschanged", fillBrowserVoices); } catch {}
  };
  return panelNode;
}
