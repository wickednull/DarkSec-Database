import { api, download } from "./api.js";
import { store } from "./store.js";
import {
  h, append, icon, hydrateIcons, toast, modal, btn, input, field, emptyState, loading, fmt,
} from "./components.js";
import { openRecordForm } from "./records.js";
import { positionConfidence, opsecActive } from "./views/shared.js?v=opsec-1";
import { setSoundEnabled } from "./sound.js";
import { openNetworkWizard, maybeNetworkSetup } from "./network.js";

import * as dashboard from "./views/dashboard.js?v=better-3";

/* Views are loaded on first navigation. Dashboard stays eager because it is the
   landing view; loading the other 15 modules up front cost ~1 MB of JS before
   the first screen appeared on low-power hardware. */
const lazyView = (loader) => {
  let promise = null;
  return () => {
    if (!promise) {
      promise = loader().catch((err) => {
        promise = null;
        throw err;
      });
    }
    return promise;
  };
};

const ROUTES = {
  dashboard: { title: "Situation Report", group: "COMMAND", icon: "dashboard", view: dashboard },
  map: { title: "Map & Terrain", group: "COMMAND", icon: "map", load: lazyView(() => import("./views/map.js?v=map-fix-7")) },
  intel: { title: "Global Threat & Live Intel", group: "COMMAND", icon: "warning", load: lazyView(() => import("./views/intel.js?v=better-14")) },
  assistant: { title: "Delamain (Local AI)", group: "COMMAND", icon: "cpu", load: lazyView(() => import("./views/assistant.js?v=better-22")) },
  library: { title: "Document Library", group: "COMMAND", icon: "library", load: lazyView(() => import("./views/library.js?v=better-1")) },
  manual: { title: "Field Manual", group: "COMMAND", icon: "book", load: lazyView(() => import("./views/manual.js")) },
  nav: { title: "Navigation", group: "OPERATIONS", icon: "compass", load: lazyView(() => import("./views/nav.js?v=opsec-1")) },
  comms: { title: "Communications", group: "OPERATIONS", icon: "radio", load: lazyView(() => import("./views/comms.js?v=comms-1")) },
  sdr: { title: "SDR / Spectrum", group: "OPERATIONS", icon: "antenna", load: lazyView(() => import("./views/sdr.js?v=sdr-8")) },
  medical: { title: "Field Medicine", group: "OPERATIONS", icon: "medical", load: lazyView(() => import("./views/medical.js")) },
  supply: { title: "Water / Food / Power", group: "OPERATIONS", icon: "drop", load: lazyView(() => import("./views/supply.js?v=better-5")) },
  cbrn: { title: "CBRN", group: "OPERATIONS", icon: "radiation", load: lazyView(() => import("./views/cbrn.js?v=opsec-1")) },
  security: { title: "Security & Vault", group: "OPERATIONS", icon: "shield", load: lazyView(() => import("./views/security.js?v=opsec-1")) },
  logistics: { title: "Logistics", group: "OPERATIONS", icon: "box", load: lazyView(() => import("./views/logistics.js")) },
  weather: { title: "Weather & Environment", group: "OPERATIONS", icon: "cloud", load: lazyView(() => import("./views/weather.js?v=opsec-1")) },
  settings: { title: "System Settings", group: "SYSTEM", icon: "settings", load: lazyView(() => import("./views/settings.js?v=cache-fix-8")) },
};

const NAV_ORDER = [
  ["COMMAND", ["dashboard", "map", "intel", "assistant", "library", "manual"]],
  ["OPERATIONS", ["nav", "comms", "sdr", "medical", "supply", "cbrn", "security", "logistics", "weather"]],
  ["SYSTEM", ["settings"]],
];

let cleanupCurrent = null;
let routeSeq = 0;
let clockTimer = null;
let statusTimer = null;
let syncTimer = null;
let tileJobsTimer = null;
let tileJobStates = null;
let phoneWatchTimer = null;
let phoneLastFixAt = "";
let syncLastSuccess = null;
let paletteOpen = false;
let palettePreviousFocus = null;

function restorePaletteFocus() {
  const el = palettePreviousFocus;
  palettePreviousFocus = null;
  if (el && typeof el.focus === "function" && el.isConnected) {
    try { el.focus(); } catch {}
  }
}

function registerPWA() {
  if (!("serviceWorker" in navigator)) return;
  // Root-scoped worker makes the app installable as a PWA; it caches nothing.
  navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch(() => {});
}
let coordTimer = null;
let netDown = false;
let lastStatus = null;
let schemaWarned = false;

/* ------------------------------------------------------------------ boot */

async function boot() {
  const bootEl = document.getElementById("boot");
  try {
    await store.loadStatus();
    lastStatus = store.state.status;
  } catch (err) {
    showBootError(err);
    return;
  }
  hydrateIcons(document);
  buildNavigation();
  bindChrome();
  applyAppearance();
  updateStatusUI(lastStatus);
  updateBadges(lastStatus);
  warnSchema(lastStatus);
  registerPWA();
  document.getElementById("app").hidden = false;
  try {
    if (localStorage.getItem("darksec.nav.collapsed") === "1") {
      document.getElementById("app")?.classList.add("nav-collapsed");
      const m = document.getElementById("menuBtn");
      if (m) { m.setAttribute("aria-expanded", "false"); m.setAttribute("aria-label", "Expand navigation"); }
    }
  } catch {}
  bootEl.classList.add("done");
  setTimeout(() => bootEl.remove(), 600);
  try {
    const schemeQuery = window.matchMedia("(prefers-color-scheme: light)");
    if (schemeQuery.addEventListener) schemeQuery.addEventListener("change", () => applyAppearance());
  } catch {}
  window.addEventListener("hashchange", route);
  route();
  startClock();
  setTimeout(maybeNetworkSetup, 1200);
  refreshGrid();
  pollSync();
  syncTimer = setInterval(() => {
    if (!document.hidden) pollSync();
  }, 15_000);
  tileJobsTimer = setInterval(() => {
    if (!document.hidden) pollTileJobs();
  }, 8_000);
  pollTileJobs();
  // Phone GPS auto-accepts on the backend; this keeps the visible position and
  // status bar current while the operator works in any other view.
  phoneWatchTimer = setInterval(() => {
    if (!document.hidden) pollPhoneGps();
  }, 4_000);
  pollPhoneGps();
  statusTimer = setInterval(async () => {
    if (document.hidden) return;
    try {
      const status = await store.loadStatus();
      lastStatus = status;
      netDown = false;
      updateStatusUI(status);
      updateBadges(status);
      touchNet();
    } catch (err) {
      netDown = true;
      touchNet();
      if (err.status === 401) authLost();
    }
  }, 30_000);
  let lastOpsec = !!store.settings?.opsec_mode;
  store.subscribe((state, type) => {
    if (type === "settings") {
      applyAppearance();
      refreshGrid();
      const nowOpsec = !!state.settings?.opsec_mode;
      if (nowOpsec !== lastOpsec) {
        lastOpsec = nowOpsec;
        if (nowOpsec) {
          // Sensitive content may be open in a modal or the command palette.
          try { document.getElementById("modalRoot")?.replaceChildren(); } catch {}
          closePalette();
        }
        // Re-render the current view so OPSEC masking applies immediately.
        setTimeout(() => { route().catch(() => {}); }, 0);
      }
    }
    if (type === "status" && state.status) {
      lastStatus = state.status;
      updateStatusUI(state.status);
      refreshGrid();
    }
  });
}

function warnSchema(status) {
  const schema = status?.db_schema;
  if (!schema || schema.ok !== false || schemaWarned) return;
  schemaWarned = true;
  const bits = [];
  if (schema.missing_tables?.length) bits.push(`missing tables: ${schema.missing_tables.join(", ")}`);
  if (schema.missing_columns && Object.keys(schema.missing_columns).length) {
    bits.push(`missing columns: ${Object.entries(schema.missing_columns)
      .map(([table, cols]) => `${table}.${cols.join("/")}`).join(", ")}`);
  }
  if (schema.missing_indexes?.length) bits.push(`missing indexes: ${schema.missing_indexes.join(", ")}`);
  if (schema.warnings?.length) bits.push(...schema.warnings.slice(0, 3));
  toast(`Database schema is incomplete — ${bits.join("; ") || "see Settings → System"}. ` +
    "Run ./install.sh (or restart NightWatch) before relying on new records.", "error", 15000);
}

function showBootError(err) {
  const bootEl = document.getElementById("boot");
  if (!bootEl) return;
  bootEl.replaceChildren();
  bootEl.classList.add("boot-error-wrap");
  const box = h("div", { class: "boot-error" });
  box.appendChild(h("div", { class: "boot-mark", text: "NW" }));
  box.appendChild(h("div", { class: "boot-text", text: "NIGHTWATCH" }));
  box.appendChild(h("div", { class: "boot-motto" },
    "Preserving the code of humanity",
    h("br"),
    h("span", { text: "before the system wipes it clean." })));
  const msg = err.status === 401
    ? "AUTHENTICATION REQUIRED — launch the console from the NightWatch application so a local session token is issued."
    : (err.message || "The local field console failed to start.");
  box.appendChild(h("div", { class: "boot-error", text: msg }));
  if (err.status !== 401) {
    box.appendChild(h("div", { class: "tiny muted mt-10", text: "Start the backend with: python3 -m darksec --port 8765" }));
  }
  box.appendChild(h("div", { class: "tiny muted mt-10", text: "If this is a fresh session, relaunch NightWatch and try again." }));
  bootEl.appendChild(box);
}

/* --------------------------------------------------------------- chrome */

function buildNavigation() {
  for (const [group, ids] of NAV_ORDER) {
    const target = group === "COMMAND" ? document.getElementById("navPrimary")
      : group === "OPERATIONS" ? document.getElementById("navOps")
      : document.getElementById("navSystem");
    if (!target) continue;
    for (const id of ids) {
      const route = ROUTES[id];
      const link = h("a", { href: `#/${id}`, dataset: { nav: id }, title: route.title });
      link.appendChild(icon(route.icon));
      link.appendChild(h("span", { class: "nav-text", text: route.title }));
      link.appendChild(h("span", { class: "nav-badge", dataset: { badge: id }, text: "" }));
      target.appendChild(link);
    }
  }
}

function updateBadges(status = lastStatus) {
  if (!status) return;
  const counts = status.counts || {};
  const set = (id, value) => {
    const el = document.querySelector(`[data-badge="${id}"]`);
    if (!el) return;
    el.textContent = value ? String(value) : "";
    el.style.display = value ? "inline-block" : "none";
  };
  set("logistics", counts.tasks_open);
  set("medical", counts.patients);
  set("security", counts.incidents_open);
  set("sdr", counts.recordings);
  set("dashboard", status.feeds?.critical_count);
}

function bindChrome() {
  const menu = document.getElementById("menuBtn");
  const sidebar = document.getElementById("sidebar");
  const scrim = document.getElementById("sidebarScrim");
  if (menu) menu.addEventListener("click", () => {
    const mobile = window.matchMedia("(max-width: 860px)").matches;
    if (mobile) {
      sidebar.classList.toggle("open");
      scrim.classList.toggle("open", sidebar.classList.contains("open"));
      menu.setAttribute("aria-expanded", sidebar.classList.contains("open") ? "true" : "false");
      return;
    }
    const app = document.getElementById("app");
    const collapsed = app.classList.toggle("nav-collapsed");
    try { localStorage.setItem("darksec.nav.collapsed", collapsed ? "1" : "0"); } catch {}
    menu.setAttribute("aria-expanded", collapsed ? "false" : "true");
    menu.setAttribute("aria-label", collapsed ? "Expand navigation" : "Collapse navigation");
  });
  if (scrim) scrim.addEventListener("click", () => {
    sidebar.classList.remove("open");
    scrim.classList.remove("open");
  });
  document.querySelectorAll(".nav a").forEach((a) => a.addEventListener("click", () => {
    sidebar.classList.remove("open");
    scrim.classList.remove("open");
  }));

  const assistantBtn = document.getElementById("assistantBtn");
  if (assistantBtn) assistantBtn.addEventListener("click", () => { location.hash = "#/assistant"; closeSidebar(); });
  const searchBtn = document.getElementById("searchBtn");
  if (searchBtn) searchBtn.addEventListener("click", () => openPalette({ search: true }));

  const opsecToggle = document.getElementById("opsecToggle");
  if (opsecToggle) opsecToggle.addEventListener("click", () => toggleOpsec(!store.state.opsec));

  const vaultPill = document.getElementById("vaultPill");
  if (vaultPill) vaultPill.addEventListener("click", () => { location.hash = "#/security?tab=vault"; });

  const themeBtn = document.getElementById("themeBtn");
  if (themeBtn) themeBtn.addEventListener("click", async () => {
    const next = document.documentElement.dataset.scheme === "light" ? "dark" : "light";
    try { await store.saveSettings({ theme_mode: next }); }
    catch (err) { toast(err.message || "Could not change background", "error"); }
  });

  const defconPill = document.getElementById("defconPill");
  if (defconPill) defconPill.addEventListener("click", () => { location.hash = "#/intel"; });

  const netPill = document.getElementById("netPill");
  if (netPill) {
    netPill.style.cursor = "pointer";
    netPill.title = "Network setup (Wi-Fi / Ethernet)";
    netPill.addEventListener("click", () => openNetworkWizard());
  }

  document.addEventListener("keydown", (e) => {
    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.key.toLowerCase() === "k") {
      e.preventDefault();
      openPalette();
    } else if (e.key === "Escape") {
      closeSidebar();
      closePalette();
    } else if (mod && e.shiftKey && e.key.toLowerCase() === "d" && !isTyping(e.target)) {
      e.preventDefault();
      openDownloadsPopup();
    } else if (e.key === "/" && !isTyping(e.target)) {
      e.preventDefault();
      openPalette({ search: true });
    } else if (e.key === "?" && !isTyping(e.target)) {
      e.preventDefault();
      openShortcutHelp();
    }
  });
  window.addEventListener("online", () => { pollSync(); toast("Network online — automatic sync resumes"); });
  window.addEventListener("offline", () => { netDown = false; touchNet(); toast("Network offline — cached data remains available", "warn"); });
  window.addEventListener("darksec:auth", authLost);
  window.addEventListener("darksec:vault-unlocked", async () => {
    try {
      lastStatus = await store.loadStatus();
      updateStatusUI(lastStatus);
      updateBadges(lastStatus);
    } catch {}
  });
  window.addEventListener("beforeunload", () => { if (cleanupCurrent) try { cleanupCurrent(); } catch {} });
}

function isTyping(el) {
  if (!el) return false;
  return ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName) || el.isContentEditable;
}

function closeSidebar() {
  const sidebar = document.getElementById("sidebar");
  const scrim = document.getElementById("sidebarScrim");
  const menu = document.getElementById("menuBtn");
  sidebar?.classList.remove("open");
  scrim?.classList.remove("open");
  menu?.setAttribute("aria-expanded", "false");
}

const LIGHT_THEMES = new Set(["daylight", "paper", "solarized", "contrast-light",
  "cloud", "sand", "mint", "blueprint", "lavender"]);

function applyAppearance() {
  const s = store.settings || {};
  const mode = s.theme_mode || "dark";
  let systemLight = false;
  try { systemLight = window.matchMedia("(prefers-color-scheme: light)").matches; } catch {}
  const resolved = mode === "system" ? (systemLight ? "light" : "dark") : (mode === "light" ? "light" : "dark");
  const theme = resolved === "light"
    ? (s.light_theme || "daylight")
    : (s.dark_theme || s.theme || "nightwatch");
  const scheme = LIGHT_THEMES.has(theme) ? "light" : "dark";
  document.documentElement.dataset.theme = theme;
  document.documentElement.dataset.scheme = scheme;
  document.documentElement.dataset.accent = s.accent || "green";
  const scale = Math.max(0.8, Math.min(1.5, Number(s.font_scale) || 1));
  if (window.darksecDesktop?.setZoom) {
    try { window.darksecDesktop.setZoom(scale); }
    catch { document.body.style.zoom = String(scale); }
  } else {
    document.body.style.zoom = String(scale);
  }
  document.body.classList.toggle("no-scan", !s.scanlines);
  document.body.classList.toggle("opsec", !!s.opsec_mode);
  setSoundEnabled(!!s.sound);
  const opsecToggle = document.getElementById("opsecToggle");
  if (opsecToggle) opsecToggle.setAttribute("aria-checked", s.opsec_mode ? "true" : "false");
  const scan = document.getElementById("scanlines");
  if (scan) scan.style.display = s.scanlines ? "" : "none";
  const themeIcon = document.getElementById("themeIcon");
  if (themeIcon) themeIcon.replaceChildren(icon(scheme === "light" ? "moon" : "sun"));
  const themeBtn = document.getElementById("themeBtn");
  if (themeBtn) {
    const label = scheme === "light" ? "Switch to dark background" : "Switch to light background";
    themeBtn.title = label;
    themeBtn.setAttribute("aria-label", label);
  }
}

async function toggleOpsec(value) {
  try {
    await store.saveSettings({ opsec_mode: !!value });
    toasts();
    toast(value ? "OPSEC blackout engaged — sensitive fields blurred" : "OPSEC blackout off", value ? "warn" : "");
    updateStatusUI(store.state.status || lastStatus);
  } catch (err) {
    toast(err.message || "Could not change OPSEC mode", "error");
  }
}

function toasts() {}

let clockZoneCache = { tz: null, zone: "" };

function settingTimeZone() {
  const tz = String(store.settings?.timezone || "auto").trim() || "auto";
  if (clockZoneCache.tz === tz) return clockZoneCache.zone;
  let zone = "";
  if (tz !== "auto") {
    try {
      new Intl.DateTimeFormat(undefined, { timeZone: tz });
      zone = tz;
    } catch {
      zone = ""; // invalid IANA name: use the system zone
    }
  }
  clockZoneCache = { tz, zone };
  return zone;
}

function startClock() {
  const local = document.getElementById("clockLocal");
  const utc = document.getElementById("clockUtc");
  const tick = () => {
    const now = new Date();
    const zone = settingTimeZone();
    if (local) {
      local.textContent = now.toLocaleTimeString(undefined, {
        hour12: false, ...(zone ? { timeZone: zone } : {}),
      });
      if (local.parentElement) {
        local.parentElement.title = zone ? `${zone} / UTC` : "Local / UTC";
      }
    }
    if (utc) utc.textContent = `UTC ${String(now.getUTCHours()).padStart(2, "0")}:${String(now.getUTCMinutes()).padStart(2, "0")}`;
    const epoch = document.getElementById("sbCoords");
    if (epoch) {
      const e = store.settings?.epoch;
      if (e) {
        const target = new Date(e);
        if (!Number.isNaN(target.getTime())) {
          const delta = Math.floor((Date.now() - target.getTime()) / 1000);
          const sign = delta >= 0 ? "H+" : "H-";
          const abs = Math.abs(delta);
          const d = Math.floor(abs / 86400), hh = Math.floor((abs % 86400) / 3600), mm = Math.floor((abs % 3600) / 60);
          epoch.textContent = `${sign}${d}d ${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
          return;
        }
      }
      if (lastStatus) epoch.textContent = store.settings?.opsec_mode
        ? "OP//MASKED"
        : `${Number(store.settings.lat).toFixed(4)}, ${Number(store.settings.lon).toFixed(4)}`;
    }
  };
  tick();
  clockTimer = setInterval(tick, 1000);
}

function updateStatusUI(status) {
  if (!status) return;
  const s = status.settings || store.state.settings || {};
  const system = status.system || {};
  const readiness = status.readiness || {};

  const led = document.getElementById("sbLed");
  const sbStatus = document.getElementById("sbStatus");
  const activeTrips = status.trip_alerts || [];
  const tripAlert = activeTrips.find((trip) => trip.alert === "RETURN OVERDUE")
    || activeTrips.find((trip) => trip.alert === "CHECK-IN OVERDUE");
  const tripLed = tripAlert?.alert === "RETURN OVERDUE" ? "bad" : "warn";
  if (sbStatus) {
    sbStatus.textContent = tripAlert
      ? (tripAlert.alert === "RETURN OVERDUE" ? "TRIP RETURN OVERDUE" : "TRIP CHECK-IN OVERDUE")
      : readiness.band ? `SYSTEM ${readiness.band}` : "SYSTEM NOMINAL";
    sbStatus.title = tripAlert
      ? `${tripAlert.name} · ${tripAlert.alert} · off-site contacts are not notified by this app`
      : activeTrips.length ? `Active trip: ${activeTrips[0].name} · ${activeTrips[0].alert}` : "";
  }
  if (led) led.className = `led ${tripAlert ? tripLed : readiness.score === null || readiness.score >= 60 ? "ok" : readiness.score >= 40 ? "warn" : "bad"}`;

  const cpu = document.getElementById("sbCpu"); if (cpu) cpu.textContent = system.load_1m ?? "—";
  const mem = document.getElementById("sbMem"); if (mem) mem.textContent = system.memory_pct ?? "—";
  const disk = document.getElementById("sbDisk"); if (disk) disk.textContent = system.disk_pct ?? "—";
  const ready = document.getElementById("sbReadiness");
  if (ready) ready.textContent = `READINESS ${readiness.score ?? "—"} // ${readiness.band || "NO DATA"}`;

  const defcon = readiness.defcon || {};
  const defconStale = !!defcon.stale || !!defcon.error;
  const defconPill = document.getElementById("defconPill");
  const defconValue = document.getElementById("defconValue");
  const defconCode = document.getElementById("defconCode");
  if (defconValue) defconValue.textContent = defcon.level != null ? String(defcon.level) : "—";
  if (defconCode) {
    defconCode.textContent = defcon.level != null && defcon.codename
      ? ` · ${defcon.codename}${defconStale ? " · STALE" : ""}`
      : (defconStale && defcon.level != null ? " · STALE" : "");
  }
  if (defconPill) {
    const tone = defcon.level == null ? "" : defcon.level <= 2 ? "bad" : defcon.level === 3 ? "warn" : "ok";
    defconPill.className = `top-pill defcon-pill ${tone}${defconStale ? " stale" : ""}`.trim();
    const updated = defcon.updated ? ` Data updated ${new Date(defcon.updated).toLocaleString()}.` : "";
    const changed = defcon.changed ? ` Estimate last changed ${defcon.changed}.` : "";
    const checked = defcon.fetched_at ? ` Last checked ${fmt.ago(defcon.fetched_at)}.` : "";
    const problem = defconStale
      ? ` STALE — showing the last value this console received${defcon.error ? ` (${defcon.error})` : ""}.`
      : "";
    defconPill.title = defcon.level != null
      ? `DEFCON ${defcon.level}${defcon.codename ? ` (${defcon.codename})` : ""} — ${defcon.readiness || "OSINT estimate"}${defcon.driver ? ` · ${defcon.driver}` : ""}.${changed}${updated}${checked}${problem} Source: defconlevel.com`
      : `DEFCON estimate unavailable.${problem || ""} Source: defconlevel.com`;
  }

  const vault = status.vault || {};
  const vaultText = document.getElementById("vaultText");
  const vaultPill = document.getElementById("vaultPill");
  if (vaultText) vaultText.textContent = vault.unlocked ? "VAULT OPEN" : vault.configured ? "VAULT LOCKED" : "NO VAULT";
  if (vaultPill) vaultPill.classList.toggle("unlocked", !!vault.unlocked);

  const grid = document.getElementById("gridValue");
  if (grid) grid.textContent = s.opsec_mode ? "OP//MASKED" : (grid.dataset.value || "----");

  if (status.sync) {
    store.state.sync = { ...(store.state.sync || {}), ...status.sync };
    store.state.online = status.online !== false;
  }

  applyAppearance();
  touchNet();
}

function touchNet() {
  const sync = store.state.sync || lastStatus?.sync;
  if (sync) {
    updateSyncPill(sync);
    return;
  }
  const pill = document.getElementById("netPill");
  const led = document.getElementById("netLed");
  const text = document.getElementById("netText");
  const online = navigator.onLine && !netDown;
  if (pill) pill.classList.toggle("online", online);
  if (led) led.className = `led ${online ? "ok" : "bad"}`;
  if (text) text.textContent = netDown ? "LINK DOWN" : online ? "ONLINE" : "OFFLINE";
}

/* ----------------------------------------------------------- live sync */

async function pollSync() {
  try {
    const sync = await api.get("/api/sync/status");
    netDown = false;
    store.state.sync = sync;
    store.state.online = !!sync.online;
    updateSyncPill(sync);
    if (sync.last_success) {
      if (syncLastSuccess && sync.last_success !== syncLastSuccess) {
        window.dispatchEvent(new CustomEvent("darksec:sync", { detail: sync }));
      }
      syncLastSuccess = sync.last_success;
    }
  } catch (err) {
    netDown = true;
    updateSyncPill(store.state.sync || null);
    if (err.status === 401) authLost();
  }
}

function updateSyncPill(sync) {
  const pill = document.getElementById("netPill");
  const led = document.getElementById("netLed");
  const text = document.getElementById("netText");
  if (!text) return;
  const s = sync || {};
  const online = netDown ? false : s.online !== false && navigator.onLine;
  let label, tone;
  if (netDown) {
    label = "LINK DOWN"; tone = "bad";
  } else if (s.opsec) {
    label = "LINK PAUSED"; tone = "warn";
  } else if (!online) {
    label = "OFFLINE"; tone = "bad";
  } else if (s.running) {
    label = "SYNCING"; tone = "warn";
  } else if (s.enabled === false) {
    label = "SYNC OFF"; tone = "warn";
  } else if (s.last_success) {
    label = `LIVE ${fmt.ago(s.last_success).replace(" ago", "")}`; tone = "ok";
  } else {
    label = "ONLINE"; tone = "ok";
  }
  if (pill) {
    pill.classList.toggle("online", tone === "ok");
    pill.classList.toggle("syncing", !!s.running);
  }
  if (led) led.className = `led ${tone}`;
  text.textContent = label;
  if (pill) {
    const feedBit = s.feed_total ? ` · feeds ${s.feed_ok ?? "?"}/${s.feed_total}` : "";
    const reason = s.opsec ? "OPSEC pause" : s.enabled === false ? "auto-sync off" : (s.reason || (online ? "idle" : "offline"));
    pill.title = `Link ${online ? "online" : "offline"} · ${reason}${feedBit} · last refresh ${fmt.ago(s.last_success)} · click to sync now`;
  }
}

function updateGpsStatus(settings = {}) {
  const chip = document.getElementById("sbGps");
  if (!chip) return;
  chip.classList.remove("gps-warn", "gps-danger");
  if (opsecActive(settings)) {
    chip.textContent = "GPS MASKED";
    chip.title = "Position source, age and accuracy are masked by OPSEC mode.";
    return;
  }
  const source = String(settings.position_source || "unverified").toLowerCase();
  const info = positionConfidence(settings);
  const accuracy = settings.position_accuracy_m == null ? NaN : Number(settings.position_accuracy_m);
  if (source === "phone" || source === "gpsd") {
    const label = source === "phone" ? "PHONE" : "RCVR";
    const fixAt = Date.parse(settings.position_fix_at || settings.position_updated_at || "");
    const acceptedAt = Date.parse(settings.position_accepted_at || "");
    const accepted = Number.isFinite(acceptedAt) && acceptedAt >= fixAt;
    const ageAt = accepted ? acceptedAt : fixAt;
    const accuracyText = Number.isFinite(accuracy) ? ` ±${fmt.num(accuracy, 1)}m` : "";
    chip.textContent = accepted
      ? `GPS ${label} CONFIRMED${accuracyText} · ${fmt.ago(ageAt)}`
      : `GPS ${label}${accuracyText} · ${fmt.ago(ageAt)}`;
  } else if (source === "manual") {
    chip.textContent = "GPS MANUAL REF";
  } else if (source === "geocoded") {
    chip.textContent = "GPS GEOCODED";
  } else {
    chip.textContent = "GPS UNVERIFIED";
  }
  if (info.tone === "warn") chip.classList.add("gps-warn");
  else if (info.tone === "danger") chip.classList.add("gps-danger");
  chip.title = info.text;
}

async function refreshGrid() {
  clearTimeout(coordTimer);
  const s = store.settings || {};
  updateGpsStatus(s);
  const lat = Number(s.lat), lon = Number(s.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
  coordTimer = setTimeout(async () => {
    try {
      const c = await api.get(`/api/nav/coords?lat=${lat}&lon=${lon}`);
      const grid = document.getElementById("gridValue");
      if (grid) {
        grid.dataset.value = s.grid_format === "utm" ? c.utm : s.grid_format === "dd" ? c.dd : c.mgrs;
        grid.textContent = s.opsec_mode ? "OP//MASKED" : grid.dataset.value;
        grid.parentElement.title = s.opsec_mode
          ? "Coordinates masked by OPSEC mode"
          : `${c.dd} // ${c.utm} // ${c.mgrs} · ${positionConfidence(s).text}`;
      }
      const sb = document.getElementById("sbCoords");
      if (sb && !s.epoch) sb.textContent = s.opsec_mode ? "OP//MASKED" : `${lat.toFixed(4)}, ${lon.toFixed(4)}`;
    } catch {}
  }, 200);
}

function authLost() {
  const m = modal({
    title: "Session authentication lost",
    narrow: true,
    body: h("div", { class: "col" },
      h("p", { class: "small", text: "The local console token is no longer valid. Relaunch NIGHTWATCH to issue a new localhost session." }),
      h("div", { class: "callout danger small", text: "No data has been lost. The backend binds to 127.0.0.1 and requires a per-launch token." })),
    actions: [btn("RELOAD", { tone: "primary", onClick: () => location.reload() })],
  });
  return m;
}

/* ---------------------------------------------------------------- router */

function parseRoute() {
  const raw = location.hash.replace(/^#\/?/, "") || "dashboard";
  const [id0, qs] = raw.split("?");
  let id = id0;
  const params = {};
  if (qs) for (const [k, v] of new URLSearchParams(qs)) params[k] = v;
  if (id === "mapgl") { id = "map"; if (!params.renderer) params.renderer = "gl"; }
  return { id: ROUTES[id] ? id : "dashboard", params };
}

async function route() {
  const { id, params } = parseRoute();
  const routeDef = ROUTES[id];
  const view = document.getElementById("view");
  if (!view) return;
  const seq = ++routeSeq;
  if (cleanupCurrent) {
    try { cleanupCurrent(); } catch (err) { console.error(err); }
    cleanupCurrent = null;
  }
  view.replaceChildren();
  store.setView(id);
  document.title = `NIGHTWATCH // ${routeDef.title}`;
  document.querySelectorAll(".nav a").forEach((a) => {
    const isActive = a.dataset.nav === id;
    a.classList.toggle("active", isActive);
    if (isActive) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  });
  closeSidebar();
  const shell = h("div", { class: "view" });
  view.appendChild(shell);
  try {
    let viewModule = routeDef.view;
    if (!viewModule) {
      shell.replaceChildren(loading(`LOADING ${routeDef.title.toUpperCase()}`));
      viewModule = routeDef.view = await routeDef.load();
      if (seq !== routeSeq) return;
      shell.replaceChildren();
    }
    const result = await viewModule.render(shell, params);
    if (seq !== routeSeq) return;
    if (typeof result === "function") cleanupCurrent = result;
    else if (result && typeof result.cleanup === "function") cleanupCurrent = result.cleanup;
  } catch (err) {
    if (seq !== routeSeq) return;
    console.error(err);
    shell.replaceChildren(
      h("div", { class: "view-head" }, h("div", {}, h("h1", { text: routeDef.title }))),
      h("div", { class: "panel" }, h("div", { class: "panel-body" },
        h("div", { class: "callout danger", text: err.message || "This module failed to load." }),
        h("div", { class: "row mt-10" }, btn("RETRY", { tone: "primary", onClick: () => route() })))),
    );
  }
  requestAnimationFrame(() => {
    const main = document.getElementById("view");
    if (main) try { main.focus({ preventScroll: true }); } catch {}
  });
  view.focus({ preventScroll: true });
  view.scrollTop = 0;
  window.scrollTo(0, 0);
}

/* --------------------------------------------------------------- palette */

async function openDownloadsPopup() {
  try {
    const mod = await import("./views/downloads.js?v=1");
    await mod.openDownloadsPopup();
  } catch (err) {
    toast(err.message || "Could not open active downloads", "error");
  }
}

function openShortcutHelp() {
  const rows = [
    ["Ctrl / ⌘ + K", "Open the command palette"],
    ["/", "Search records, documents, references, frequencies"],
    ["?", "Show this shortcut list"],
    ["Esc", "Close the palette, dialog or sidebar"],
    ["Ctrl / ⌘ + Shift + D", "Show active tile downloads"],
    ["F", "Toggle fullscreen (Map view)"],
  ];
  let m = null;
  const body = h("div", { class: "shortcut-list" },
    ...rows.map(([keys, what]) => h("div", { class: "shortcut-row" },
      h("kbd", { text: keys }),
      h("div", { class: "small", text: what }))),
    h("div", { class: "tiny muted mt-10", text: "Shortcuts are ignored while typing in a field." }));
  m = modal({
    title: "Keyboard shortcuts",
    sub: "Local console",
    narrow: true,
    body,
    actions: [btn("CLOSE", { tone: "primary", onClick: () => m?.close() })],
  });
}

function commandList() {
  const commands = [];
  for (const [id, r] of Object.entries(ROUTES)) {
    commands.push({ type: "VIEW", title: r.title, subtitle: r.group, icon: r.icon, run: () => { location.hash = `#/${id}`; } });
  }
  commands.push(
    { type: "ACTION", title: "Search database", subtitle: "Records, documents, references, frequencies", icon: "search", run: () => openPalette({ search: true }) },
    { type: "ACTION", title: "Open Delamain", subtitle: "Local AI assistant (Ollama)", icon: "cpu", run: () => { location.hash = "#/assistant"; } },
    { type: "ACTION", title: "Active downloads", subtitle: "Tile-cache progress and controls", icon: "download", run: openDownloadsPopup },
    { type: "ACTION", title: "Source health", subtitle: "Feed freshness and DEFCON cache", icon: "wifi", run: () => { location.hash = "#/settings?section=intel"; } },
    { type: "ACTION", title: "Offline map settings", subtitle: "Tile sources, MBTiles and labels", icon: "map", run: () => { location.hash = "#/settings?section=maps"; } },
    { type: "ACTION", title: "Radio & transmit settings", subtitle: "SDR gain and TX interlock", icon: "radio", run: () => { location.hash = "#/settings?section=radio"; } },
    { type: "ACTION", title: "New log entry", subtitle: "Record an observation", icon: "note", run: () => openRecordForm({ table: "log_entries" }) },
    { type: "ACTION", title: "New task", subtitle: "Add to mission list", icon: "check", run: () => openRecordForm({ table: "tasks" }) },
    { type: "ACTION", title: "New waypoint", subtitle: "Drop a coordinate", icon: "pin", run: () => openRecordForm({ table: "waypoints", defaults: currentPosition() }) },
    { type: "ACTION", title: "Print situation report", subtitle: "SITREP to paper", icon: "print", run: printBrief },
    { type: "ACTION", title: "Backup operator data", subtitle: "Local JSON snapshot", icon: "save", run: backupData },
    { type: "ACTION", title: "Refresh intelligence feeds", subtitle: "Requires network", icon: "refresh", run: refreshFeeds },
    { type: "ACTION", title: "Lock encrypted vault", subtitle: "Clear keys from memory", icon: "lock", run: lockVault },
    { type: "ACTION", title: "Toggle OPSEC blackout", subtitle: "Mask sensitive fields", icon: "eye", run: () => toggleOpsec(!store.state.opsec) },
    { type: "ACTION", title: "Toggle scanlines", subtitle: "Display effect", icon: "terminal", run: toggleScanlines },
    { type: "ACTION", title: "Keyboard shortcuts", subtitle: "Every shortcut in the console", icon: "terminal", run: openShortcutHelp },
  );
  return commands;
}

function currentPosition() {
  const s = store.settings || {};
  return { lat: s.lat, lon: s.lon, ele: s.elevation_m };
}

async function backupData() {
  try {
    const out = await api.post("/api/logistics/backup", {});
    toast(`Backup written: ${out.file}`);
  } catch (err) { toast(err.message || "Backup failed", "error"); }
}

async function pollTileJobs() {
  // The Map view polls the full job list while it is open; every other screen
  // uses this tiny summary so a six-hour pack can finish with a toast instead
  // of ending silently in the background.
  let out;
  try {
    out = await api.get("/api/map/cache/jobs?summary=1");
  } catch { return; }
  const jobs = Array.isArray(out?.jobs) ? out.jobs : [];
  if (tileJobStates === null) {
    tileJobStates = new Map(jobs.map((job) => [job.id, job.state]));
    return;
  }
  const onMap = location.hash.startsWith("#/map");
  for (const job of jobs) {
    const prev = tileJobStates.get(job.id);
    tileJobStates.set(job.id, job.state);
    if (!prev || prev === job.state || prev !== "running" || job.label === "auto") continue;
    if (onMap) continue; // the Downloads panel is already showing it live
    if (job.state === "done") {
      toast(`Offline pack finished — ${Number(job.downloaded || 0).toLocaleString()} new tiles`,
        "success", 7000);
    } else if (job.state === "error" || job.state === "blocked") {
      toast(`Offline pack stopped: ${job.error || job.state}`, "error", 9000);
    } else if (job.state === "paused") {
      toast(`Offline pack paused: ${job.error || "waiting for a connection"}`, "warn", 8000);
    }
  }
  if (tileJobStates.size > 80) {
    const keep = new Set(jobs.map((job) => job.id));
    for (const id of tileJobStates.keys()) if (!keep.has(id)) tileJobStates.delete(id);
  }
}

async function pollPhoneGps() {
  if (store.state.opsec || store.settings?.opsec_mode) return;
  let status;
  try {
    status = await api.get("/api/phone-gps/status");
  } catch { return; }
  if (!status || !["waiting", "receiving", "starting"].includes(status.state)) return;
  const fix = status.latest_fix;
  if (!fix || !fix.accepted || !fix.received_at || fix.received_at === phoneLastFixAt) return;
  phoneLastFixAt = fix.received_at;
  try {
    const next = await store.loadStatus();
    lastStatus = next;
    updateStatusUI(next);
    updateBadges(next);
  } catch { /* the 15 s status poll will catch up */ }
}

async function refreshFeeds() {
  toast("Refreshing public feeds — this may take a few seconds", "warn");
  try {
    const out = await api.post("/api/feeds/refresh", {});
    const ok = (out.results || []).filter((r) => r.status === "OK").length;
    toast(`Feeds refreshed: ${ok}/${(out.results || []).length} OK`);
    await pollSync();
    if (["dashboard", "weather", "intel", "cbrn"].includes(store.state.view)) route();
  } catch (err) { toast(err.message || "Feed refresh failed", "error"); }
}

async function lockVault() {
  try {
    await api.post("/api/vault/lock", {});
    toast("Vault locked");
    if (lastStatus?.vault) lastStatus.vault.unlocked = false;
    updateStatusUI(lastStatus);
    if (store.state.view === "security") route();
  } catch (err) { toast(err.message || "Could not lock vault", "error"); }
}

async function toggleScanlines() {
  try {
    await store.saveSettings({ scanlines: !store.settings.scanlines });
    toast(`Scanlines ${store.settings.scanlines ? "on" : "off"}`);
  } catch (err) { toast(err.message, "error"); }
}

async function printBrief() {
  try {
    const text = await api.text("/api/brief");
    printText(text, "NIGHTWATCH SITUATION REPORT");
  } catch (err) { toast(err.message || "Brief unavailable", "error"); }
}

export function printText(text, title = "NIGHTWATCH") {
  const win = window.open("", "_blank", "width=820,height=900");
  if (!win) { toast("Popup blocked — use download instead", "warn"); return; }
  const safe = String(text).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
  win.document.write(`<!doctype html><title>${title}</title><style>
    body{font:12px/1.55 "Courier New",monospace;color:#111;background:#fff;padding:24px;white-space:pre-wrap}
    h1{font:600 16px/1.3 monospace;letter-spacing:.14em;border-bottom:2px solid #111;padding-bottom:8px}
    @media print{body{padding:0}}
  </style><h1>${title}</h1><pre>${safe}</pre>`);
  win.document.close();
  setTimeout(() => { try { win.focus(); win.print(); } catch {} }, 250);
}

function openPalette(opts = {}) {
  if (paletteOpen) return;
  const searchMode = !!opts.search;
  paletteOpen = true;
  palettePreviousFocus = document.activeElement;
  const root = document.getElementById("paletteRoot");
  const backdrop = h("div", { class: "palette-backdrop" });
  const palette = h("div", { class: "palette", role: "dialog", "aria-modal": "true", "aria-label": searchMode ? "Search database" : "Command palette" });
  const inputRow = h("div", { class: "palette-input" });
  inputRow.appendChild(icon("search"));
  const search = h("input", {
    type: "text",
    placeholder: searchMode ? "Search the database: records, documents, references, frequencies…"
      : "Type a command, or search records, documents, references…",
    autocomplete: "off", spellcheck: false,
  });
  inputRow.appendChild(search);
  inputRow.appendChild(h("span", { class: "tiny dim", text: "ESC" }));
  const results = h("div", { class: "palette-results" });
  const hint = h("div", { class: "palette-hint" },
    h("span", {}, h("kbd", { text: "↑↓" }), " navigate"),
    h("span", {}, h("kbd", { text: "↵" }), " open"),
    searchMode
      ? h("span", {}, h("kbd", { text: "ctrl+k" }), " commands")
      : h("span", {}, h("kbd", { text: "/" }), " database search"));
  palette.append(inputRow, results, hint);
  backdrop.appendChild(palette);
  root.appendChild(backdrop);

  let items = [];
  let active = 0;
  let seq = 0;
  let pendingSearch = null;
  let loadedQuery = "";
  let searching = false;
  const commands = searchMode ? [] : commandList();

  function close() {
    if (!paletteOpen) return;
    paletteOpen = false;
    backdrop.remove();
    document.removeEventListener("keydown", keyHandler, true);
    restorePaletteFocus();
  }
  function setActive(i) {
    active = Math.max(0, Math.min(items.length - 1, i));
    [...results.children].forEach((n, idx) => n.classList.toggle("active", idx === active));
    const el = results.children[active];
    if (el) el.scrollIntoView({ block: "nearest" });
  }
  function render() {
    results.replaceChildren();
    if (!items.length) {
      const text = searching ? "Searching the database…"
        : (searchMode && !search.value.trim()) ? "Type to search records, documents, references and frequencies."
        : "No matches. Try a callsign, document name, frequency or manual topic.";
      results.appendChild(h("div", { class: "palette-empty", text }));
      return;
    }
    items.forEach((item, idx) => {
      const b = h("button", { class: `palette-item ${idx === active ? "active" : ""}`, type: "button" });
      b.appendChild(icon(item.icon || "chevron-right"));
      const main = h("div", { class: "p-main" });
      main.appendChild(h("div", { class: "p-title", text: item.title }));
      if (item.subtitle) main.appendChild(h("div", { class: "p-sub", text: item.subtitle }));
      b.appendChild(main);
      b.appendChild(h("span", { class: "p-type", text: item.type }));
      b.addEventListener("click", () => activate(idx));
      b.addEventListener("mousemove", () => { if (active !== idx) { active = idx; [...results.children].forEach((n, i) => n.classList.toggle("active", i === idx)); } });
      results.appendChild(b);
    });
  }
  function activate(idx) {
    if (!paletteOpen) return;
    const item = items[idx];
    if (!item) return;
    close();
    setTimeout(() => { try { item.run(); } catch (err) { toast(err.message || "Command failed", "error"); } }, 20);
  }
  function searchLocal(q) {
    if (searchMode) return [];
    const ql = q.toLowerCase();
    return commands.filter((c) => (c.title + " " + (c.subtitle || "")).toLowerCase().includes(ql)).slice(0, 9);
  }
  async function doSearch(q) {
    const local = searchLocal(q);
    if (!q.trim()) {
      seq++;
      pendingSearch = null;
      loadedQuery = "";
      searching = false;
      items = local;
      active = 0;
      render();
      return;
    }
    const my = ++seq;
    loadedQuery = "";
    items = local;
    active = 0;
    searching = true;
    render();
    const request = api.get(`/api/search?q=${encodeURIComponent(q)}&limit=40`);
    pendingSearch = request;
    try {
      const res = await request;
      if (my !== seq) return;
      const remote = (res.results || []).map((r) => ({
        type: r.type, title: r.title, subtitle: r.subtitle,
        icon: r.icon || (r.type === "DOCUMENT" ? "file" : r.type === "MANUAL" ? "book"
          : r.type === "WAYPOINT" ? "pin" : r.type === "FREQUENCY" ? "radio"
          : r.kind === "record" ? "database" : "info"),
        run: () => openSearchResult(r),
      }));
      // De-duplicate command entries already shown.
      const seen = new Set(items.map((i) => i.title + "|" + i.subtitle));
      items = [...items, ...remote.filter((r) => !seen.has(r.title + "|" + r.subtitle))];
      loadedQuery = q;
    } catch {
    } finally {
      if (pendingSearch === request) pendingSearch = null;
      if (my === seq) {
        searching = false;
        render();
      }
    }
  }
  let debounce;
  search.addEventListener("input", () => {
    clearTimeout(debounce);
    loadedQuery = "";
    const q = search.value;
    debounce = setTimeout(() => doSearch(q), 180);
  });
  function keyHandler(e) {
    if (e.key === "Escape") { e.preventDefault(); close(); return; }
    if (e.key === "Tab") {
      const focusables = [search, ...results.querySelectorAll("button")].filter((el) => el.offsetParent !== null);
      if (!focusables.length) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
      return;
    }
    if (e.key === "ArrowDown") { e.preventDefault(); setActive(active + 1); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setActive(active - 1); }
    else if (e.key === "Enter") {
      e.preventDefault();
      const q = search.value.trim();
      if (q) {
        clearTimeout(debounce);
        if (!pendingSearch && loadedQuery !== q) doSearch(q);
        const pending = pendingSearch;
        if (pending) {
          // Let the database search land before running the selection.
          pending.finally(() => {
            if (!pendingSearch || pendingSearch === pending) activate(active);
          });
          return;
        }
      }
      activate(active);
    }
  }
  document.addEventListener("keydown", keyHandler, true);
  backdrop.addEventListener("mousedown", (e) => { if (e.target === backdrop) close(); });
  setTimeout(() => search.focus(), 30);
  items = commands.slice(0, 9);
  render();
}

function closePalette() {
  const root = document.getElementById("paletteRoot");
  if (root && root.firstChild) {
    root.replaceChildren();
    paletteOpen = false;
    restorePaletteFocus();
  }
}

async function openSearchResult(r) {
  if (r.route) location.hash = r.route;
  if (r.kind === "record" && r.table && r.id !== undefined && r.id !== null) {
    // Waypoints already resolve through the map deep link.
    if (r.table === "waypoints") return;
    try {
      const out = await api.get(`/api/records/${encodeURIComponent(r.table)}/${encodeURIComponent(r.id)}`);
      const item = out.item || out;
      setTimeout(() => openRecordForm({ table: r.table, item }), r.route ? 280 : 0);
    } catch (err) {
      toast(err.message || "Could not open that record", "error");
    }
  }
}

window.addEventListener("DOMContentLoaded", boot);
