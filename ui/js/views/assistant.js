import { api, promptVaultUnlock } from "../api.js";
import { store } from "../store.js";
import { h, pageHead, panel, btn, input, textarea, field, select, badge, alertStrip, loading, toast, toggle, renderMarkdown, fmt, confirmDialog } from "../components.js";
import { speakAnyText, stopSpeaking, isSpeaking, refreshTtsRuntime } from "../voice.js";

function csrfToken() {
  const m = document.cookie.match(/(?:^|;\s*)darksec_csrf=([^;]+)/);
  return m ? decodeURIComponent(m[1]) : "";
}

const chatSession = { conversationId: null, messages: [], selectedModel: "", think: null, includeContext: false, planFirst: false, editingIndex: null, sending: false, creatingConversation: false, epoch: 0, abortController: null, pendingImages: [], recognizing: false, imageMode: null, capabilities: [], capsModel: "", autoRead: false, convFilter: "" };

function nowTs() { return new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }); }

function prefGet(key, fallback = "") {
  try { const v = localStorage.getItem(key); return v == null ? fallback : v; } catch { return fallback; }
}
function prefSet(key, value) {
  try { localStorage.setItem(key, String(value)); } catch {}
}

async function timedGet(path, ms = 8000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try { return await api.get(path, { signal: ctrl.signal }); }
  catch { return null; }
  finally { clearTimeout(t); }
}

async function buildContext() {
  const ctx = { generated_at: new Date().toISOString(), view: location.hash || "#/assistant", note: "Cached/partial app context. Do not treat as live sensor truth." };
  try {
    const [status, settings, intel, dashboard, cbrn, sync, feeds, checklists, incidents] = await Promise.all([
      timedGet("/api/status", 4000),
      timedGet("/api/settings", 3000),
      timedGet("/api/intel/overview", 5000),
      timedGet("/api/dashboard", 5000),
      timedGet("/api/cbrn/status", 4000),
      timedGet("/api/sync/status", 3000),
      timedGet("/api/feeds", 3000),
      timedGet("/api/checklists", 3000),
      timedGet("/api/records/incidents", 3000),
    ]);
    if (status) ctx.status = { ok: status.ok, online: status.online, sync: status.sync ? { running: status.sync.running, phase: status.sync.phase, last_error: status.sync.last_error } : null };
    if (settings) ctx.settings = { units: settings.units, callsign: settings.callsign, opsec_mode: settings.opsec_mode, lat: settings.opsec_mode ? null : settings.lat, lon: settings.opsec_mode ? null : settings.lon, grid_format: settings.grid_format, timezone: settings.timezone };
    if (dashboard) ctx.dashboard = { alerts: (dashboard.alerts || []).slice(0, 8), readiness: dashboard.readiness, counts: dashboard.counts, feed_critical: (dashboard.feed_critical || []).slice(0, 5) };
    if (intel) ctx.intel = {
      threat: intel.threat ? { score: intel.threat.score, level: intel.threat.level, band: intel.threat.band } : null,
      critical_count: intel.critical_count,
      aircraft_count: (intel.aircraft || []).length,
      satellite_count: (intel.satellites || []).length,
      air_quality: intel.air_quality ? { aqi: intel.air_quality.aqi, category: intel.air_quality.category } : null,
      weather: intel.weather ? {
        temp_c: intel.weather.temperature_c,
        apparent_c: intel.weather.apparent_c,
        condition: intel.weather.condition,
        summary: intel.weather.summary,
        wind_kmh: intel.weather.wind_kmh,
        gust_kmh: intel.weather.gust_kmh,
        precip_mm: intel.weather.precip_mm,
        humidity_pct: intel.weather.humidity_pct,
        pressure_hpa: intel.weather.pressure_hpa,
        time: intel.weather.time,
        status: intel.weather.status,
        age_seconds: intel.weather.age_seconds ?? intel.weather.data_age_seconds,
        forecast: (intel.weather.forecast || []).slice(0, 2),
        source: "Open-Meteo (configured position; cached)",
      } : null,
      latest_events: (intel.events || []).filter(e => {
        const s = store.settings || {};
        const la = Number(s.lat), lo = Number(s.lon);
        if (!Number.isFinite(la) || !Number.isFinite(lo) || e.lat == null || e.lon == null) return true;
        const R = 6371, toRad = x => x * Math.PI / 180;
        const dlat = toRad(e.lat - la), dlon = toRad(e.lon - lo);
        const a = Math.sin(dlat/2)**2 + Math.cos(toRad(la))*Math.cos(toRad(e.lat))*Math.sin(dlon/2)**2;
        return 2 * R * Math.asin(Math.sqrt(a)) <= (Number(s.critical_radius_km) || 2000);
      }).slice(0, 6).map(e => ({ title: e.title, severity: e.severity, time: e.time, source: e.source, place: e.place })),
      latest_war: (intel.war || intel.conflict_news || []).slice(0, 4).map(e => ({ title: e.title, source: e.source, time: e.time })),
    };
    if (cbrn) ctx.cbrn = {
      kp: cbrn.space_weather?.kp ?? null,
      scales: cbrn.space_weather?.scales ?? null,
      radiation_reports: (cbrn.radiation?.public || []).length,
      local_dose: cbrn.radiation?.local ? { dose_rate_usv_h: cbrn.radiation.local.dose_rate_usv_h, ts: cbrn.radiation.local.ts } : null,
      volcano_reports: (cbrn.volcano?.items || []).length,
      hazard_events: (cbrn.hazards?.items || []).length,
      air_quality: cbrn.air_quality?.current ? { aqi: cbrn.air_quality.current.aqi, category: cbrn.air_quality.current.category } : null,
    };
    if (sync) ctx.sync = { running: sync.running, phase: sync.phase, last_ok: sync.last_ok, last_error: sync.last_error };
    const feedItems = Array.isArray(feeds) ? feeds : (feeds?.feeds || []);
    if (Array.isArray(feedItems)) {
      const probs = feedItems.filter(f => f && (f.error || f.status === "ERROR" || f.status === "STALE")).slice(0, 6)
        .map(f => ({ name: f.name || f.id, status: f.status, error: f.error }));
      ctx.feeds = { total: feedItems.length, issues: probs };
    }
    if (checklists?.kits) {
      const state = checklists.state || {};
      ctx.checklists = checklists.kits.slice(0, 8).map(k => {
        const items = k.items || [];
        const done = items.filter(i => state[`${k.id}:${i.id}`]).length;
        return { name: k.name, done, total: items.length };
      });
    }
    if (Array.isArray(incidents)) ctx.incidents = incidents.slice(0, 6).map(i => ({ title: i.title || i.name, status: i.status, severity: i.severity, updated_at: i.updated_at })).filter(i => i.title);
  } catch {}
  return ctx;
}

function imageUrl(p) {
  if (!p || typeof p !== "string") return "";
  if (p.startsWith("data:") || p.startsWith("http")) return p;
  const name = p.split("/").pop();
  return `/api/assistant/image/${encodeURIComponent(name)}`;
}

function parseStoredMeta(raw) {
  const text = String(raw || "");
  if (text.startsWith("{")) {
    try {
      const data = JSON.parse(text);
      return { doneReason: data.done_reason || "", sources: Array.isArray(data.sources) ? data.sources : [], plan: !!data.plan };
    } catch {}
  }
  return { doneReason: text, sources: [], plan: false };
}

function renderSources(sources) {
  const items = (Array.isArray(sources) ? sources : []).filter((s) => s && (s.name || s.id != null));
  if (!items.length) return null;
  const box = h("details", { class: "msg-sources" });
  box.appendChild(h("summary", { text: `SOURCES (${items.length})` }));
  for (const s of items) {
    const page = Number(s.page) || 0;
    const href = s.id != null ? `#/library?doc=${encodeURIComponent(s.id)}${page ? `&page=${page}` : ""}` : null;
    const row = href ? h("a", { class: "src-item", href }) : h("div", { class: "src-item" });
    row.appendChild(h("span", { class: "src-name", text: s.name || "Document" }));
    if (page) row.appendChild(h("span", { class: "src-page", text: `p. ${page}` }));
    if (s.snippet) row.appendChild(h("span", { class: "src-snip", text: String(s.snippet).slice(0, 220) }));
    box.appendChild(row);
  }
  return box;
}

export async function render(root) {
  root.replaceChildren(loading("Loading survival AI…"));
  let status = null;
  try {
    status = await api.get("/api/assistant/status").catch(e => ({ error: e.message }));
  } catch (e) {
    root.replaceChildren(h("div", { class: "callout danger", text: e.message }));
    return;
  }

  function modelNames() {
    const list = (status?.models || []).map(m => (typeof m === "string" ? m : m?.name)).filter(Boolean);
    return [...new Set(list)];
  }
  const initialModel = (store.settings?.ollama_model || status?.model || "").trim();
  if (!chatSession.selectedModel && initialModel) chatSession.selectedModel = initialModel;
  if (chatSession.think === null) chatSession.think = false;
  chatSession.autoRead = prefGet("darksec.assistant.autoRead", "0") === "1";
  const state = chatSession;
  stopSpeaking();
  root.replaceChildren();

  const focusBtn = btn("HIDE PANEL", { tone: "ghost", onClick: () => {
    const on = layout.classList.toggle("assistant-focus");
    const label = focusBtn.querySelector("span");
    if (label) label.textContent = on ? "SHOW PANEL" : "HIDE PANEL";
    else focusBtn.textContent = on ? "SHOW PANEL" : "HIDE PANEL";
  } });
  focusBtn.id = "assistantFocusBtn";

  const assistantHead = pageHead({
    kicker: "COMMAND // DELAMAIN",
    title: "Delamain",
    actions: [
      focusBtn,
      btn("VOICE", { icon: "volume-2", tone: "ghost", onClick: () => {
        location.hash = "#/settings?section=assistant";
        setTimeout(() => document.getElementById("set-voice")?.scrollIntoView({ block: "start" }), 350);
      } }),
      btn("SETTINGS", { icon: "settings", tone: "ghost", onClick: () => { location.hash = "#/settings?section=assistant"; } }),
      btn("MEMORY", { icon: "database", tone: "ghost", onClick: openMemory }),
      btn("DETECT MODELS", { icon: "refresh", onClick: refreshModels }),
    ],
  });
  assistantHead.classList.add("assistant-head");
  root.appendChild(assistantHead);

  if (!status?.reachable || !status?.model) {
    root.appendChild(alertStrip(
      status?.error || "Ollama is not reachable. Start Ollama locally and configure a model in Settings.",
      "amber",
    ));
  }

  const layout = h("div", { class: "assistant-layout mt-8" });
  const main = h("div", { class: "col gap-12 assistant-main" });
  const side = h("div", { class: "col gap-12 assistant-side" });
  layout.append(main, side);
  root.appendChild(layout);

  // Conversation picker
  const newConvBtn = btn("NEW CHAT", { size: "sm", icon: "plus", onClick: () => createConversation() });
  const renameConvBtn = btn("RENAME", { size: "sm", tone: "ghost", icon: "edit", onClick: () => renameConversation() });
  const saveChatBtn = btn("SAVE CHAT TO VAULT", { size: "sm", tone: "ghost", icon: "lock", onClick: saveChatToVault });
  const delConvBtn = btn("DELETE", { size: "sm", tone: "danger", icon: "trash", onClick: () => deleteConversation() });
  const convState = h("div", { class: "col gap-6" });
  const convContainer = h("div", { class: "assistant-convbar" });
  let convItems = [];
  const convFilter = input({ placeholder: "Filter conversations… (Enter searches messages)", value: state.convFilter || "" });
  convFilter.style.flex = "1 1 100%";
  convFilter.addEventListener("input", () => {
    state.convFilter = convFilter.value;
    renderConvSelect();
  });
  const convSearch = h("div", { class: "conv-search-results" });
  convFilter.addEventListener("keydown", async (e) => {
    if (e.key !== "Enter") return;
    e.preventDefault();
    const q = convFilter.value.trim();
    convSearch.replaceChildren();
    if (!q) return;
    try {
      const res = await api.get(`/api/assistant/search?q=${encodeURIComponent(q)}`);
      if (res?.locked || res?.unconfigured) { toast(res.error || "Unlock the vault to search history", "warn"); return; }
      const items = res?.items || [];
      if (!items.length) { convSearch.appendChild(h("div", { class: "small muted", text: "No messages matched." })); return; }
      for (const hit of items) {
        const row = h("button", { type: "button", class: "conv-hit" });
        row.appendChild(h("div", { class: "conv-hit-title", text: `${hit.title || "Chat"} · ${hit.role}` }));
        row.appendChild(h("div", { class: "conv-hit-snip", text: hit.snippet || "" }));
        row.addEventListener("click", async () => {
          convSearch.replaceChildren();
          await loadConversation(hit.conversation_id);
          const sel = convContainer.querySelector("select");
          if (sel) sel.value = String(hit.conversation_id);
          const node = transcript.querySelector(`[data-msg-id="${hit.id}"]`);
          if (node) {
            node.scrollIntoView({ block: "center" });
            node.classList.add("msg-flash");
            setTimeout(() => node.classList.remove("msg-flash"), 1600);
          }
        });
        convSearch.appendChild(row);
      }
    } catch (err) { toast(err.message || "Search failed", "error"); }
  });
  const exportChatBtn = btn("EXPORT", { size: "sm", tone: "ghost", icon: "download", onClick: () => exportChat() });
  convContainer.append(convState, convFilter, convSearch, newConvBtn, renameConvBtn, saveChatBtn, exportChatBtn, delConvBtn);
  function renderConvSelect() {
    const query = String(state.convFilter || "").trim().toLowerCase();
    const items = query
      ? convItems.filter(c => String(c.title || "").toLowerCase().includes(query))
      : convItems;
    const old = convContainer.querySelector("select");
    const opts = [
      { value: "", label: items.length ? "Select conversation…" : (query ? "No matching conversations" : "No saved conversations") },
      ...items.map(c => ({ value: String(c.id), label: `${c.title || "Chat"} (${c.msg_count || 0})` })),
    ];
    const sel = select(opts, state.conversationId ? String(state.conversationId) : "");
    sel.addEventListener("change", () => {
      const v = sel.value;
      if (v) loadConversation(parseInt(v, 10));
      else { state.conversationId = null; state.messages = []; transcript.replaceChildren(intro); }
    });
    if (old) old.replaceWith(sel);
    else convContainer.insertBefore(sel, convFilter);
  }
  async function saveChatToVault() {
    const msgs = (state.messages || []).filter((m) => m && (m.role === "user" || m.role === "assistant") && String(m.content || "").trim());
    if (!msgs.length) { toast("No chat messages to save", "warn"); return; }
    const option = convContainer?.querySelector("select")?.selectedOptions?.[0]?.textContent || "";
    const label = option.replace(/\s*\(\d+\)\s*$/, "").trim();
    const fallback = `Delamain chat ${new Date().toISOString().slice(0, 16).replace("T", " ")}`;
    const title = (label && label !== "Select conversation…" ? label : fallback).slice(0, 300);
    const body = msgs.map((m) => {
      const who = m.role === "user" ? "OPERATOR" : "DELAMAIN";
      return `${who}${m.meta ? ` [${m.meta}]` : ""}\n${String(m.content || "").trim()}`;
    }).join("\n\n");
    try {
      const res = await api.post("/api/assistant/vault-note", { title, content: body, tags: "delamain,chat-log" });
      toast(`Chat saved to encrypted vault (#${res.id})`, "ok");
    } catch (e) {
      toast(e.message || "Unlock the vault to save chat history", "error");
    }
  }

  function exportChat() {
    const msgs = (state.messages || []).filter(m => m && (m.role === "user" || m.role === "assistant"));
    if (!msgs.length) { toast("No chat messages to export", "warn"); return; }
    const current = convItems.find(c => String(c.id) === String(state.conversationId));
    const title = String(current?.title || "Delamain chat");
    const body = msgs.map((m) => {
      const who = m.role === "user" ? "Operator" : "Delamain";
      const imgs = Array.isArray(m.images) && m.images.length
        ? `\n\nImages: ${m.images.join(", ")}` : "";
      return `## ${who}${m.meta ? ` · ${m.meta}` : ""}\n\n${String(m.content || "")}${imgs}`;
    }).join("\n\n---\n\n");
    const text = `# ${title}\n\nExported ${new Date().toISOString()}\n\n${body}\n`;
    const blob = new Blob([text], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `${title.replace(/[^a-z0-9._-]+/gi, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "delamain-chat"}.md`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => { try { URL.revokeObjectURL(url); } catch {} }, 1000);
    toast("Chat exported as Markdown", "ok");
  }

  const transcript = h("div", { class: "col gap-10 assistant-transcript" });
  let followBottom = true;
  function pinBottom(force = false) {
    if (!force && !followBottom) return;
    const apply = () => {
      try {
        if (transcript.scrollHeight > transcript.clientHeight + 1) {
          transcript.scrollTop = transcript.scrollHeight;
        } else if (force || state.sending) {
          // Short-window layout lets the transcript expand with the page.
          const host = document.querySelector(".main");
          if (host) host.scrollTop = host.scrollHeight;
        }
      } catch {}
    };
    apply();
    // Re-apply after Markdown/render layout settles so the newest text stays visible.
    requestAnimationFrame(() => requestAnimationFrame(apply));
  }
  transcript.addEventListener("scroll", () => {
    const gap = transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight;
    followBottom = gap < 80;
  }, { passive: true });
  const intro = h("div", { class: "callout" },
    h("div", { class: "small", style: { whiteSpace: "pre-wrap" }, text: "Ask for field planning help, SITREP drafting, checklists, triage prompts, comms/logistics planning, map/intel interpretation, or gear/water/food/power reasoning. Attach/paste/drop images for vision models; image-capable models can generate pictures, which are saved locally and can be downloaded. MIC handles voice input and READ/READ ALOUD uses a browser voice or the local system voice. I can include a cached app-context snapshot if enabled. I won’t invent live readings." })
  );
  transcript.appendChild(intro);
  (state.messages || []).forEach((m, i) => addMsg(m.role, m.content, m.meta || "", m.images || [], { record: false, sources: m.sources || [], plan: !!m.plan, index: i, dbId: m.dbId }));
  if (state.sending) {
    const note = h("div", { class: "callout small amber" }, h("div", { class: "small", style: { whiteSpace: "pre-wrap" }, text: "Delamain is responding… switching tabs won't cancel it; the reply will appear here when it finishes." }));
    transcript.appendChild(note);
    pinBottom(true);
  }

  // Refresh a re-mounted view when an in-flight reply finishes elsewhere. The
  // sending instance ignores its own event so the visible stream is not rebuilt.
  const instanceId = Math.random().toString(36).slice(2);
  const refreshTranscript = () => {
    const prevTop = transcript.scrollTop;
    const wasFollowing = followBottom;
    transcript.replaceChildren(intro);
    (state.messages || []).forEach((m, i) => addMsg(m.role, m.content, m.meta || "", m.images || [], { record: false, sources: m.sources || [], plan: !!m.plan, index: i, dbId: m.dbId }));
    if (state.sending) {
      const note = h("div", { class: "callout small amber" }, h("div", { class: "small", style: { whiteSpace: "pre-wrap" }, text: "Delamain is responding… switching tabs won't cancel it; the reply will appear here when it finishes." }));
      transcript.appendChild(note);
    }
    if (wasFollowing) pinBottom(true);
    else requestAnimationFrame(() => { try { transcript.scrollTop = prevTop; } catch {} });
  };
  const onUpdate = (event) => {
    if (event?.detail?.source === instanceId) return;
    try { refreshTranscript(); } catch {}
  };
  window.addEventListener("darksec:assistant-update", onUpdate);

  const promptInput = textarea({ rows: 4, placeholder: "Ask the local survival AI… (Ctrl/Cmd+Enter to send)" });

  // Image attach (file picker, camera, clipboard, drag/drop). Large camera
  // images are downscaled before they reach Ollama so a Pi is not asked to
  // push/process a 12 megapixel photo for a vision prompt.
  const MAX_PENDING_IMAGES = 8;
  const fileInput = document.createElement("input");
  fileInput.type = "file";
  fileInput.accept = "image/*";
  fileInput.multiple = true;
  fileInput.style.display = "none";
  document.body.appendChild(fileInput);
  const cameraInput = document.createElement("input");
  cameraInput.type = "file";
  cameraInput.accept = "image/*";
  cameraInput.setAttribute("capture", "environment");
  cameraInput.style.display = "none";
  document.body.appendChild(cameraInput);
  const previewRow = h("div", { class: "row wrap gap-8" });
  const attachBtn = btn("ATTACH IMAGE", { size: "sm", icon: "image", onClick: () => fileInput.click() });
  const cameraBtn = btn("CAMERA", { size: "sm", tone: "ghost", icon: "camera", onClick: () => cameraInput.click() });

  async function imageFileToDataUrl(file) {
    if (!file || !String(file.type || "").startsWith("image/")) return null;
    if (file.size > 30 * 1024 * 1024) { toast(`${file.name || "Image"}: too large (max 30 MB)`, "warn"); return null; }
    const raw = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ""));
      reader.onerror = () => reject(new Error("read failed"));
      reader.readAsDataURL(file);
    }).catch(() => null);
    if (!raw) return null;
    // Small files are already cheap; only downscale when it saves real work.
    if (file.size <= 1.5 * 1024 * 1024) return raw;
    try {
      const image = await new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = reject;
        img.src = raw;
      });
      const maxSide = 1600;
      const scale = Math.min(1, maxSide / Math.max(image.width || 1, image.height || 1));
      if (scale >= 0.999) return raw;
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(image.width * scale));
      canvas.height = Math.max(1, Math.round(image.height * scale));
      canvas.getContext("2d").drawImage(image, 0, 0, canvas.width, canvas.height);
      return canvas.toDataURL("image/jpeg", 0.86);
    } catch {
      return raw;
    }
  }

  async function addImageFiles(files) {
    for (const file of (files || [])) {
      if (state.pendingImages.length >= MAX_PENDING_IMAGES) {
        toast(`Maximum ${MAX_PENDING_IMAGES} images per message`, "warn");
        break;
      }
      const dataUrl = await imageFileToDataUrl(file);
      if (dataUrl) state.pendingImages.push(dataUrl);
    }
    renderPreviews();
  }

  fileInput.addEventListener("change", async () => { await addImageFiles(fileInput.files); fileInput.value = ""; });
  cameraInput.addEventListener("change", async () => { await addImageFiles(cameraInput.files); cameraInput.value = ""; });
  promptInput.addEventListener("paste", async (event) => {
    const files = [...(event.clipboardData?.files || [])].filter(f => String(f.type || "").startsWith("image/"));
    if (!files.length) return;
    event.preventDefault();
    await addImageFiles(files);
  });
  const dropTarget = main;
  dropTarget.addEventListener("dragover", (event) => {
    if (![...(event.dataTransfer?.items || [])].some(i => i.type === "file")) return;
    event.preventDefault();
    dropTarget.style.outline = "1px dashed var(--acc)";
  });
  dropTarget.addEventListener("dragleave", () => { dropTarget.style.outline = ""; });
  dropTarget.addEventListener("drop", async (event) => {
    const files = [...(event.dataTransfer?.files || [])].filter(f => String(f.type || "").startsWith("image/"));
    if (!files.length) return;
    event.preventDefault();
    dropTarget.style.outline = "";
    await addImageFiles(files);
  });
  function renderPreviews() {
    previewRow.replaceChildren();
    state.pendingImages.forEach((src, idx) => {
      const wrap = h("div", { style: { position: "relative" } });
      const img = h("img", { src, style: { width: "64px", height: "64px", objectFit: "cover", borderRadius: "6px", border: "1px solid var(--border)" } });
      const rm = btn("×", { size: "sm", tone: "danger", onClick: () => { state.pendingImages.splice(idx, 1); renderPreviews(); } });
      rm.style.position = "absolute"; rm.style.top = "-6px"; rm.style.right = "-6px";
      wrap.append(img, rm);
      previewRow.appendChild(wrap);
    });
  }

  const ctxToggle = toggle("Include cached app context (status/intel/dashboard/settings)", !!state.includeContext, (v) => { state.includeContext = v; });
  const editBar = h("div", { class: "callout small amber", style: { display: "none" } });
  const thinkToggle = toggle("Enable thinking/reasoning (slower on CPU)", !!state.think, (v) => { state.think = v; }, { title: "Per-request override. Slower on CPU-only systems; disable if responses stall." });
  const planToggle = toggle("Plan first (propose steps, no actions until approved)", !!state.planFirst, (v) => { state.planFirst = v; }, { title: "The next reply is a plan only. Tools are disabled until you approve it." });
  const ctxMeter = h("div", { class: "ctx-meter", title: "Estimated prompt size against the model context window" },
    h("div", { class: "ctx-bar" }, h("span")),
    h("span", { class: "ctx-label", text: "CTX ~0 / 4096" }));
  function updateContextMeter() {
    const numCtx = Math.max(512, Number(store.settings?.assistant_num_ctx) || 4096);
    const chars = (state.messages || []).reduce((n, m) => n + String(m.content || "").length + 16, 0)
      + String(promptInput.value || "").length;
    const tokens = Math.round(chars / 2.6);
    const pct = Math.min(100, (tokens / numCtx) * 100);
    const fill = ctxMeter.querySelector(".ctx-bar span");
    if (fill) fill.style.width = `${pct}%`;
    ctxMeter.classList.toggle("warn", pct >= 80);
    ctxMeter.classList.toggle("hot", pct >= 100);
    const label = ctxMeter.querySelector(".ctx-label");
    if (label) label.textContent = `CTX ~${tokens} / ${numCtx}`;
  }
  const draftKey = () => `darksec.assistant.draft.${state.conversationId || "new"}`;
  let draftTimer = null;
  const saveDraft = () => prefSet(draftKey(), promptInput.value || "");
  const restoreDraft = () => {
    if (state.editingIndex != null) return;
    promptInput.value = prefGet(draftKey(), "");
  };
  promptInput.addEventListener("input", () => {
    clearTimeout(draftTimer);
    draftTimer = setTimeout(saveDraft, 250);
    updateContextMeter();
  });
  const sendBtn = btn("SEND", { icon: "arrow-right", tone: "primary", onClick: send });
  const cancelBtn = btn("CANCEL", { icon: "close", tone: "danger", onClick: cancelSend });
  cancelBtn.style.display = "none";
  const regenerateBtn = btn("REGENERATE", { size: "sm", tone: "ghost", icon: "refresh", onClick: () => regenerateLast() });
  const clearBtn = btn("CLEAR", { icon: "trash", tone: "ghost", onClick: () => { state.messages = []; followBottom = true; transcript.replaceChildren(intro); pinBottom(true); } });

  const imageToggle = toggle("Image generation", !!state.imageMode, (v) => {
    state.imageMode = v;
    prefSet("darksec.assistant.imageMode", v ? "1" : "0");
    renderComposerMode();
  }, { title: "Send prompts to the selected model's image generator instead of chat." });
  const autoReadToggle = toggle("Read replies aloud", !!state.autoRead, (v) => {
    state.autoRead = v;
    prefSet("darksec.assistant.autoRead", v ? "1" : "0");
    if (!v) stopSpeaking();
  });
  const imgWidth = input({ type: "number", min: "64", max: "2048", step: "64", placeholder: "auto", value: prefGet("darksec.assistant.imgW", ""), style: { width: "86px" } });
  const imgHeight = input({ type: "number", min: "64", max: "2048", step: "64", placeholder: "auto", value: prefGet("darksec.assistant.imgH", ""), style: { width: "86px" } });
  const imgSteps = input({ type: "number", min: "1", max: "100", step: "1", placeholder: "auto", value: prefGet("darksec.assistant.imgSteps", ""), style: { width: "72px" } });
  const imgSeed = input({ type: "number", min: "0", max: "4294967295", step: "1", placeholder: "random", value: prefGet("darksec.assistant.imgSeed", ""), style: { width: "110px" } });
  function saveImagePrefs() {
    for (const [el, key] of [[imgWidth, "imgW"], [imgHeight, "imgH"], [imgSteps, "imgSteps"], [imgSeed, "imgSeed"]]) {
      prefSet(`darksec.assistant.${key}`, String(el.value || ""));
    }
  }
  for (const el of [imgWidth, imgHeight, imgSteps, imgSeed]) el.addEventListener("change", saveImagePrefs);
  function applyImagePreset(width, height, steps) {
    imgWidth.value = width == null ? "" : String(width);
    imgHeight.value = height == null ? "" : String(height);
    imgSteps.value = steps == null ? "" : String(steps);
    if (steps == null) imgSeed.value = "";
    saveImagePrefs();
  }
  function currentImageOptions() {
    const out = {};
    for (const [key, el] of [["width", imgWidth], ["height", imgHeight], ["steps", imgSteps], ["seed", imgSeed]]) {
      if (String(el.value || "").trim() === "") continue;
      const value = Number(el.value);
      if (Number.isFinite(value)) out[key] = value;
    }
    return out;
  }
  const imageOptionsDetails = h("details", { class: "small", style: { marginTop: "6px", display: "none" } },
    h("summary", { style: { cursor: "pointer", color: "var(--muted)" }, text: "Image options (optional — smaller/fewer is faster)" }),
    h("div", { class: "row wrap gap-8 mt-6", style: { alignItems: "center" } },
      h("label", { class: "tiny muted" }, "WIDTH", imgWidth),
      h("label", { class: "tiny muted" }, "HEIGHT", imgHeight),
      h("label", { class: "tiny muted" }, "STEPS", imgSteps),
      h("label", { class: "tiny muted" }, "SEED", imgSeed)),
    h("div", { class: "row wrap gap-6 mt-6" },
      btn("FAST 512", { size: "sm", tone: "ghost", onClick: () => applyImagePreset(512, 512, 4) }),
      btn("BALANCED 768", { size: "sm", tone: "ghost", onClick: () => applyImagePreset(768, 768, 8) }),
      btn("MODEL DEFAULT", { size: "sm", tone: "ghost", onClick: () => applyImagePreset(null, null, null) }))
  );
  function renderComposerMode() {
    const image = !!state.imageMode && canImage();
    promptInput.placeholder = image
      ? "Describe the picture to generate… (Ctrl/Cmd+Enter)"
      : "Ask the local survival AI… (Ctrl/Cmd+Enter to send)";
    const label = sendBtn.querySelector("span");
    if (label) label.textContent = image ? "GENERATE" : "SEND";
    const inputEl = imageToggle.querySelector("input");
    if (inputEl) { inputEl.checked = image; inputEl.setAttribute("aria-checked", image ? "true" : "false"); }
    imageToggle.style.display = canImage() ? "" : "none";
    imageOptionsDetails.style.display = image ? "" : "none";
    if (thinkToggle) thinkToggle.style.display = image ? "none" : "";
    if (ctxToggle) ctxToggle.style.display = image ? "none" : "";
    if (planToggle) planToggle.style.display = image ? "none" : "";
  }

  // Voice
  const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
  let recognition = null;
  const micBtn = btn("MIC", { size: "sm", icon: "mic", onClick: () => {
    if (!SpeechRec) { toast("Speech recognition not supported in this browser", "warn"); return; }
    if (state.recognizing) {
      try { recognition?.stop(); } catch {}
      state.recognizing = false;
      micBtn.textContent = "MIC";
      return;
    }
    recognition = new SpeechRec();
    recognition.lang = (store.settings?.language || "en-US");
    recognition.interimResults = false;
    recognition.maxAlternatives = 1;
    recognition.onstart = () => { state.recognizing = true; micBtn.textContent = "LISTENING…"; };
    recognition.onend = () => { state.recognizing = false; micBtn.textContent = "MIC"; };
    recognition.onerror = (e) => { toast(`Mic error: ${e.error || e.message}`, "error"); state.recognizing = false; micBtn.textContent = "MIC"; };
    recognition.onresult = (e) => {
      const t = Array.from(e.results).map(r => r[0].transcript).join(" ").trim();
      if (t) promptInput.value = (promptInput.value ? promptInput.value.trim() + " " : "") + t;
    };
    try { recognition.start(); } catch (e) { toast(e.message, "error"); }
  } });
  const speakBtn = btn("READ ALOUD", { size: "sm", icon: "volume-2", onClick: () => {
    if (isSpeaking()) { stopSpeaking(); return; }
    const last = [...state.messages].reverse().find(m => m.role === "assistant");
    if (!last) { toast("No assistant message to read", "warn"); return; }
    speakAnyText(String(last.content || ""), (s) => {
      const label = speakBtn.querySelector("span");
      if (label) label.textContent = s === "speaking" ? "STOP" : "READ ALOUD";
      const iconNode = speakBtn.querySelector("svg");
      if (iconNode) iconNode.innerHTML = s === "speaking"
        ? '<rect x="5" y="5" width="14" height="14" rx="1"/>'
        : '<path d="M11 5 6 9H2v6h4l5 4V5Z"/><path d="M15.5 8.5a5 5 0 0 1 0 7M19 5a10 10 0 0 1 0 14"/>';
    });
  } });

  function setSending(on) {
    state.sending = !!on;
    sendBtn.style.display = on ? "none" : "";
    cancelBtn.style.display = on ? "" : "none";
    regenerateBtn.disabled = !!on;
    sendBtn.disabled = !!on;
  }
  function cancelSend() {
    try { state.abortController?.abort(); } catch {}
  }

  promptInput.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") { e.preventDefault(); send(); }
    if (e.key === "Escape" && state.sending) { e.preventDefault(); cancelSend(); }
  });

  const statusBox = h("div", { class: "col gap-8" });
  const modelBox = h("div", { class: "col gap-8" });
  const capBadges = h("div", { class: "row wrap gap-6" });

  function canImage() {
    return (state.capabilities || []).includes("image");
  }
  function capTone(cap) {
    if (cap === "image") return "amber";
    if (cap === "vision") return "cyan";
    if (cap === "tools") return "ok";
    if (cap === "thinking") return "warn";
    return "";
  }
  function renderCapabilityBadges() {
    const caps = state.capabilities || [];
    if (!caps.length) {
      capBadges.replaceChildren(h("span", { class: "tiny muted", text: "Capabilities: not reported by this Ollama model" }));
    } else {
      capBadges.replaceChildren(
        h("span", { class: "tiny muted", text: "CAPABILITIES" }),
        ...caps.map(cap => badge(String(cap).toUpperCase(), capTone(String(cap)))),
      );
    }
    try { renderComposerMode(); } catch {}
  }
  async function loadCapabilities(model) {
    if (!model) {
      state.capabilities = [];
      state.capsModel = "";
      state.imageMode = false;
      renderCapabilityBadges();
      return;
    }
    let caps = [];
    try {
      const out = await api.get(`/api/assistant/capabilities?model=${encodeURIComponent(model)}`);
      caps = Array.isArray(out?.capabilities) ? out.capabilities.map(c => String(c || "").toLowerCase()) : [];
    } catch { caps = []; }
    const changed = state.capsModel !== model;
    state.capabilities = caps;
    state.capsModel = model;
    if (changed || state.imageMode == null) {
      const pref = prefGet("darksec.assistant.imageMode", "");
      const canChat = caps.includes("completion") || caps.includes("tools");
      state.imageMode = caps.includes("image") && (!canChat || pref !== "0");
    }
    renderCapabilityBadges();
    renderStatus();
  }
  function renderModelPicker() {
    const names = modelNames();
    if (state.selectedModel && !names.includes(state.selectedModel)) names.unshift(state.selectedModel);
    const opts = names.length
      ? [{ value: "", label: "Select installed model…" }, ...names.map(n => ({ value: n, label: n }))]
      : [{ value: "", label: "No installed models detected" }];
    const sel = select(opts, state.selectedModel || "");
    sel.addEventListener("change", () => {
      state.selectedModel = sel.value;
      state.imageMode = null;
      warmModel(sel.value);
      renderStatus();
      loadCapabilities(sel.value);
    });
    modelBox.replaceChildren(
      field("INSTALLED MODEL", sel, names.length ? "Detected from local Ollama (`/api/tags`). Select a model to use for chat." : "Start Ollama and pull a model (e.g. `ollama pull llama3.2`), then click Detect Models."),
      h("div", { class: "row wrap gap-8" },
        btn("USE SELECTED", { size: "sm", icon: "cpu", onClick: () => { if (!state.selectedModel) return toast("Select a model first", "warn"); toast(`Using model: ${state.selectedModel}`); renderStatus(); } }),
        btn("SET AS DEFAULT", { size: "sm", tone: "ghost", icon: "save", onClick: async () => {
          if (!state.selectedModel) return toast("Select a model first", "warn");
          try { await store.saveSettings({ ollama_model: state.selectedModel }); status = { ...(status||{}), model: state.selectedModel }; toast("Default model saved"); renderStatus(); } catch (e) { toast(e.message, "error"); }
        }})),
      capBadges
    );
  }
  function renderStatus() {
    const names = modelNames();
    statusBox.replaceChildren(
      h("div", { class: "row between wrap gap-8" }, h("span", { class: "side-label", text: "OLLAMA" }), badge(status?.reachable ? "REACHABLE" : "OFFLINE", status?.reachable ? "ok" : "warn")),
      h("div", { class: "tiny muted", style: { overflowWrap: "anywhere" }, text: status?.base_url || "—" }),
      h("div", { class: "tiny muted", text: `Active chat model: ${state.selectedModel || status?.model || "(none selected)"}` }),
      h("div", { class: "tiny muted", text: `Default (settings): ${store.settings?.ollama_model || status?.model || "(none)"}` }),
      h("div", { class: "tiny muted", text: `Timeout: ${status?.timeout_sec || store.settings?.assistant_timeout_sec || 300}s · keep-alive: ${status?.keep_alive || "30m"}` }),
      h("div", { class: "tiny muted", text: `Capabilities: ${(state.capabilities || []).join(", ") || "not reported"}` }),
      canImage() ? h("div", { class: "tiny amber", text: "Image-generation model: prompts can produce pictures." }) : null,
      status?.warning ? h("div", { class: "tiny amber", text: status.warning }) : null,
      h("div", { class: "tiny muted", text: `Installed models detected: ${names.length}${names.length ? ` — ${names.slice(0, 5).join(", ")}${names.length > 5 ? "…" : ""}` : ""}` })
    );
  }
  async function refreshModels() {
    toast("Detecting Ollama models…", "warn");
    try {
      status = await api.get("/api/assistant/status?fresh=1");
      const names = modelNames();
      if (!state.selectedModel || !names.includes(state.selectedModel)) {
        state.selectedModel = (store.settings?.ollama_model && names.includes(store.settings.ollama_model) ? store.settings.ollama_model : (status?.model && names.includes(status.model) ? status.model : (names[0] || state.selectedModel)));
      }
      renderStatus();
      renderModelPicker();
      loadCapabilities(state.selectedModel);
      if (status?.reachable) toast(`Detected ${names.length} installed model(s)`, names.length ? "ok" : "warn");
      else toast(status?.error || "Ollama not reachable", "error");
    } catch (e) { toast(e.message, "error"); }
  }
  renderStatus();
  renderModelPicker();

  // Preload the configured model in the background. Ollama keeps it in memory
  // for 30 minutes, so the first message does not pay the cold-load cost while
  // the operator is still typing.
  function warmModel(model) {
    if (!status?.reachable || !model) return;
    api.post("/api/assistant/warm", { model }).catch(() => {});
  }
  warmModel(state.selectedModel || status?.model);

  function renderImages(images) {
    const arr = (Array.isArray(images) ? images : []).filter(Boolean).slice(0, 8);
    if (!arr.length) return null;
    const wrap = h("div", { class: "row wrap gap-8 mt-6" });
    for (const p of arr) {
      const src = imageUrl(p);
      const isData = src.startsWith("data:");
      const name = isData ? "delamain-image.png" : (p.split("/").pop() || "delamain-image.png");
      const img = h("img", {
        src, alt: "Delamain image", loading: "lazy", decoding: "async",
        style: { maxWidth: "min(100%, 420px)", maxHeight: "320px", objectFit: "contain",
                 borderRadius: "6px", border: "1px solid var(--border)", background: "rgba(0,0,0,.2)", cursor: "zoom-in" },
        title: "Click to enlarge",
      });
      img.addEventListener("click", () => {
        const overlay = h("div", {
          style: { position: "fixed", inset: "0", zIndex: "10000", background: "rgba(0,0,0,.88)",
                   display: "grid", placeItems: "center", padding: "24px", cursor: "zoom-out" },
        }, h("img", { src, alt: "Delamain image", style: { maxWidth: "94vw", maxHeight: "92vh", objectFit: "contain" } }));
        overlay.addEventListener("click", () => overlay.remove());
        document.body.appendChild(overlay);
      });
      const href = isData ? src : `${src}/download`;
      const save = h("a", { class: "btn btn-ghost btn-sm", href, download: name, title: `Save ${name}` }, "SAVE");
      const copy = btn("COPY PATH", { size: "sm", tone: "ghost", onClick: async () => {
        try { await navigator.clipboard.writeText(isData ? name : p); toast("Image path copied", "ok"); }
        catch { toast("Could not copy image path", "warn"); }
      } });
      wrap.appendChild(h("figure", { style: { margin: "0", maxWidth: "min(100%, 420px)" } },
        img,
        h("figcaption", { class: "row wrap gap-6 mt-4", style: { alignItems: "center" } },
          h("span", { class: "tiny muted", style: { overflowWrap: "anywhere" }, text: name }),
          save, copy)
      ));
    }
    return wrap;
  }

  function responseDetails(data) {
    if (!data) return null;
    const bits = [];
    if (data.model) bits.push(`model ${data.model}`);
    if (data.ocr_used) bits.push("image text via local OCR");
    if (data.history_trimmed?.dropped) bits.push(`history trimmed: ${data.history_trimmed.dropped} msg`);
    if (data.prompt_eval_count != null) bits.push(`prompt ${data.prompt_eval_count} tok`);
    if (data.eval_count != null) bits.push(`${data.eval_count} tok out`);
    if (data.eval_count && data.eval_duration) {
      const rate = Number(data.eval_count) / (Number(data.eval_duration) / 1e9);
      if (Number.isFinite(rate) && rate > 0) bits.push(`${rate.toFixed(1)} tok/s`);
    }
    if (data.total_duration) bits.push(`${(Number(data.total_duration) / 1e9).toFixed(1)}s`);
    if (!bits.length) return null;
    return h("details", { class: "small", style: { marginTop: "6px" } },
      h("summary", { style: { cursor: "pointer", color: "var(--muted)" }, text: "Response details" }),
      h("pre", { style: { margin: "6px 0 0", whiteSpace: "pre-wrap", color: "var(--muted)", fontSize: "11px" }, text: bits.join(" · ") }));
  }

  function enhanceCodeBlocks(box) {
    if (!box) return;
    for (const pre of box.querySelectorAll("pre")) {
      if (pre.dataset.copyReady) continue;
      const text = pre.textContent || "";
      if (!text.trim()) continue;
      pre.dataset.copyReady = "1";
      pre.style.position = "relative";
      const copy = btn("COPY", { size: "sm", tone: "ghost", icon: "copy", onClick: async (event) => {
        event.stopPropagation();
        try {
          await navigator.clipboard.writeText(text);
          toast("Code copied", "ok");
        } catch {
          toast("Could not copy code", "warn");
        }
      } });
      copy.style.position = "absolute";
      copy.style.top = "6px";
      copy.style.right = "6px";
      copy.style.opacity = ".9";
      pre.appendChild(copy);
    }
  }

  function addMsg(role, content, meta = "", images = [], opts = {}) {
    const record = opts.record !== false;
    const ts = meta || nowTs();
    if (record && (role === "user" || role === "assistant")) {
      state.messages.push({ role, content: String(content || ""), meta: ts, images: Array.isArray(images) ? images : [], sources: Array.isArray(opts.sources) ? opts.sources : [], plan: !!opts.plan, dbId: opts.dbId ?? null });
      if (state.messages.length > 200) state.messages = state.messages.slice(-160);
    }
    const isUser = role === "user";
    const box = h("div", { class: "callout " + (isUser ? "cyan" : ""), style: { borderLeft: isUser ? "3px solid rgba(72,215,255,.45)" : "3px solid rgba(93,255,154,.35)" } });
    if (opts.dbId != null) box.dataset.msgId = String(opts.dbId);
    box.appendChild(h("div", { class: "row between gap-8 mb-6" },
      h("span", { class: "side-label", text: isUser ? "OPERATOR" : "DELAMAIN" }),
      h("span", { class: "tiny muted", text: ts })
    ));
    if (isUser) {
      box.appendChild(h("div", { class: "small", style: { whiteSpace: "pre-wrap" }, text: content }));
      if (opts.index != null) {
        box.appendChild(h("div", { class: "row wrap gap-6 mt-6" },
          btn("EDIT", { size: "sm", tone: "ghost", icon: "edit", onClick: () => startEdit(opts.index) }),
          btn("BRANCH", { size: "sm", tone: "ghost", icon: "route", onClick: () => branchFrom(opts.index) })));
      }
    } else {
      const body = h("div", { class: "small", style: { whiteSpace: "pre-wrap" } });
      try {
        const html = renderMarkdown(String(content || ""));
        if (typeof html === "string") body.innerHTML = html;
        else if (html instanceof Node) body.appendChild(html);
        else body.textContent = String(content || "");
      } catch (e) {
        body.textContent = String(content || "(failed to render response)");
      }
      enhanceCodeBlocks(body);
      const sourcesNode = renderSources(opts.sources);
      if (sourcesNode) box.appendChild(sourcesNode);
      if (opts.plan) box.appendChild(planActions(String(content || "")));
      box.appendChild(body);
      const saveBtn = btn("SAVE TO VAULT", { size: "sm", tone: "ghost", icon: "lock", onClick: async () => {
        try {
          const title = String(content || "").split("\n")[0].slice(0, 120) || "Delamain note";
          const res = await api.post("/api/assistant/vault-note", { title, content: String(content || ""), tags: "delamain,chat-log" });
          toast(`Saved to encrypted vault (#${res.id})`, "ok");
        } catch (e) { toast(e.message || "Unlock the vault to save chat logs", "error"); }
      } });
      const readBtn = btn("READ", { size: "sm", tone: "ghost", icon: "volume-2", onClick: () => speakAnyText(String(content || "")) });
      const copyBtn = btn("COPY", { size: "sm", tone: "ghost", icon: "copy", onClick: async () => {
        try {
          await navigator.clipboard.writeText(String(content || ""));
          toast("Reply copied", "ok");
        } catch {
          toast("Could not copy the reply", "warn");
        }
      } });
      box.appendChild(h("div", { class: "row wrap gap-6 mt-6" }, readBtn, copyBtn, saveBtn,
        opts.index != null ? btn("BRANCH", { size: "sm", tone: "ghost", icon: "route", onClick: () => branchFrom(opts.index) }) : null));
    }
    const imgs = renderImages(images);
    if (imgs) box.appendChild(imgs);
    try { transcript.appendChild(box); pinBottom(); } catch {}
  }

  function createAssistantBox(metaText = "") {
    const box = h("div", { class: "callout", style: { borderLeft: "3px solid rgba(93,255,154,.35)" } });
    const meta = h("span", { class: "tiny muted", text: metaText || nowTs() });
    box.appendChild(h("div", { class: "row between gap-8 mb-6" },
      h("span", { class: "side-label", text: "DELAMAIN" }),
      meta
    ));
    const body = h("div", { class: "small", style: { whiteSpace: "pre-wrap" } });
    box.appendChild(body);
    return { box, body, meta };
  }

  function renderToolEvents(events) {
    const list = Array.isArray(events) ? events.filter((e) => e && e.name) : [];
    if (!list.length) return null;
    const lines = list.map((e) => {
      const r = e.result || {};
      const ok = r.ok !== false && !r.error;
      const detail = r.error ? `error: ${r.error}` : (r.id ? `#${r.id}` : (Array.isArray(r.results) ? `${r.results.length} result(s)` : "done"));
      return `${ok ? "✔" : "✖"} ${e.name}${detail ? " — " + detail : ""}`;
    });
    const details = h("details", { class: "small", open: true, style: { marginTop: "8px" } },
      h("summary", { style: { cursor: "pointer", color: "var(--muted)" }, text: `Actions taken (${list.length})` }),
      h("pre", { style: { whiteSpace: "pre-wrap", marginTop: "6px", color: "var(--muted)", fontSize: "11px" }, text: lines.join("\n") })
    );
    const undo = list.map((e) => e.result?.undo).find((u) => u && u.token);
    if (undo) {
      const undoBtn = btn("UNDO", { size: "sm", tone: "danger", onClick: async () => {
        undoBtn.disabled = true;
        try {
          await api.post("/api/assistant/undo", { token: undo.token });
          undoBtn.textContent = "UNDONE";
          toast(`Undone: ${undo.label || "last action"}`, "ok");
        } catch (err) {
          undoBtn.disabled = false;
          toast(err.message || "Undo failed or expired", "error");
        }
      } });
      details.appendChild(h("div", { class: "row gap-6 mt-6 items-center" }, undoBtn,
        h("span", { class: "tiny muted", text: undo.label || "" })));
    }
    return details;
  }

  function needsVaultUnlock(events) {
    return (events || []).some((e) => /vault is (locked|not configured)/i.test(String(e?.result?.error || "")));
  }

  async function recoverVaultSave(events) {
    const failed = (events || []).find((e) => e?.name === "save_note"
      && /vault is (locked|not configured)/i.test(String(e?.result?.error || "")));
    if (!failed) return false;
    const unlocked = await promptVaultUnlock(
      "Delamain tried to save to the encrypted vault, but it is locked. Unlock it here and the note will be saved automatically.");
    if (!unlocked) return false;
    const args = failed.args || {};
    const title = String(args.title || "Delamain note");
    const body = String(args.body || "");
    if (!body) {
      toast("Vault unlocked. Ask Delamain to retry the save.", "warn");
      return true;
    }
    try {
      await api.post("/api/assistant/vault-note", {
        title, content: body, tags: args.tags || "delamain",
      });
      toast(`Saved to encrypted vault: ${title.slice(0, 60)}`, "ok");
    } catch (err) {
      toast(err.message || "Vault unlocked, but the note could not be saved", "warn");
    }
    return true;
  }

  function beginChatSwitch() {
    // Invalidate any in-flight reply so it cannot write into a different
    // conversation or leave the composer in the sending state.
    followBottom = true;
    state.epoch += 1;
    state.editingIndex = null;
    try { renderEditBar(); } catch {}
    try { clearTimeout(draftTimer); saveDraft(); } catch {}
    try { state.abortController?.abort(); } catch {}
    state.abortController = null;
    setSending(false);
  }

  async function loadConversation(id) {
    beginChatSwitch();
    try {
      state.conversationId = id;
      const res = await api.get(`/api/assistant/conversations/${id}/messages`);
      if (res?.locked || res?.unconfigured) {
        state.conversationId = null;
        state.messages = [];
        transcript.replaceChildren(intro);
        toast(res.error || "Conversation history is unavailable", "warn");
        return;
      }
      const items = res?.items || [];
      state.messages = items.map(m => {
        const sm = parseStoredMeta(m.meta);
        return { role: m.role, content: m.content || "", meta: m.created_at || nowTs(), images: Array.isArray(m.images) ? m.images : [], sources: sm.sources, plan: sm.plan, dbId: m.id };
      });
      transcript.replaceChildren(intro);
      state.messages.forEach((m, i) => addMsg(m.role, m.content, m.meta, m.images, { record: false, sources: m.sources || [], plan: !!m.plan, index: i, dbId: m.dbId }));
      restoreDraft();
      updateContextMeter();
    } catch (e) { toast(e.message, "error"); }
  }

  async function rebuildConvPicker() {
    try {
      const res = await api.get("/api/assistant/conversations");
      const old = convContainer.querySelector("select");
      if (res?.locked || res?.unconfigured) {
        if (old) old.remove();
        convFilter.style.display = "none";
        convState.style.display = "";
        convState.replaceChildren(h("div", { class: "callout small amber", text: res.error || "Encrypted chat history is unavailable." }));
        convState.appendChild(res.locked
          ? btn("UNLOCK VAULT", { size: "sm", tone: "primary", icon: "lock", onClick: async () => {
              if (await promptVaultUnlock("Unlock the vault to load encrypted chat history.")) {
                await rebuildConvPicker();
              }
            } })
          : btn("OPEN SECURITY", { size: "sm", icon: "settings", onClick: () => { location.hash = "#/security"; } }));
        return;
      }
      convFilter.style.display = "";
      convItems = res?.items || [];
      convState.replaceChildren();
      convState.style.display = "none";
      if (res?.encrypted) {
        convState.style.display = "";
        convState.appendChild(h("span", { class: "badge", text: "ENCRYPTED HISTORY" }));
      }
      renderConvSelect();
    } catch (e) { toast(e.message, "error"); }
  }
  await rebuildConvPicker();

  main.appendChild(panel({
    title: "Assistant Chat", icon: "cpu", flush: true, cls: "assistant-chat",
    body: h("div", { class: "assistant-chat-body" },
      transcript,
      h("div", { class: "assistant-composer" },
        editBar,
        field("PROMPT", promptInput),
        previewRow,
        h("div", { class: "row wrap gap-12 mt-6" }, ctxToggle, thinkToggle, planToggle, imageToggle, autoReadToggle, ctxMeter),
        imageOptionsDetails,
        h("div", { class: "row wrap gap-8 mt-6", style: { justifyContent: "flex-end" } },
          attachBtn, cameraBtn, micBtn, speakBtn, regenerateBtn, clearBtn, cancelBtn, sendBtn)
      )
    )
  }));

  const quick = [
    ["Live status", "Use get_live_status to give me a current operational brief: feed freshness, weather, air quality, space weather, severe alerts, readiness and top actions. State how old cached data is."],
    ["Draft SITREP", "Draft a concise SITREP from the included app context. Mark unknowns, stale data, and assumptions clearly."],
    ["Intel summary", "Summarize the included intel/dashboard context into immediate risks, watch items, and next checks. Separate confirmed cached data from inference."],
    ["72-hour priorities", "Give a practical 72-hour survival priority checklist (life safety, shelter, water, medical, comms, security, logistics). Ask 2-3 clarifying questions only if essential."],
    ["MARCH / first aid", "Give a conservative MARCH/first-aid priority checklist for a field responder. Do not diagnose or prescribe; recommend qualified medical care when available."],
    ["Water plan", "Help plan water procurement, treatment, storage, and rationing priorities for field conditions. State assumptions and contamination risks."],
    ["Comms discipline", "Create a short comms check and message-discipline checklist for a small team (brevity, authentication/confirmation habits, fallback plan). Avoid sensitive specifics."],
    ["Go-bag check", "Build a practical go-bag / sustainment checklist prioritized by mission length and likely hazards. Mark critical vs optional items."],
    ["CBRN caution", "Using included context if present, give conservative CBRN/hazard precautions and immediate next checks. Do not invent readings or declare areas safe."],
    ["Route planning", "Help me think through route planning risks and checks (weather, hazards, timing, comms, contingencies). Ask for origin/destination/constraints if needed."],
  ];
  side.appendChild(panel({
    title: "Conversations", icon: "cpu", cls: "assistant-side-panel",
    body: convContainer,
  }));
  side.appendChild(panel({
    title: "Quick Prompts", icon: "cpu", cls: "assistant-side-panel",
    body: h("div", { class: "quick-grid" }, ...quick.map(([label, text]) => btn(label, { tone: "ghost", size: "sm", class: "quick-btn", onClick: () => { promptInput.value = text; promptInput.focus(); } })))
  }));
  refreshTtsRuntime();
  side.appendChild(panel({
    title: "Model", icon: "cpu", cls: "assistant-side-panel",
    body: h("div", { class: "col gap-8" },
      modelBox,
      h("details", { class: "small" },
        h("summary", { style: { cursor: "pointer", color: "var(--muted)" }, text: "Connection details" }),
        h("div", { class: "mt-6" }, statusBox)),
      h("div", { class: "tiny muted", text: "Voice, rate, Piper and espeak-ng configuration live in System Settings → Assistant." }),
      btn("OPEN VOICE SETTINGS", { size: "sm", tone: "ghost", icon: "volume-2", onClick: () => {
        location.hash = "#/settings?section=assistant";
        setTimeout(() => document.getElementById("set-voice")?.scrollIntoView({ block: "start" }), 350);
      }}),
	  btn("STOP SPEAKING", { size: "sm", tone: "ghost", icon: "volume-x", onClick: () => stopSpeaking() }) )
  }));
  loadCapabilities(state.selectedModel);

  async function createConversation() {
    if (state.creatingConversation) return;
    state.creatingConversation = true;
    newConvBtn.disabled = true;
    beginChatSwitch();
    try {
      const stamp = new Date().toISOString().slice(0, 16).replace("T", " ");
      const c = await api.post("/api/assistant/conversations", { title: `Chat ${stamp}` });
      if (!c?.id) { toast(c?.error || "Could not create conversation", "warn"); return; }
      state.conversationId = c.id;
      state.messages = [];
      state.convFilter = "";
      convFilter.value = "";
      transcript.replaceChildren(intro);
      await rebuildConvPicker();
      const sel = convContainer.querySelector("select");
      if (sel) sel.value = String(c.id);
      restoreDraft();
      updateContextMeter();
      try { promptInput.focus(); } catch {}
      toast("New conversation created", "ok");
    } catch (e) { toast(e.message, "error"); }
    finally {
      state.creatingConversation = false;
      newConvBtn.disabled = false;
    }
  }

  async function renameConversation() {
    if (!state.conversationId) { toast("Select a conversation first", "warn"); return; }
    const sel = convContainer.querySelector("select");
    const current = sel?.selectedOptions?.[0]?.textContent?.replace(/\s*\(\d+\)\s*$/, "").trim() || "";
    const title = prompt("Conversation title", current);
    if (title === null) return;
    const clean = title.trim().slice(0, 120);
    if (!clean) { toast("Title cannot be empty", "warn"); return; }
    try {
      const res = await api.patch(`/api/assistant/conversations/${state.conversationId}`, { title: clean });
      if (res?.ok === false) { toast(res.error || "Rename failed", "warn"); return; }
      await rebuildConvPicker();
      const next = convContainer.querySelector("select");
      if (next) next.value = String(state.conversationId);
      toast("Conversation renamed", "ok");
    } catch (e) { toast(e.message, "error"); }
  }

  async function deleteConversation() {
    if (!state.conversationId) { toast("No conversation selected", "warn"); return; }
    const ok = await confirmDialog({
      title: "Delete conversation",
      message: "Delete this conversation and its messages? This cannot be undone.",
      confirmText: "DELETE",
      danger: true,
    });
    if (!ok) return;
    beginChatSwitch();
    try {
      await api.del(`/api/assistant/conversations/${state.conversationId}`);
      state.conversationId = null;
      state.messages = [];
      transcript.replaceChildren(intro);
      await rebuildConvPicker();
      try { promptInput.focus(); } catch {}
      toast("Conversation deleted", "ok");
    } catch (e) { toast(e.message, "error"); }
  }

  async function regenerateLast() {
    if (state.sending) return;
    const msgs = state.messages || [];
    if (!msgs.length || msgs[msgs.length - 1].role !== "assistant") {
      toast("No completed assistant reply to regenerate", "warn");
      return;
    }
    const assistantIndex = msgs.length - 1;
    let userIndex = -1;
    for (let i = assistantIndex - 1; i >= 0; i--) {
      if (msgs[i].role === "user") { userIndex = i; break; }
    }
    if (userIndex < 0) {
      toast("Could not find the prompt for that reply", "warn");
      return;
    }
    const userMsg = msgs[userIndex];
    if (Array.isArray(userMsg.images) && userMsg.images.length) {
      toast("Regenerate is available for text-only turns for now", "warn");
      return;
    }
    if (state.conversationId) {
      try {
        const out = await api.post(`/api/assistant/conversations/${state.conversationId}/rewind`, {});
        if (out?.ok === false) {
          toast(out.error || "Could not rewind the saved conversation", "warn");
          return;
        }
      } catch (err) {
        toast(err.message || "Could not rewind the saved conversation", "error");
        return;
      }
    }
    state.messages = msgs.slice(0, userIndex);
    transcript.replaceChildren(intro);
    state.messages.forEach((m, i) => addMsg(m.role, m.content, m.meta || "", m.images || [], { record: false, sources: m.sources || [], plan: !!m.plan, index: i, dbId: m.dbId }));
    promptInput.value = String(userMsg.content || "");
    state.pendingImages = [];
    renderPreviews();
    await send();
  }

  function renderEditBar() {
    if (state.editingIndex == null) { editBar.style.display = "none"; editBar.replaceChildren(); return; }
    editBar.style.display = "";
    editBar.replaceChildren(
      h("span", { text: `Editing message ${state.editingIndex + 1} of ${state.messages.length}. Sending replaces it and everything after.` }),
      btn("CANCEL EDIT", { size: "sm", tone: "ghost", onClick: cancelEdit }));
  }

  async function syncMessageIds() {
    if (!state.conversationId) return false;
    const res = await api.get(`/api/assistant/conversations/${state.conversationId}/messages`);
    const items = res?.items || [];
    if (items.length !== state.messages.length) return false;
    state.messages.forEach((m, i) => { if (items[i]) m.dbId = items[i].id; });
    return true;
  }

  async function startEdit(index) {
    const m = state.messages[index];
    if (!m || m.role !== "user") return;
    if (state.sending) { toast("Wait for the current reply first", "warn"); return; }
    if (m.dbId == null) {
      try {
        if (!(await syncMessageIds())) {
          toast("Conversation changed on disk. Reload it and try again.", "warn");
          return;
        }
      } catch (e) { toast(e.message || "Could not verify the saved conversation", "error"); return; }
    }
    state.editingIndex = index;
    promptInput.value = m.content || "";
    state.pendingImages = Array.isArray(m.images) ? m.images.slice() : [];
    renderPreviews();
    renderEditBar();
    try { promptInput.focus(); } catch {}
  }

  function cancelEdit() {
    state.editingIndex = null;
    promptInput.value = "";
    state.pendingImages = [];
    renderPreviews();
    renderEditBar();
  }

  async function branchFrom(index) {
    const m = state.messages[index];
    if (!m) return;
    if (!state.conversationId) { toast("Branches need a saved conversation", "warn"); return; }
    if (m.dbId == null) {
      try {
        if (!(await syncMessageIds())) {
          toast("Conversation changed on disk. Reload it and try again.", "warn");
          return;
        }
      } catch (e) { toast(e.message || "Could not verify the saved conversation", "error"); return; }
    }
    try {
      const out = await api.post(`/api/assistant/conversations/${state.conversationId}/branch`,
        m.dbId ? { message_id: m.dbId } : { keep: index + 1 });
      if (out?.ok === false) { toast(out.error || "Could not branch", "warn"); return; }
      state.convFilter = "";
      convFilter.value = "";
      await rebuildConvPicker();
      await loadConversation(out.id);
      const sel = convContainer.querySelector("select");
      if (sel) sel.value = String(out.id);
      toast(`Branched to “${out.title}”`, "ok");
    } catch (e) { toast(e.message || "Could not branch", "error"); }
  }

  function planActions(planText) {
    return h("div", { class: "row wrap gap-6 mt-8" },
      btn("APPROVE PLAN", { size: "sm", tone: "primary", icon: "check", onClick: () => approvePlan(planText) }),
      btn("REVISE", { size: "sm", tone: "ghost", icon: "edit", onClick: () => revisePlan(planText) }));
  }

  function approvePlan(planText) {
    const area = textarea({ value: planText, rows: 12 });
    const body = h("div", { class: "col" },
      h("div", { class: "callout small", text: "Nothing has run yet. Edit the plan if needed, then approve. Execution starts a new turn with tools enabled; each write still asks for its own confirmation." }),
      field("PLAN", area));
    const m = modal({
      title: "Approve plan", sub: "Review before execution", wide: true, body,
      actions: [
        btn("CANCEL", { tone: "ghost", onClick: () => m.close() }),
        btn("APPROVE & EXECUTE", { tone: "primary", icon: "play", onClick: () => {
          const text = area.value.trim();
          if (!text) { toast("The plan is empty", "warn"); return; }
          m.close();
          state.planFirst = false;
          const planInput = planToggle?.querySelector("input");
          if (planInput) { planInput.checked = false; planInput.setAttribute("aria-checked", "false"); }
          promptInput.value = "Execute this approved plan exactly, step by step, and report the result of each step:\n\n" + text;
          send();
        } }),
      ],
    });
  }

  function revisePlan(planText) {
    state.planFirst = true;
    promptInput.value = "Revise this plan (do not execute yet):\n\n" + planText;
    promptInput.focus();
    toast("Plan loaded into the composer for revision", "warn");
  }

  async function openMemory() {
    let rows = [];
    try {
      const res = await api.get("/api/records/assistant_memory?limit=200");
      rows = Array.isArray(res?.items) ? res.items : [];
    } catch (e) { toast(e.message || "Could not load memory", "error"); return; }
    const list = h("div", { class: "col gap-6" });
    const renderRows = () => {
      list.replaceChildren();
      if (!rows.length) list.appendChild(h("div", { class: "small muted", text: "No standing facts yet." }));
      for (const row of rows) {
        const text = input({ value: row.text || "", maxlength: "500" });
        const save = btn("SAVE", { size: "sm", tone: "ghost", icon: "save", onClick: async () => {
          if (!text.value.trim()) { toast("A fact cannot be empty", "warn"); return; }
          try {
            await api.patch(`/api/records/assistant_memory/${row.id}`, { text: text.value.trim() });
            row.text = text.value.trim();
            toast("Fact updated", "ok");
          } catch (e) { toast(e.message || "Could not update", "error"); }
        } });
        const del = btn("DEL", { size: "sm", tone: "danger", icon: "trash", onClick: async () => {
          try {
            await api.del(`/api/records/assistant_memory/${row.id}`);
            rows = rows.filter(r => r.id !== row.id);
            renderRows();
            toast("Fact removed", "ok");
          } catch (e) { toast(e.message || "Could not remove", "error"); }
        } });
        list.appendChild(h("div", { class: "row gap-6" }, text, h("div", { class: "row" }, save, del)));
      }
    };
    renderRows();
    const addInput = input({ placeholder: "New standing fact (callsign, team roles, allergies, base)…", maxlength: "500" });
    const add = async () => {
      const text = addInput.value.trim();
      if (!text) { toast("Enter a fact first", "warn"); return; }
      try {
        const out = await api.post("/api/records/assistant_memory", { text, source: "operator" });
        rows.unshift(out?.item || { id: out?.id, text, source: "operator" });
        addInput.value = "";
        renderRows();
        toast("Fact added", "ok");
      } catch (e) { toast(e.message || "Could not add", "error"); }
    };
    addInput.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); add(); } });
    const body = h("div", { class: "col" },
      h("div", { class: "callout small", text: "Standing facts are sent to Delamain at the start of every turn. They live in plaintext in the local database, so treat them like any other record. Delamain can propose one with remember_fact, but it is saved only after you confirm." }),
      list,
      h("div", { class: "row gap-6 mt-6" }, addInput,
        btn("ADD", { size: "sm", tone: "primary", icon: "plus", onClick: add })));
    modal({ title: "Delamain memory", sub: "Standing facts · explicit review", wide: true, body });
  }

  async function send() {
    const text = (promptInput.value || "").trim();
    if (!text && state.pendingImages.length === 0) return;
    if (state.sending) return;
    const model = state.selectedModel || store.settings?.ollama_model || status?.model || "";
    if (!model) { toast("Select an installed model first (Detect Models)", "warn"); return; }
    // Make sure the capability probe finished before deciding chat vs image.
    // The backend caches /api/show, so a racing duplicate is a cheap cache hit.
    if (state.capsModel !== model) {
      try { await loadCapabilities(model); } catch {}
    }
    const imageMode = !!state.imageMode && canImage();
    if (state.editingIndex != null) {
      const target = state.messages[state.editingIndex];
      if (state.conversationId && target) {
        try {
          const out = await api.post(`/api/assistant/conversations/${state.conversationId}/rewind`,
            target.dbId ? { message_id: target.dbId } : { keep: state.editingIndex });
          if (out?.ok === false) { toast(out.error || "Could not rewind the saved conversation", "warn"); return; }
        } catch (err) { toast(err.message || "Could not rewind the saved conversation", "error"); return; }
      }
      state.messages = state.messages.slice(0, state.editingIndex);
      transcript.replaceChildren(intro);
      state.messages.forEach((m, i) => addMsg(m.role, m.content, m.meta || "", m.images || [], { record: false, sources: m.sources || [], plan: !!m.plan, index: i, dbId: m.dbId }));
      state.editingIndex = null;
      renderEditBar();
    }
    // Ensure a conversation exists. If encrypted history is locked or the
    // vault is unconfigured, continue without persistence instead of blocking
    // the operator's question.
    if (!state.conversationId) {
      try {
        const c = await api.post("/api/assistant/conversations", { title: (text || "Image chat").slice(0, 60) });
        if (c?.id) {
          state.conversationId = c.id;
          state.convFilter = "";
          convFilter.value = "";
          await rebuildConvPicker();
          const sel = convContainer.querySelector("select");
          if (sel) sel.value = String(c.id);
        } else {
          toast(`${c?.error || "Chat history unavailable"}; this chat will not be saved.`, "warn");
        }
      } catch (e) { toast(`Chat will not be saved: ${e.message}`, "warn"); }
    }
    let pending = null;
    let pendingTicker = null;
    let stage = imageMode ? "Connecting to the image model…" : "Building context and connecting…";
    const startedAt = Date.now();
    const controller = new AbortController();
    state.abortController = controller;
    // Match the backend: assistant_timeout_sec is the per-request Ollama read
    // timeout. Abort only when the stream has been silent for that long, so a
    // configured 900s timeout is not cut short by a hardcoded client value.
    const timeoutSec = Math.max(30, Number(status?.timeout_sec || store.settings?.assistant_timeout_sec || 300));
    const stallMs = timeoutSec * 1000;
    let stallLimit = stallMs;
    let lastActivity = Date.now();
    const touch = () => { lastActivity = Date.now(); };
    const watchdog = setInterval(() => {
      if (Date.now() - lastActivity > stallLimit) {
        try { controller.abort(new DOMException(`No activity from Ollama for ${timeoutSec}s`, "TimeoutError")); }
        catch { try { controller.abort(); } catch {} }
      }
    }, 2000);
    const epoch = state.epoch;
    setSending(true);
    try {
      const firstTurn = (state.messages || []).length === 0;
      const priorHistory = (state.messages || []).slice(-12).map(m => ({ role: m.role, content: m.content }));
      addMsg("user", text || "(image)", nowTs(), state.pendingImages.slice(), { record: true, index: state.messages.length });
      prefSet(draftKey(), "");
      updateContextMeter();
      if (firstTurn && state.conversationId) {
        const existing = convItems.find(c => String(c.id) === String(state.conversationId));
        const currentTitle = String(existing?.title || "");
        const autoTitle = !currentTitle || currentTitle === "New chat"
          || /^Chat \d{4}-\d{2}-\d{2}/.test(currentTitle);
        if (autoTitle) {
          const title = (text || "Image chat").slice(0, 60);
          api.patch(`/api/assistant/conversations/${state.conversationId}`, { title })
            .then(() => rebuildConvPicker())
            .catch(() => {});
        }
      }
      const sentImages = state.pendingImages.slice();
      promptInput.value = "";
      state.pendingImages = [];
      renderPreviews();
      const waitNote = imageMode
        ? " Image generation is CPU/GPU heavy and can take several minutes."
        : (state.think ? " Thinking/reasoning is enabled and can take much longer on CPU." : "");
      const paintWait = () => {
        if (!pending) return;
        const secs = Math.max(0, Math.round((Date.now() - startedAt) / 1000));
        pending.textContent = `Waiting for ${model}…${waitNote} ${stage} (${secs}s)`;
      };
      pending = h("div", { class: "callout small amber" });
      paintWait();
      transcript.appendChild(pending); pinBottom(true);
      pendingTicker = setInterval(paintWait, 1000);
      const payload = {
        prompt: text || (imageMode ? "Generate an image." : "Describe the attached image."),
        history: imageMode ? [] : priorHistory,
        model,
        think: imageMode ? false : !!state.think,
        mode: imageMode ? "image" : "chat",
        plan_first: imageMode ? false : !!state.planFirst,
        conversation_id: state.conversationId,
        images: sentImages,
      };
      if (imageMode) payload.image_options = currentImageOptions();
      if (!imageMode && state.includeContext) {
        stage = "Collecting cached app context…"; paintWait();
        payload.context = await buildContext();
      }
      if (controller.signal.aborted) throw new DOMException("Aborted", "AbortError");
      touch();
      stage = "Model is reading the prompt (first words can take 10–40s on CPU)…"; paintWait();

      let usedStream = false;
      try {
        const headers = { "Content-Type": "application/json", "Accept": "application/x-ndjson" };
        const token = csrfToken(); if (token) headers["X-DarkSec-CSRF"] = token;
        let resp;
        resp = await fetch("/api/assistant/chat/stream", {
          method: "POST", credentials: "same-origin", headers, signal: controller.signal,
          body: JSON.stringify(payload),
        });
        touch();
        if (resp.status === 401) { window.dispatchEvent(new CustomEvent("darksec:auth")); throw new Error("Session expired. Relaunch from the NightWatch application."); }
        if (resp.ok && resp.body) {
          usedStream = true;
          if (pendingTicker) { clearInterval(pendingTicker); pendingTicker = null; }
          try { pending?.remove(); } catch {}
          pending = null;
          const ui = createAssistantBox("streaming…");
          transcript.appendChild(ui.box); pinBottom(true);
          const reader = resp.body.getReader();
          const decoder = new TextDecoder();
          let buf = "", content = "", thinking = "", hadError = null, doneData = null, toolEvents = [], sources = [], plan = false;
          let generatedImages = [], imageProgress = null;
          while (true) {
            const { value, done } = await reader.read();
            touch();
            if (state.epoch !== epoch) {
              try { controller.abort(); } catch {}
              break;
            }
            if (done) break;
            buf += decoder.decode(value, { stream: true });
            const lines = buf.split("\n"); buf = lines.pop() || "";
            for (const line of lines) {
              if (!line.trim()) continue;
              let evt; try { evt = JSON.parse(line); } catch { continue; }
              if (evt.type === "delta") {
                if (evt.channel === "thinking") {
                  thinking += evt.delta || "";
                  const secs = Math.max(0, Math.round((Date.now() - startedAt) / 1000));
                  ui.meta.textContent = `reasoning · ${thinking.length} chars · ${secs}s`;
                  pinBottom();
                } else {
                  content += evt.delta || ""; ui.body.textContent = content;
                  const secs = Math.max(0, Math.round((Date.now() - startedAt) / 1000));
                  ui.meta.textContent = `streaming · ${content.length} chars · ${secs}s`;
                  pinBottom();
                }
              } else if (evt.type === "error") {
                hadError = evt.error || "Streaming error";
              } else if (evt.type === "vault_unlock_required") {
                ui.meta.textContent = "vault locked — unlock to save";
                const unlocked = await promptVaultUnlock(evt.detail || "Delamain needs to save an encrypted note. Unlock the vault to continue.");
                if (!unlocked) {
                  hadError = "Vault unlock cancelled";
                  try { controller.abort(); } catch {}
                }
              } else if (evt.type === "vault_unlock_result") {
                if (evt.unlocked) ui.meta.textContent = "vault unlocked · saving…";
              } else if (evt.type === "tool_confirm_required") {
                ui.meta.textContent = "awaiting operator approval…";
                const approved = await confirmDialog({
                  title: "Confirm Delamain action",
                  message: `${evt.summary || "Delamain wants to change operator records."}${evt.detail ? `\n\n${evt.detail}` : ""}`,
                  confirmText: "APPROVE",
                });
                try {
                  await api.post("/api/assistant/confirm", { id: evt.id, approved: !!approved });
                } catch (err) {
                  toast(err.message || "Could not send confirmation", "error");
                }
              } else if (evt.type === "tool_start") {
                const secs = Math.max(0, Math.round((Date.now() - startedAt) / 1000));
                ui.meta.textContent = `running ${evt.name || "tool"} · ${secs}s`;
              } else if (evt.type === "tool") {
                toolEvents.push({ name: evt.name, result: evt.result });
                const secs = Math.max(0, Math.round((Date.now() - startedAt) / 1000));
                ui.meta.textContent = `running ${evt.name || "tool"} · ${secs}s`;
              } else if (evt.type === "image_progress") {
                const secs = Math.max(0, Math.round((Date.now() - startedAt) / 1000));
                if (!imageProgress) {
                  imageProgress = h("progress", { max: 100, value: 0, style: { width: "100%", marginTop: "8px" } });
                  ui.box.appendChild(imageProgress);
                }
                imageProgress.max = Number(evt.total) || 100;
                imageProgress.value = Number(evt.completed) || 0;
                ui.meta.textContent = `generating image · ${evt.completed || 0}/${evt.total || "?"} steps · ${secs}s`;
                pinBottom();
              } else if (evt.type === "image") {
                const path = evt.path || "";
                if (path && !generatedImages.includes(path)) generatedImages.push(path);
                ui.meta.textContent = "image received · saving…";
                pinBottom();
              } else if (evt.type === "done") {
                doneData = evt; content = evt.content || content; thinking = evt.thinking || thinking;
                if (Array.isArray(evt.tools) && evt.tools.length) toolEvents = evt.tools;
                if (Array.isArray(evt.sources)) sources = evt.sources;
                if (evt.plan) plan = true;
                for (const path of (evt.images || [])) {
                  if (path && !generatedImages.includes(path)) generatedImages.push(path);
                }
              }
            }
          }
          if (state.epoch !== epoch) return;
          if (hadError && !String(content).trim() && !generatedImages.length) throw new Error(hadError);
          try { imageProgress?.remove(); } catch {}
          const finalContent = String(content || "").trim() || (generatedImages.length ? "Generated image." : "(model returned empty content)");
          const truncNote = (doneData?.truncated || doneData?.done_reason === "length") ? " · truncated (increase Context or Max reply tokens)" : "";
          try {
            const html = renderMarkdown(finalContent);
            if (typeof html === "string") ui.body.innerHTML = html;
            else ui.body.textContent = finalContent;
          } catch { ui.body.textContent = finalContent; }
          enhanceCodeBlocks(ui.body);
          const imageNode = renderImages(generatedImages);
          if (imageNode) ui.box.appendChild(imageNode);
          ui.meta.textContent = `${nowTs()}${truncNote}`;
          state.messages.push({ role: "assistant", content: finalContent, meta: ui.meta.textContent, images: generatedImages.slice(), sources: sources.slice(), plan });
          if (state.messages.length > 200) state.messages = state.messages.slice(-160);
          ui.box.appendChild(h("div", { class: "row wrap gap-6 mt-6" },
            btn("BRANCH", { size: "sm", tone: "ghost", icon: "route", onClick: () => branchFrom(state.messages.length - 1) })));
          updateContextMeter();
          if (state.autoRead && !generatedImages.length) speakAnyText(finalContent);
          if (thinking && String(thinking).trim()) {
            const details = h("details", { class: "small", style: { marginTop: "8px" } },
              h("summary", { style: { cursor: "pointer", color: "var(--muted)" }, text: "Model thinking/reasoning" }),
              h("pre", { style: { whiteSpace: "pre-wrap", marginTop: "6px", color: "var(--muted)", fontSize: "11px", maxHeight: "240px", overflow: "auto" }, text: String(thinking).slice(0, 12000) })
            );
            ui.box.appendChild(details);
          }
          const toolNode = renderToolEvents(toolEvents);
          if (toolNode) ui.box.appendChild(toolNode);
          const statsNode = responseDetails(doneData);
          if (statsNode) ui.box.appendChild(statsNode);
          const sourcesNode = renderSources(sources);
          if (sourcesNode) ui.box.appendChild(sourcesNode);
          if (plan) ui.box.appendChild(planActions(finalContent));
          if (needsVaultUnlock(toolEvents)) {
            recoverVaultSave(toolEvents);
          }
          if (hadError) toast(`Stream warning: ${hadError}`, "warn");
          pinBottom();
        } else if (resp.status !== 404 && resp.status !== 405) {
          let detail = "";
          try { const j = await resp.json(); detail = j?.detail || j?.error || ""; } catch {}
          if (detail) throw new Error(detail);
        }
      } catch (streamErr) {
        if (streamErr?.name === "AbortError" || streamErr?.name === "TimeoutError") throw streamErr;
        if (usedStream) throw streamErr;
        console.warn("assistant stream fallback", streamErr);
      }

      if (!usedStream) {
        // Non-stream requests produce no bytes until the end, and tool rounds
        // can legitimately take several backend timeout windows. Give the
        // fallback a wider budget while the user can still cancel manually.
        stallLimit = stallMs * 4 + 30000;
        touch();
        const res = await api.post("/api/assistant/chat", payload, { signal: controller.signal });
        if (state.epoch !== epoch) return;
        const resImages = Array.isArray(res?.images) ? res.images.filter(Boolean) : [];
        const content = (res?.content || "").trim() || (resImages.length ? "Generated image." : "(model returned empty content)");
        const truncNote = (res?.truncated || res?.done_reason === "length") ? " · truncated (increase Context or Max reply tokens)" : "";
        try { pending?.remove(); } catch {}
        pending = null;
        addMsg("assistant", content, `${nowTs()}${truncNote}`, resImages, { record: true, sources: res?.sources || [], plan: !!res?.plan });
        if (state.autoRead && !resImages.length) speakAnyText(content);
        if (res?.thinking && String(res.thinking).trim()) {
          const details = h("details", { class: "small", style: { marginTop: "8px" } },
            h("summary", { style: { cursor: "pointer", color: "var(--muted)" }, text: "Model thinking/reasoning" }),
            h("pre", { style: { whiteSpace: "pre-wrap", marginTop: "6px", color: "var(--muted)", fontSize: "11px", maxHeight: "240px", overflow: "auto" }, text: String(res.thinking).slice(0, 12000) })
          );
          try { transcript.lastChild?.appendChild(details); pinBottom(); } catch {}
        }
        const toolNode = renderToolEvents(res?.tools);
        if (toolNode) { try { transcript.lastChild?.appendChild(toolNode); } catch {} }
        const statsNode = responseDetails(res);
        if (statsNode) { try { transcript.lastChild?.appendChild(statsNode); } catch {} }
        if (needsVaultUnlock(res?.tools)) {
          recoverVaultSave(res?.tools);
        }
      }
    } catch (e) {
      try { pending?.remove(); } catch {}
      if (state.epoch !== epoch) return;
      if (e?.name === "TimeoutError") {
        const msg = imageMode
          ? `No activity from Ollama for ${timeoutSec}s. Image generation is very heavy on CPU; try a smaller width/height, fewer steps, or raise Timeout in Settings.`
          : `No activity from Ollama for ${timeoutSec}s. The model may still be loading or the prompt may be too large. Raise Timeout in Settings if CPU inference is slow.`;
        try { addMsg("assistant", `**Timeout:** ${msg}`, "", [], { record: false }); } catch {}
        toast(msg, "error");
      } else if (e?.name === "AbortError" || /aborted|AbortError/i.test(String(e?.message || e || ""))) {
        addMsg("assistant", "_Request cancelled._", nowTs(), [], { record: false });
        toast("Cancelled", "warn");
      } else {
        const msg = e?.message || String(e);
        console.error("assistant chat failed", e);
        try {
          addMsg("assistant", `**Error:** ${msg}`, "", [], { record: false });
        } catch {}
        toast(msg, "error");
      }
    } finally {
      clearInterval(watchdog);
      if (pendingTicker) { clearInterval(pendingTicker); pendingTicker = null; }
      if (state.abortController === controller) state.abortController = null;
      if (state.epoch === epoch) {
        setSending(false);
        pinBottom(followBottom);
        try {
          window.dispatchEvent(new CustomEvent("darksec:assistant-update", { detail: { source: instanceId } }));
        } catch {}
      }
    }
  }

  // Restore sending UI state if a request is still in flight.
  if (state.sending) { try { setSending(true); } catch {} }
  try { restoreDraft(); updateContextMeter(); } catch {}
  setTimeout(() => { try { promptInput.focus(); } catch {} }, 80);

  return () => {
    try { window.removeEventListener("darksec:assistant-update", onUpdate); } catch {}
    stopSpeaking();
  };
}
