import { api } from "../api.js";
import { store } from "../store.js";
import {
  h, panel, stat, gauge, badge, btn, icon, pageHead, alertStrip,
  emptyState, loading, fmt, toast, modal, confirmDialog, tabs,
} from "../components.js";
import { openRecordForm, severityTone } from "../records.js";
import { positionConfidence, opsecActive } from "./shared.js?v=opsec-1";

const AUTO_MS = 60_000;
const SNAP_KEY = "nightwatch.sitrep.snapshot.v1";
const PAUSE_KEY = "nightwatch.sitrep.paused";

let dashTimer = null;
let dashBusy = false;
let lastTab = "overview";
let snapshotTaken = false;
let autoPaused = false;
let nextRefresh = 0;

/* --------------------------------------------------------------- helpers */

function readBool(key) {
  try { return localStorage.getItem(key) === "1"; } catch { return false; }
}

function writeBool(key, value) {
  try { localStorage.setItem(key, value ? "1" : "0"); } catch {}
}

function parseWhen(value) {
  if (!value) return null;
  const d = new Date(String(value));
  return Number.isNaN(d.getTime()) ? null : d;
}

function dueWhen(value) {
  if (!value) return null;
  const s = String(value);
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const d = new Date(`${s}T23:59:00`);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  return parseWhen(s);
}

function countdownText(at) {
  if (!at || Number.isNaN(at.getTime())) return "—";
  const ms = at.getTime() - Date.now();
  if (ms < 0) return `overdue ${fmt.duration(-ms / 1000)}`;
  if (ms < 60_000) return "due now";
  return `in ${fmt.duration(ms / 1000)}`;
}

function liveClock(now = new Date()) {
  return now.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
}

function readSnapshot() {
  try { return JSON.parse(localStorage.getItem(SNAP_KEY) || "null"); } catch { return null; }
}

function snapshotOf(dash) {
  const r = dash.readiness || {};
  return {
    at: new Date().toISOString(),
    readiness: Number.isFinite(Number(r.score)) ? Number(r.score) : null,
    tasks: (dash.tasks || []).length,
    incidents: (dash.incidents || []).length,
    low: (dash.low_stock || []).length,
    critical: Number((dash.sitrep || {}).critical_near || 0),
  };
}

function deltaChips(prev, dash) {
  if (!prev || !prev.at) return null;
  const ageMs = Date.now() - Date.parse(prev.at);
  if (!Number.isFinite(ageMs) || ageMs < 60_000) return null;
  const cur = snapshotOf(dash);
  const chips = [];
  const delta = (key) => (cur[key] == null || prev[key] == null ? null : cur[key] - prev[key]);
  const add = (label, value, goodWhenUp) => {
    if (!value) return;
    const good = goodWhenUp ? value > 0 : value < 0;
    chips.push(badge(`${label} ${value > 0 ? "▲" : "▼"}${Math.abs(value)}`, good ? "green" : "red"));
  };
  add("READINESS", delta("readiness"), true);
  add("TASKS", delta("tasks"), false);
  add("INCIDENTS", delta("incidents"), false);
  add("LOW STOCK", delta("low"), false);
  if (!chips.length) return null;
  const mins = Math.round(ageMs / 60000);
  const ago = mins >= 120 ? `${Math.round(mins / 60)}h` : `${Math.max(1, mins)}m`;
  return h("div", { class: "sitrep-delta", title: `Compared with ${fmt.date(prev.at)}` },
    h("span", { class: "micro muted", text: `SINCE ${ago} AGO` }), ...chips);
}

function actionUrgency(value) {
  const u = Number(value);
  if (u === 0) return { label: "DO NOW", tone: "red" };
  if (u === 1) return { label: "SOON", tone: "amber" };
  if (u === 2) return { label: "TODAY", tone: "cyan" };
  return { label: "ADVISORY", tone: "muted" };
}

function positionSummary(settings, info) {
  if (opsecActive(settings)) return { label: "MASKED", tone: "", detail: "OPSEC mode" };
  const source = String(settings.position_source || "unverified").toLowerCase();
  const label = source === "gpsd" ? "GPS" : source === "phone" ? "PHONE" : source === "manual" ? "MANUAL"
    : source === "geocoded" ? "ADDRESS" : "UNSET";
  const tone = info.tone === "danger" ? "red" : info.tone === "warn" ? "amber" : source === "unverified" ? "" : "green";
  return {
    label,
    tone,
    detail: info.mapLabel ? info.mapLabel.replace(/^GPS |^PHONE /, "") : "no fix",
  };
}

function buildDeadlines(dash, info) {
  const out = [];
  const push = (at, label, detail, iconName, tone) => {
    if (!at || Number.isNaN(at.getTime())) return;
    out.push({ at, label, detail, icon: iconName, tone: tone || "" });
  };
  const settings = dash.settings || {};
  const sun = dash.almanac?.sun;
  if (sun?.next_set) push(parseWhen(sun.next_set), "Sunset", "Close out daylight-dependent tasks; plan lighting and movement.", "sun", "");
  if (sun?.next_rise) push(parseWhen(sun.next_rise), "Sunrise", "Early movement, charging and visual-check window.", "sun", "");
  for (const trip of (dash.trips || []).filter((t) => t.status === "ACTIVE")) {
    if (trip.return_at) {
      push(parseWhen(trip.return_at), `Trip return · ${trip.name}`,
        `Party ${trip.party_size ?? "?"} · ${trip.emergency_contact ? `contact ${trip.emergency_contact}` : "contact NOT SET"}`,
        "route", trip.alert === "RETURN OVERDUE" ? "red" : "");
    }
    if (trip.next_checkin_at) {
      push(parseWhen(trip.next_checkin_at), `Check-in · ${trip.name}`,
        trip.alert === "CHECK-IN OVERDUE" ? `Overdue by ${trip.minutes_overdue || 0} min` : "Local track only; no contact is notified",
        "check", trip.alert === "CHECK-IN OVERDUE" ? "red" : "amber");
    }
  }
  for (const t of dash.tasks || []) {
    const at = dueWhen(t.due);
    if (!at) continue;
    push(at, `Task · ${t.title}`,
      `${t.priority || "ROUTINE"}${t.category ? ` · ${t.category}` : ""}`,
      "check", at.getTime() < Date.now() ? "red" : t.priority === "IMMEDIATE" ? "amber" : "");
  }
  for (const item of dash.inventory || []) {
    const at = dueWhen(item.expires);
    if (!at) continue;
    push(at, `Expires · ${item.name}`,
      `${fmt.num(item.qty)} ${item.unit || "ea"} on hand${item.location ? ` · ${item.location}` : ""}`,
      "box", at.getTime() < Date.now() ? "red" : "amber");
  }
  const source = String(settings.position_source || "").toLowerCase();
  if (!opsecActive(settings) && (source === "gpsd" || source === "phone") && Number.isFinite(info.effectiveAt)) {
    let hours = Number(settings.position_stale_hours);
    if (!Number.isFinite(hours)) hours = 6;
    hours = Math.max(0.1, Math.min(168, hours));
    const at = new Date(info.effectiveAt + hours * 3_600_000);
    push(at, info.accepted ? "GPS confirmation expires" : "GPS fix marked stale",
      `${source === "phone" ? "Phone" : "Receiver"} fix · ${fmt.duration(hours * 3600)} freshness window`,
      "compass", at.getTime() < Date.now() ? "red" : "amber");
  }
  out.sort((a, b) => a.at - b.at);
  const now = Date.now();
  return out.filter((d) => d.at.getTime() > now - 30 * 86_400_000).slice(0, 9);
}

function deadlineRow(item) {
  const row = h("div", { class: `clock-row ${item.tone || ""}`.trim() });
  row.appendChild(h("span", { class: "clock-icon" }, icon(item.icon || "clock")));
  const main = h("div", { class: "clock-main" });
  main.appendChild(h("div", { class: "clock-label", text: item.label }));
  main.appendChild(h("div", { class: "clock-detail", text: item.detail || "" }));
  row.appendChild(main);
  const when = h("div", { class: "clock-when" },
    h("b", { dataset: { sitrepAt: item.at.toISOString() }, text: countdownText(item.at) }),
    h("span", { text: fmt.date(item.at.toISOString()) }));
  row.appendChild(when);
  return row;
}

/* ------------------------------------------------------------------ view */

export async function render(root, params) {
  if (dashTimer) { clearInterval(dashTimer); dashTimer = null; }
  autoPaused = readBool(PAUSE_KEY);
  root.replaceChildren(loading("ASSEMBLING SITUATION REPORT"));
  let dash;
  try {
    dash = await store.loadDashboard();
  } catch (err) {
    root.replaceChildren(h("div", { class: "callout danger", text: err.message }));
    return;
  }
  let disposed = false;
  root.replaceChildren();

  const settings = dash.settings || store.settings || {};
  const tabDefs = [
    { id: "overview", label: "OVERVIEW" },
    { id: "ops", label: "OPERATIONS", count: (dash.tasks || []).length + (dash.incidents || []).length },
    { id: "system", label: "SYSTEM" },
  ];
  const tab = tabDefs.some((t) => t.id === params?.tab) ? params.tab : lastTab;
  lastTab = tab;
  params = { ...(params || {}), tab };

  const selectTab = (id) => {
    lastTab = id;
    try { history.replaceState(null, "", `#/dashboard?tab=${id}`); } catch {}
    render(root, { ...params, tab: id });
  };

  const head = pageHead({
    kicker: "COMMAND // SITREP",
    title: "Situation Report",
    desc: "Local readiness, operational picture and cached intelligence. Estimates are not forecasts; verify before acting.",
    actions: [
      btn("REFRESH", { icon: "refresh", onClick: () => render(root, params) }),
      btn("SITREP", { icon: "print", onClick: () => showBrief() }),
      btn("NEW LOG", { icon: "plus", tone: "primary", onClick: () => openRecordForm({ table: "log_entries", onSaved: () => render(root, params) }) }),
    ],
  });
  root.appendChild(head);

  const pauseBtn = h("button", { class: "btn btn-ghost btn-sm", type: "button", text: autoPaused ? "RESUME" : "PAUSE" });
  pauseBtn.title = "Pause or resume the 60-second dashboard refresh";
  pauseBtn.addEventListener("click", () => {
    autoPaused = !autoPaused;
    writeBool(PAUSE_KEY, autoPaused);
    pauseBtn.textContent = autoPaused ? "RESUME" : "PAUSE";
    updateLive();
  });
  const liveNote = h("div", { class: "sitrep-live" },
    h("span", { class: "badge", dataset: { sitrepNext: "1" }, text: "AUTO 60S" }),
    h("span", { class: "mono", dataset: { sitrepClock: "1" }, text: liveClock() }),
    pauseBtn);
  root.appendChild(h("div", { class: "sitrep-toolbar" },
    tabs(tabDefs, tab, selectTab), liveNote));

  const r = dash.readiness || {};
  const sit = dash.sitrep || {};
  const sync = dash.sync || {};
  const positionInfo = positionConfidence(settings);
  const pos = positionSummary(settings, positionInfo);
  const dc = r.defcon || {};
  const dcStale = !!dc.stale || !!dc.error;
  const dcBadge = dc.level != null
    ? badge(`DEFCON ${dc.level}${dc.codename ? ` · ${dc.codename}` : ""}${dcStale ? " · STALE" : ""}`,
      dc.level <= 2 ? "red" : dc.level === 3 ? "amber" : "green")
    : null;
  const syncOnline = dash.online !== false && sync.online !== false;
  const syncText = sync.opsec
    ? "OPSEC · SYNC PAUSED"
    : syncOnline
      ? (sync.enabled === false ? "ONLINE · AUTO-SYNC OFF" : "LIVE · AUTO-SYNC ON")
      : "OFFLINE · CACHED DATA";
  const syncTone = sync.opsec ? "amber" : syncOnline ? "green" : "red";

  /* ------------------------------------------------------------- alerts */
  const alerts = h("div", { class: "col gap-8" });
  if (r.score === null || r.score === undefined) {
    alerts.appendChild(alertStrip("READINESS NOT COMPUTABLE — automated operational signals unavailable for this area.", "amber"));
  } else if (r.score < 60) {
    alerts.appendChild(alertStrip(`READINESS ${r.score}/100 — ${r.band}. Automated operational risk is elevated; review recommended actions and signals.`, r.score < 40 ? "red" : ""));
  }
  if ((r.nearby_critical_count || 0) > 0) {
    alerts.appendChild(alertStrip(`${r.nearby_critical_count} critical cached feed item(s) within ${r.critical_radius_km || 2000} km. Confirm with official sources before acting.`, "red"));
  }
  for (const trip of (dash.trips || []).filter((item) => item.status === "ACTIVE")) {
    const timing = trip.alert === "RETURN OVERDUE"
      ? `Expected return passed ${trip.return_minutes_overdue || 0} min ago`
      : trip.alert === "CHECK-IN OVERDUE"
        ? `Check-in overdue by ${trip.minutes_overdue || 0} min`
        : trip.next_checkin_at ? `Next check-in due ${fmt.date(trip.next_checkin_at)}` : "Check-in time unavailable";
    const tone = trip.alert === "RETURN OVERDUE" ? "red" : trip.alert === "CHECK-IN OVERDUE" ? "amber" : "";
    const strip = alertStrip(`ACTIVE TRIP · ${trip.name} · ${timing}. Check-in tracking is local only; no contact is notified.`, tone);
    strip.appendChild(btn("CHECK IN", { size: "sm", tone: "primary", onClick: async () => {
      try {
        await api.post(`/api/trips/${trip.id}/check-in`, {});
        toast("Check-in recorded locally; no contact was notified", "warn");
        render(root, params);
      } catch (err) { toast(err.message || "Could not record check-in", "error"); }
    } }));
    alerts.appendChild(strip);
  }
  const lib = dash.library || {};
  if (!lib.documents) {
    alerts.appendChild(alertStrip("Document library not indexed yet. Open LIBRARY and start an index to enable offline full-text search.", ""));
  }
  if (!dash.vault?.configured) {
    alerts.appendChild(alertStrip("Encrypted vault is not configured. Sensitive notes and plans should be protected before field use.", ""));
  }
  const schema = dash.db_schema || {};
  if (schema.ok === false) {
    const schemaBits = [];
    if (schema.missing_tables?.length) schemaBits.push(`tables: ${schema.missing_tables.join(", ")}`);
    if (schema.missing_columns && Object.keys(schema.missing_columns).length) {
      schemaBits.push(`columns: ${Object.entries(schema.missing_columns)
        .map(([table, cols]) => `${table}.${cols.join("/")}`).join(", ")}`);
    }
    if (schema.missing_indexes?.length) schemaBits.push(`indexes: ${schema.missing_indexes.join(", ")}`);
    if (schema.warnings?.length) schemaBits.push(...schema.warnings.slice(0, 2));
    alerts.appendChild(alertStrip(
      `DATABASE SCHEMA INCOMPLETE — ${schemaBits.join(" · ") || "expected tables or columns are missing"}. ` +
      "Run ./install.sh or restart NightWatch before relying on new records.", "red"));
  }
  if (tab === "overview" && alerts.children.length) root.appendChild(alerts);

  /* --------------------------------------------------------------- hero */
  const stance = sit.stance || "UNKNOWN";
  const stanceTone = stance === "ACT NOW" ? "red"
    : stance === "HEIGHTENED AWARENESS" || stance === "ELEVATED" || stance === "ADAPT" ? "amber"
    : stance === "PREPARE" ? "cyan"
    : stance === "STANDBY" ? "green" : "";
  const gaugeNode = gauge(r.score ?? null, r.band || "NO DATA");
  const valueCircle = gaugeNode.querySelector(".value");
  if (r.score !== null && r.score < 40) valueCircle?.classList.add("red");
  else if (r.score !== null && r.score < 60) valueCircle?.classList.add("amber");

  const heroLeft = h("div", { class: "hero-gauge" });
  heroLeft.appendChild(gaugeNode);
  heroLeft.appendChild(h("div", { class: "center mt-10" },
    badge(r.band || "NO DATA", r.band === "NOMINAL" ? "green" : r.band === "CRITICAL" ? "red" : "amber")));
  heroLeft.appendChild(h("div", { class: "hero-mini" },
    h("div", {}, h("span", { class: "k", text: "THREAT" }), h("span", { class: "v", text: `${sit.threat_score ?? r.threat?.score ?? "—"}${sit.threat_band ? ` · ${sit.threat_band}` : ""}` })),
    h("div", {}, h("span", { class: "k", text: "DEFCON" }), h("span", { class: "v", text: dc.level != null ? `${dc.level}${dc.codename ? ` · ${dc.codename}` : ""}` : "—" })),
    h("div", {}, h("span", { class: "k", text: "RADIUS" }), h("span", { class: "v", text: `${fmt.num(sit.radius_km || r.critical_radius_km || 0, 0)} km` }))));

  const copy = h("div", { class: "hero-copy" });
  copy.appendChild(h("div", { class: "bandline" },
    badge("FIELD CONSOLE", "muted"),
    badge(settings.callsign || "NIGHTWATCH", "cyan"),
    badge(settings.team || "UNASSIGNED", "muted"),
    dcBadge));
  copy.appendChild(h("h2", { class: `stance-${stanceTone || "neutral"}`, text: stance }));
  copy.appendChild(h("p", {
    class: "stance-reason",
    title: sit.stance_reason || "",
    text: sit.stance_reason || "Synthesis unavailable; review readiness and operational signals.",
  }));
  copy.appendChild(h("div", { class: "hero-meta" },
    h("span", { class: "mono", dataset: { sitrepClock: "1" }, text: liveClock() }),
    h("span", { text: " local · " }),
    h("span", { text: opsecActive(settings) ? "OP//MASKED" : (dash.coords?.mgrs || "GRID UNKNOWN") }),
    h("span", { text: " · " }),
    h("span", { title: positionInfo.text, text: positionInfo.mapLabel }),
    h("span", { text: ` · ${(dash.tasks || []).length} open task(s), ${(dash.incidents || []).length} open incident(s), ${(dash.low_stock || []).length} low-stock item(s)` })));

  const bars = h("div", { class: "cat-bars" });
  for (const c of (r.categories || []).slice(0, 8)) {
    const bar = h("div", { class: "cat-bar" });
    bar.appendChild(h("span", { text: c.category }));
    const track = h("div", { class: "bar" });
    const fill = h("span", { text: "" });
    const sc = c.score ?? null;
    fill.style.width = `${sc == null ? 0 : Math.max(0, Math.min(100, sc))}%`;
    if (sc == null) fill.classList.add("muted");
    else if (sc < 40) fill.classList.add("red");
    else if (sc < 60) fill.classList.add("amber");
    track.appendChild(fill);
    bar.appendChild(track);
    bar.appendChild(h("b", { title: `${c.risk ?? "?"} risk points`, text: `${sc == null ? "—" : Math.round(sc)}%` }));
    bars.appendChild(bar);
  }
  copy.appendChild(bars);

  const prevSnapshot = readSnapshot();
  const deltas = opsecActive(settings) ? null : deltaChips(prevSnapshot, dash);
  if (deltas) copy.appendChild(deltas);

  const quick = h("div", { class: "quick-actions mt-14" });
  const actions = [
    ["note", "LOG", () => openRecordForm({ table: "log_entries", onSaved: () => render(root, params) })],
    ["check", "TASK", () => openRecordForm({ table: "tasks", onSaved: () => render(root, params) })],
    ["warning", "INCIDENT", () => openRecordForm({ table: "incidents", onSaved: () => render(root, params) })],
    ["pin", "WAYPOINT", () => openRecordForm({ table: "waypoints", defaults: position(), onSaved: () => render(root, params) })],
    ["book", "MANUAL", () => { location.hash = "#/manual"; }],
    ["antenna", "SDR", () => { location.hash = "#/sdr"; }],
    ["refresh", "FEEDS", () => refreshFeeds(root, params)],
    ["print", "SITREP", showBrief],
    ["globe", "INTEL", () => { location.hash = "#/intel"; }],
    ["route", "TRIPS", () => { location.hash = "#/logistics?tab=trips"; }],
  ];
  for (const [ic, label, fn] of actions) {
    const b = h("button", { class: "quick-action", type: "button" });
    b.appendChild(icon(ic));
    b.appendChild(h("span", { text: label }));
    b.addEventListener("click", () => { try { fn(); } catch (err) { toast(err.message, "error"); } });
    quick.appendChild(b);
  }
  copy.appendChild(quick);

  const hero = h("section", { class: "panel hero" }, heroLeft, copy);

  /* --------------------------------------------------------------- kpis */
  const tasks = dash.tasks || [];
  const incidents = dash.incidents || [];
  const lowStock = dash.low_stock || [];
  const inventory = dash.inventory || [];
  const immediateTasks = tasks.filter((t) => t.priority === "IMMEDIATE").length;
  const overdueTasks = tasks.filter((t) => { const at = dueWhen(t.due); return at && at.getTime() < Date.now(); }).length;
  const criticalIncidents = incidents.filter((i) => i.severity === "CRITICAL").length;
  const now = Date.now();
  const expiringSoon = inventory.filter((i) => {
    const at = dueWhen(i.expires);
    return at && at.getTime() - now <= 14 * 86_400_000;
  }).length;
  const kpis = h("div", { class: "sitrep-kpis" });

  const kpi = (label, value, foot, tone, onClick, title) => {
    const node = stat(label, value, foot, tone);
    if (onClick) {
      node.classList.add("link");
      node.tabIndex = 0;
      node.setAttribute("role", "button");
      if (title) node.title = title;
      node.addEventListener("click", onClick);
      node.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); onClick(); }
      });
    }
    return node;
  };

  kpis.appendChild(kpi("READINESS", r.score == null ? "—" : `${Math.round(r.score)}`, `${r.band || "NO DATA"} · automated`, r.score == null ? "" : r.score < 40 ? "red" : r.score < 60 ? "amber" : "", () => selectTab("system"), "Open the readiness scorecard"));
  kpis.appendChild(kpi("LOCAL THREAT", sit.threat_score == null ? "—" : `${Math.round(sit.threat_score)}`,
    `${sit.threat_band || r.threat?.band || "NO DATA"} · ${sit.events_within_radius ?? 0} events / ${fmt.num(sit.radius_km || 500, 0)} km`,
    Number(sit.threat_score) >= 70 ? "red" : Number(sit.threat_score) >= 45 ? "amber" : "", () => { location.hash = "#/intel"; }, "Open global threat and live intel"));
  kpis.appendChild(kpi("OPEN TASKS", String(tasks.length).padStart(2, "0"),
    `${immediateTasks} immediate · ${overdueTasks} overdue`, immediateTasks || overdueTasks ? "amber" : "", () => selectTab("ops"), "Open operations"));
  kpis.appendChild(kpi("INCIDENTS", String(incidents.length).padStart(2, "0"),
    `${criticalIncidents} critical · ${incidents.length ? "unresolved" : "clear"}`, criticalIncidents ? "red" : "", () => selectTab("ops"), "Open operations"));
  kpis.appendChild(kpi("SUSTAINMENT", String(lowStock.length).padStart(2, "0"),
    `${expiringSoon} expiring soon · ${inventory.length} tracked`, lowStock.length || expiringSoon ? "amber" : "", () => selectTab("ops"), "Open sustainment"));
  kpis.appendChild(kpi("POSITION", pos.label, pos.detail, pos.tone, () => { location.hash = "#/settings"; }, positionInfo.text));

  /* ---------------------------------------------------- priority actions */
  const actionList = h("div", { class: "action-list" });
  const sitActions = (sit.actions || []).slice(0, 6);
  if (!sitActions.length) {
    actionList.appendChild(emptyState("No synthesized actions", "Nothing currently flags above advisory level. Confirm with local sources.", "check"));
  }
  sitActions.forEach((a, idx) => {
    const u = actionUrgency(a.urgency);
    const row = h("div", { class: `action-row ${u.tone}`.trim() });
    row.appendChild(h("span", { class: "action-rank", text: String(idx + 1).padStart(2, "0") }));
    row.appendChild(badge(u.label, u.tone));
    row.appendChild(h("div", { class: "action-text", text: a.text }));
    actionList.appendChild(row);
  });
  const actionPanel = panel({
    title: "PRIORITY ACTIONS",
    sub: `STANCE ${stance} · ${(sit.actions || []).length} SYNTHESIZED`,
    icon: "target",
    tools: [btn("SITREP", { icon: "print", size: "sm", onClick: () => showBrief() })],
    body: actionList,
    foot: h("div", { class: "tiny muted", text: "Urgency: DO NOW = act before moving, SOON = within hours, TODAY = within the day, ADVISORY = monitor." }),
  });

  /* -------------------------------------------------------- on the clock */
  const deadlines = buildDeadlines(dash, positionInfo);
  const clockList = h("div", { class: "clock-list" });
  if (!deadlines.length) {
    clockList.appendChild(emptyState("Nothing on the clock", "No task due dates, trip timers, expiries or sun events within the planning window.", "clock"));
  } else {
    for (const item of deadlines) clockList.appendChild(deadlineRow(item));
  }
  const clockPanel = panel({
    title: "ON THE CLOCK",
    sub: `${deadlines.length} DEADLINE(S) · LIVE`,
    icon: "clock",
    body: clockList,
    foot: h("div", { class: "tiny muted", text: "Countdowns use this device's clock and update every second. Local records only." }),
  });

  /* ------------------------------------------------------- nearby events */
  const topEvents = (sit.nearby_events || sit.top_events || dash.threat?.top_events || []).slice(0, 9);
  const eventList = h("div", { class: "list" });
  if (!topEvents.length) {
    eventList.appendChild(emptyState("No geolocated cached events in range",
      "Cached feeds only. An empty board is not evidence of safety; verify locally.", "globe"));
  }
  for (const ev of topEvents) {
    const sev = String(ev.severity || "INFO").toUpperCase();
    const tone = sev === "CRITICAL" || sev === "EXTREME" ? "red" : sev === "SEVERE" || sev === "ALERT" ? "amber" : "muted";
    const row = h("div", { class: `list-item ${tone === "red" ? "alert" : tone === "amber" ? "warn" : ""}`.trim() });
    row.appendChild(badge(sev.length > 9 ? sev.slice(0, 9) : sev, tone));
    const main = h("div", { class: "li-main" });
    main.appendChild(h("div", { class: "li-title truncate", title: String(ev.title || ""), text: ev.title || "Event" }));
    const bits = [];
    if (ev.distance_km != null) bits.push(`${fmt.num(ev.distance_km, 0)} km`);
    let ageHours = ev.age_hours == null ? null : Number(ev.age_hours);
    if (!Number.isFinite(ageHours) && ev.time) {
      const then = Date.parse(ev.time);
      if (Number.isFinite(then)) ageHours = Math.max(0, (Date.now() - then) / 3_600_000);
    }
    if (Number.isFinite(ageHours)) bits.push(fmt.ago(new Date(Date.now() - ageHours * 3_600_000).toISOString()));
    if (ev.place) bits.push(String(ev.place));
    if (ev.source) bits.push(String(ev.source));
    main.appendChild(h("div", { class: "li-sub truncate", text: bits.join(" · ") }));
    row.appendChild(main);
    if (ev.lat != null && ev.lon != null && !opsecActive(settings)) {
      row.appendChild(h("a", {
        class: "badge",
        href: `#/map?lat=${Number(ev.lat).toFixed(5)}&lon=${Number(ev.lon).toFixed(5)}&z=10`,
        title: "Open this event on the map",
        text: "MAP",
      }));
    }
    if (ev.url) row.appendChild(h("a", { class: "badge cyan", href: ev.url, target: "_blank", rel: "noopener noreferrer", text: "SOURCE" }));
    eventList.appendChild(row);
  }
  const bySource = Object.entries(dash.threat?.by_source || {}).slice(0, 5);
  if (bySource.length) {
    const maxShare = Math.max(...bySource.map(([, v]) => Number(v) || 0), 1);
    const breakdown = h("div", { class: "threat-breakdown" });
    breakdown.appendChild(h("div", { class: "micro muted upper", text: "THREAT CONTRIBUTION BY SOURCE" }));
    for (const [source, value] of bySource) {
      const pct = Math.max(4, Math.round((Number(value) || 0) / maxShare * 100));
      breakdown.appendChild(h("div", { class: "threat-source" },
        h("span", { class: "s", text: source }),
        h("div", { class: "bar" }, h("span", { style: `width:${pct}%` })),
        h("b", { text: fmt.num(value, 1) })));
    }
    eventList.appendChild(h("div", { class: "threat-breakdown-wrap" }, breakdown));
  }
  const nearbyPanel = panel({
    title: "NEARBY PICTURE",
    sub: `${sit.events_within_radius ?? topEvents.length} cached event(s) · ${fmt.num(sit.radius_km || 500, 0)} km`,
    icon: "target",
    tools: [
      btn("MAP", { size: "sm", onClick: () => { location.hash = "#/map"; } }),
      btn("INTEL", { size: "sm", tone: "ghost", onClick: () => { location.hash = "#/intel"; } }),
    ],
    body: eventList,
    foot: h("div", { class: "tiny muted", text: `Location-weighted threat ${sit.threat_score ?? "—"}/100 · cached intel only; verify before movement.` }),
  });

  /* ------------------------------------------------------------- weather */
  const weatherPanel = panel({
    title: "WEATHER",
    sub: "MODEL FORECAST · NOT AN OBSERVATION",
    icon: "weather",
    tools: [btn("OPEN", { size: "sm", onClick: () => { location.hash = "#/weather"; } })],
    body: weatherBody(dash.weather, dash.almanac),
    cls: "",
  });

  /* -------------------------------------------------------- auto refresh */
  const focusedInput = () => {
    const el = document.activeElement;
    return el && ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName);
  };

  function updateLive() {
    const at = nextRefresh;
    document.querySelectorAll("[data-sitrep-clock]").forEach((node) => { node.textContent = liveClock(); });
    document.querySelectorAll("[data-sitrep-at]").forEach((node) => {
      const at2 = new Date(node.dataset.sitrepAt || "");
      if (Number.isNaN(at2.getTime())) return;
      node.textContent = countdownText(at2);
      const overdue = at2.getTime() < Date.now();
      const row = node.closest(".clock-row");
      if (row) row.classList.toggle("overdue", overdue);
    });
    document.querySelectorAll("[data-sitrep-next]").forEach((node) => {
      if (autoPaused) { node.textContent = "PAUSED"; node.classList.add("amber"); return; }
      node.classList.remove("amber");
      const left = Math.max(0, Math.ceil((at - Date.now()) / 1000));
      node.textContent = `AUTO ${String(Math.floor(left / 60)).padStart(1, "0")}:${String(left % 60).padStart(2, "0")}`;
    });
  }

  nextRefresh = Date.now() + AUTO_MS;
  updateLive();
  dashTimer = setInterval(() => {
    updateLive();
    if (disposed || dashBusy) return;
    if (Date.now() < nextRefresh) return;
    if (autoPaused) { nextRefresh = Date.now() + AUTO_MS; return; }
    if (document.hidden || document.querySelector(".modal") || focusedInput()) {
      nextRefresh = Date.now() + 15_000;
      return;
    }
    dashBusy = true;
    const y = window.scrollY;
    render(root, params)
      .catch(() => {})
      .finally(() => { dashBusy = false; window.scrollTo(0, y); });
  }, 1000);

  /* ------------------------------------------------------------- render */
  if (tab === "overview") {
    root.appendChild(hero);
    root.appendChild(h("div", { class: "row gap-8 wrap mt-10" },
      badge(syncText, syncTone),
      dcBadge,
      h("span", { class: "tiny muted", text: `Last refresh ${fmt.ago(sync.last_success)} · ${sync.feed_ok ?? "?"}/${sync.feed_total ?? "?"} feeds cached · dashboard refreshes every 60 s` })));
    root.appendChild(kpis);
    const board = h("div", { class: "panel-grid grid-2 mt-14" }, actionPanel, clockPanel);
    root.appendChild(board);
    root.appendChild(h("div", { class: "panel-grid grid-2 mt-14" }, nearbyPanel, weatherPanel));
  }

  if (tab === "ops") {
    root.appendChild(opsTab(root, params, dash, positionInfo));
  }

  if (tab === "system") {
    root.appendChild(systemTab(root, params, dash, r, sync, settings));
  }

  if (!snapshotTaken && !opsecActive(settings)) {
    const prevAge = prevSnapshot?.at ? Date.now() - Date.parse(prevSnapshot.at) : Infinity;
    if (!Number.isFinite(prevAge) || prevAge >= 60_000) {
      try { localStorage.setItem(SNAP_KEY, JSON.stringify(snapshotOf(dash))); } catch {}
    }
    snapshotTaken = true;
  }

  return () => {
    disposed = true;
    snapshotTaken = false;
    if (dashTimer) { clearInterval(dashTimer); dashTimer = null; }
  };
}

/* ------------------------------------------------------- overview blocks */

function weatherBody(wx, almanac) {
  const wrap = h("div", { class: "wx" });
  if (!wx) {
    wrap.appendChild(emptyState("No cached weather", "Weather feeds need a network. Refresh feeds when connected; the last cached forecast will appear here.", "cloud"));
  } else {
    const cur = h("div", { class: "wx-now" });
    const temp = h("div", { class: "wx-temp" },
      h("span", { text: wx.temp_c == null ? "—" : fmt.num(wx.temp_c, 0) }),
      h("small", { text: "°C" }));
    const desc = h("div", { class: "wx-desc" },
      h("div", { class: "strong", text: wx.condition || "Conditions unavailable" }),
      h("div", { class: "tiny muted", text: [
        `feels ${wx.apparent_c == null ? "—" : `${fmt.num(wx.apparent_c, 0)} °C`}`,
        `wind ${wx.wind_kmh == null ? "—" : `${fmt.num(wx.wind_kmh, 0)} km/h`}`,
        wx.gust_kmh != null ? `gusts ${fmt.num(wx.gust_kmh, 0)}` : "",
      ].filter(Boolean).join(" · ") }),
      h("div", { class: "micro dim", text: `${wx.source || "Open-Meteo"} model · ${wx.status || "?"} · ${wx.time ? fmt.ago(wx.time) : "age unknown"}` }));
    cur.append(temp, desc);
    wrap.appendChild(cur);

    const kv = h("div", { class: "wx-kv" });
    for (const [label, value] of [
      ["Humidity", wx.humidity_pct == null ? "—" : `${fmt.num(wx.humidity_pct, 0)}%`],
      ["Pressure", wx.pressure_hpa == null ? "—" : `${fmt.num(wx.pressure_hpa, 0)} hPa`],
      ["Precip", wx.precip_mm == null ? "—" : `${fmt.num(wx.precip_mm, 1)} mm`],
      ["Wind", wx.wind_kmh == null ? "—" : `${fmt.num(wx.wind_kmh, 0)} km/h`],
    ]) kv.appendChild(h("div", {}, h("span", { class: "k", text: label }), h("span", { class: "v", text: value })));
    wrap.appendChild(kv);

    const forecast = (wx.forecast || []).slice(0, 3);
    if (forecast.length) {
      const fc = h("div", { class: "wx-forecast" });
      for (const day of forecast) {
        fc.appendChild(h("div", { class: "wx-day" },
          h("span", { class: "d", text: day.date ? String(day.date).slice(5) : "—" }),
          h("span", { class: "c", text: day.condition || "—" }),
          h("span", { class: "t", text: `${day.temp_max_c ?? "—"}° / ${day.temp_min_c ?? "—"}°` }),
          h("span", { class: "p", text: day.precip_mm == null ? "" : `${fmt.num(day.precip_mm, 1)} mm` })));
      }
      wrap.appendChild(fc);
    }
    if (wx.location_mismatch) {
      wrap.appendChild(alertStrip("Cached weather coordinates differ from the configured position; refresh feeds before relying on it.", "amber"));
    }
  }

  const sun = almanac?.sun || {};
  const moon = almanac?.moon || {};
  const sunRow = h("div", { class: "wx-sun" });
  for (const [label, value] of [
    ["Sunrise", fmt.time(sun.next_rise)],
    ["Sunset", fmt.time(sun.next_set)],
    ["Moon", moon.illumination_pct == null ? "—" : `${moon.illumination_pct}% ${moon.phase_name || ""}`.trim()],
  ]) {
    sunRow.appendChild(h("div", {}, h("span", { class: "k", text: label }), h("span", { class: "v", text: value })));
  }
  wrap.appendChild(sunRow);
  wrap.appendChild(h("div", { class: "micro dim", text: "Forecast values are modelled, not measured. Use local instruments for decisions." }));
  return wrap;
}

/* -------------------------------------------------------------- ops tab */

function opsTab(root, params, dash, positionInfo) {
  const wrap = h("div", { class: "col gap-14 mt-14" });
  const trips = (dash.trips || []).filter((t) => t.status === "ACTIVE");
  const tripList = h("div", { class: "list" });
  if (!trips.length) {
    tripList.appendChild(h("div", { class: "empty-inline" },
      h("span", { class: "small muted", text: "No active trips. Plan a trip with a check-in interval before movement." }),
      btn("PLAN TRIP", { size: "sm", onClick: () => { location.hash = "#/logistics?tab=trips"; } })));
  }
  for (const trip of trips) {
    const overdueReturn = trip.alert === "RETURN OVERDUE";
    const overdueCheckin = trip.alert === "CHECK-IN OVERDUE";
    const row = h("div", { class: `list-item ${overdueReturn ? "alert" : overdueCheckin ? "warn" : ""}`.trim() });
    const main = h("div", { class: "li-main" });
    main.appendChild(h("div", { class: "li-title", text: trip.name }));
    const bits = [`Party ${trip.party_size ?? "?"}`];
    if (trip.start_waypoint_name || trip.end_waypoint_name) {
      bits.push([trip.start_waypoint_name, trip.end_waypoint_name].filter(Boolean).join(" → "));
    }
    bits.push(`Return ${fmt.date(trip.return_at)}`);
    bits.push(trip.emergency_contact ? `Contact ${trip.emergency_contact}` : "Contact NOT SET");
    main.appendChild(h("div", { class: "li-sub", text: bits.join(" · ") }));
    if (trip.next_checkin_at) {
      main.appendChild(h("div", { class: "li-sub" },
        h("span", { text: "Next check-in " }),
        h("b", { dataset: { sitrepAt: trip.next_checkin_at }, text: countdownText(parseWhen(trip.next_checkin_at) || new Date()) }),
        h("span", { text: ` · ${fmt.date(trip.next_checkin_at)}` })));
    }
    row.appendChild(main);
    if (trip.alert && trip.alert !== "ON TRACK") row.appendChild(badge(trip.alert, trip.alert_level === "red" ? "red" : "amber"));
    else row.appendChild(badge("ON TRACK", "green"));
    row.appendChild(btn("CHECK IN", { size: "sm", tone: "primary", onClick: async () => {
      try {
        await api.post(`/api/trips/${trip.id}/check-in`, {});
        toast("Check-in recorded locally; no contact was notified", "warn");
        render(root, params);
      } catch (err) { toast(err.message || "Could not record check-in", "error"); }
    } }));
    tripList.appendChild(row);
  }
  wrap.appendChild(panel({
    title: "Field trips & check-ins",
    sub: `${trips.length} ACTIVE · LOCAL TRACKING ONLY`,
    icon: "route",
    tools: [btn("TRIPS", { size: "sm", onClick: () => { location.hash = "#/logistics?tab=trips"; } })],
    body: tripList,
  }));

  const grid = h("div", { class: "panel-grid grid-2" });
  wrap.appendChild(grid);

  /* tasks */
  const taskList = h("div", { class: "list" });
  const tasks = dash.tasks || [];
  if (!tasks.length) taskList.appendChild(emptyState("No open tasks", "Add the next action, not the whole plan.", "check"));
  for (const t of tasks) {
    const at = dueWhen(t.due);
    const overdue = !!at && at.getTime() < Date.now();
    const item = h("div", { class: `list-item ${t.priority === "IMMEDIATE" ? "alert" : t.priority === "PRIORITY" ? "warn" : ""}`.trim() });
    const cb = h("input", { type: "checkbox", checked: !!t.done, title: "Mark complete" });
    cb.addEventListener("change", async () => {
      try {
        await api.patch(`/api/records/tasks/${t.id}`, { done: cb.checked });
        toast("Task updated");
        render(root, params);
      } catch (err) { toast(err.message, "error"); cb.checked = !cb.checked; }
    });
    item.appendChild(cb);
    const main = h("div", { class: "li-main" });
    main.appendChild(h("div", { class: "li-title", text: t.title }));
    const dueText = !t.due ? "no due date"
      : at ? `${overdue ? "overdue · " : ""}due ${t.due}${/^\d{4}-\d{2}-\d{2}$/.test(String(t.due)) ? "" : ` ${fmt.time(t.due)}`} · ${countdownText(at)}`
      : `due ${t.due}`;
    main.appendChild(h("div", { class: "li-sub", text: `${t.priority || "ROUTINE"}${t.category ? ` · ${t.category}` : ""} · ${dueText}` }));
    item.appendChild(main);
    item.appendChild(btn("EDIT", { size: "sm", tone: "ghost", onClick: () => openRecordForm({ table: "tasks", item: t, onSaved: () => render(root, params) }) }));
    taskList.appendChild(item);
  }
  grid.appendChild(panel({
    title: "Mission tasks", icon: "check",
    sub: `${tasks.length} OPEN · ${tasks.filter((t) => t.priority === "IMMEDIATE").length} IMMEDIATE`,
    tools: [btn("ADD", { size: "sm", onClick: () => openRecordForm({ table: "tasks", onSaved: () => render(root, params) }) })],
    body: taskList,
  }));

  /* incidents */
  const incList = h("div", { class: "list" });
  const incidents = dash.incidents || [];
  if (!incidents.length) incList.appendChild(emptyState("No open incidents", "Log hazards when they appear.", "shield"));
  for (const it of incidents) {
    const item = h("div", { class: `list-item ${it.severity === "CRITICAL" ? "alert" : it.severity === "WARNING" ? "warn" : ""}`.trim() });
    item.appendChild(h("span", { class: `badge ${severityTone(it.severity)}`, text: it.severity || "INFO" }));
    const main = h("div", { class: "li-main" });
    main.appendChild(h("div", { class: "li-title", text: it.title }));
    main.appendChild(h("div", { class: "li-sub", text: `${fmt.date(it.ts)}${it.category ? ` · ${it.category}` : ""}${it.detail ? ` · ${it.detail}` : ""}` }));
    item.appendChild(main);
    item.appendChild(btn("RESOLVE", { size: "sm", tone: "ghost", onClick: async () => {
      try { await api.patch(`/api/records/incidents/${it.id}`, { resolved: 1 }); toast("Incident resolved"); render(root, params); }
      catch (err) { toast(err.message, "error"); }
    } }));
    incList.appendChild(item);
  }
  grid.appendChild(panel({
    title: "Open incidents", icon: "warning",
    sub: `${incidents.length} OPEN · ${incidents.filter((i) => i.severity === "CRITICAL").length} CRITICAL`,
    tools: [btn("LOG", { size: "sm", onClick: () => openRecordForm({ table: "incidents", onSaved: () => render(root, params) }) })],
    body: incList,
  }));

  /* operations log */
  const logList = h("div", { class: "list" });
  const logs = dash.logs || [];
  if (!logs.length) logList.appendChild(emptyState("No log entries", "A field log is evidence and memory.", "note"));
  for (const l of logs) {
    const item = h("div", { class: "list-item" });
    item.appendChild(h("span", { class: "badge muted", text: (l.category || "LOG").slice(0, 8) }));
    const main = h("div", { class: "li-main" });
    main.appendChild(h("div", { class: "li-title", text: l.title }));
    main.appendChild(h("div", { class: "li-sub truncate", text: l.body || "" }));
    item.appendChild(main);
    item.appendChild(h("span", { class: "li-time", text: fmt.time(l.ts) }));
    logList.appendChild(item);
  }
  grid.appendChild(panel({
    title: "Operations log", icon: "note",
    sub: "NEWEST FIRST",
    tools: [btn("NEW", { size: "sm", onClick: () => openRecordForm({ table: "log_entries", onSaved: () => render(root, params) }) })],
    body: logList,
  }));

  /* sustainment */
  const supplyList = h("div", { class: "list" });
  const inv = dash.inventory || [];
  const flagged = inv.filter((i) => {
    const at = dueWhen(i.expires);
    return Number(i.qty ?? 0) <= Number(i.min_qty ?? 0) || (at && at.getTime() - Date.now() <= 14 * 86_400_000);
  });
  if (!flagged.length) supplyList.appendChild(emptyState("Sustainment nominal", "No item is below minimum or expiring within 14 days.", "box"));
  for (const item of flagged) {
    const at = dueWhen(item.expires);
    const low = Number(item.qty ?? 0) <= Number(item.min_qty ?? 0);
    const row = h("div", { class: `list-item ${low ? "warn" : ""}`.trim() });
    const main = h("div", { class: "li-main" });
    main.appendChild(h("div", { class: "li-title", text: item.name }));
    const bits = [`${fmt.num(item.qty)} ${item.unit || "ea"} on hand`, `min ${fmt.num(item.min_qty)}`];
    if (item.location) bits.push(item.location);
    if (item.expires) bits.push(`expires ${fmt.date(item.expires, false)}`);
    main.appendChild(h("div", { class: "li-sub", text: bits.join(" · ") }));
    row.appendChild(main);
    if (low) row.appendChild(badge("LOW", "amber"));
    if (at) row.appendChild(badge(countdownText(at), at.getTime() < Date.now() ? "red" : "muted"));
    supplyList.appendChild(row);
  }
  grid.appendChild(panel({
    title: "Sustainment", icon: "box",
    sub: `${flagged.length} FLAGGED · ${inv.length} TRACKED`,
    tools: [btn("LOGISTICS", { size: "sm", onClick: () => { location.hash = "#/logistics"; } })],
    body: supplyList,
  }));

  return wrap;
}

/* ----------------------------------------------------------- system tab */

function systemTab(root, params, dash, r, sync, settings) {
  const wrap = h("div", { class: "col gap-14 mt-14" });
  const lib = dash.library || {};
  const sys = dash.system || {};
  const tasks = dash.tasks || [];
  const incidents = dash.incidents || [];
  const low = dash.low_stock || [];

  const stats = h("div", { class: "grid grid-4" });
  stats.appendChild(stat("Open tasks", String(tasks.length).padStart(2, "0"), "Mission list", tasks.some((t) => t.priority === "IMMEDIATE") ? "acc" : ""));
  stats.appendChild(stat("Incidents", String(incidents.length).padStart(2, "0"), "Unresolved", incidents.some((i) => i.severity === "CRITICAL") ? "acc" : ""));
  stats.appendChild(stat("Low stock", String(low.length).padStart(2, "0"), "Below minimum"));
  stats.appendChild(stat("Documents", fmt.num(lib.documents || 0, 0), `${fmt.num(lib.text_indexed || 0, 0)} full-text indexed`));
  stats.appendChild(stat("Battery", sys.battery_pct != null ? `${fmt.num(sys.battery_pct, 0)}%` : "—", sys.battery_plugged ? "external power" : "on battery"));
  stats.appendChild(stat("Vault", dash.vault?.unlocked ? "OPEN" : dash.vault?.configured ? "LOCKED" : "NOT SET", dash.vault?.configured ? "encrypted notes" : "configure it in SECURITY", dash.vault?.unlocked ? "acc" : ""));
  stats.appendChild(stat("SDR", dash.hardware?.hackrf?.connected ? "CONNECTED" : dash.hardware?.hackrf?.present ? "NO RADIO" : "NO TOOLS", "HackRF / receive first"));
  stats.appendChild(stat("Intel cache", fmt.ago(sync.last_success), `${sync.feed_ok ?? 0}/${sync.feed_total ?? 0} feeds · ${sync.critical_count ?? 0} critical`));
  wrap.appendChild(stats);

  const grid = h("div", { class: "panel-grid grid-2" });
  wrap.appendChild(grid);

  /* readiness detail */
  const readyBody = h("div", { class: "col gap-10" });
  const catRows = h("div", { class: "readiness-list" });
  for (const c of r.categories || []) {
    const row = h("div", { class: "readiness-row" });
    row.appendChild(h("span", { class: "rlabel", text: c.category }));
    const track = h("div", { class: "bar" });
    const fill = h("span", { text: "" });
    const sc = c.score == null ? 0 : Math.max(0, Math.min(100, Number(c.score)));
    fill.style.width = `${sc}%`;
    if (sc < 40) fill.classList.add("red");
    else if (sc < 60) fill.classList.add("amber");
    track.appendChild(fill);
    row.appendChild(track);
    row.appendChild(h("span", { class: "rval", text: `${Math.round(sc)}% · risk ${c.risk ?? "—"}` }));
    catRows.appendChild(row);
  }
  readyBody.appendChild(catRows);
  const signals = r.signals || [];
  if (signals.length) {
    const sigList = h("div", { class: "col gap-4" });
    for (const sig of signals.slice(0, 8)) {
      sigList.appendChild(h("div", { class: "signal-row" },
        badge(sig.category || "SIGNAL", "muted"),
        h("span", { text: sig.text })));
    }
    readyBody.appendChild(h("div", { class: "sep" }));
    readyBody.appendChild(h("div", { class: "micro muted upper", text: "OPERATIONAL SIGNALS" }));
    readyBody.appendChild(sigList);
  } else {
    readyBody.appendChild(h("div", { class: "small muted", text: "No operational risk signals detected." }));
  }
  readyBody.appendChild(h("div", { class: "separator-line" }));
  readyBody.appendChild(h("div", { class: "tiny muted",
    text: `Score ${r.score ?? "—"}/100 · ${r.band || "NO DATA"} · automated operational risk, not a forecast.` }));
  grid.appendChild(panel({
    title: "Readiness scorecard", sub: "AUTOMATED OPERATIONAL RISK", icon: "signal",
    body: readyBody,
  }));

  /* platform */
  const sysKv = h("div", { class: "kv" });
  for (const [k, v] of [
    ["Host", sys.hostname || "—"], ["CPU load", `${sys.load_1m ?? "—"} / ${sys.cpu_count ?? "—"} cores`],
    ["Memory", `${fmt.num(sys.memory_pct, 1)}% used`], ["Disk", `${fmt.num(sys.disk_pct, 1)}% used`],
    ["Disk free", fmt.bytes(sys.disk_free)], ["Uptime", fmt.duration(sys.uptime_s)],
    ["Data", sys.data_dir || "—"], ["DB", fmt.bytes(sys.db_bytes)],
  ]) {
    sysKv.appendChild(h("span", { class: "k", text: k }));
    sysKv.appendChild(h("span", { class: "v", text: String(v) }));
  }
  grid.appendChild(panel({ title: "Platform", icon: "cpu", body: sysKv }));

  /* almanac */
  const alm = dash.almanac;
  const almanac = h("div", { class: "almanac" });
  if (alm) {
    const rows = [
      ["SUNRISE", fmt.time(alm.sun.next_rise)], ["SUNSET", fmt.time(alm.sun.next_set)],
      ["CIVIL DAWN", fmt.time(alm.sun.civil_dawn)], ["CIVIL DUSK", fmt.time(alm.sun.civil_dusk)],
      ["MOONRISE", fmt.time(alm.moon.next_rise)], ["MOONSET", fmt.time(alm.moon.next_set)],
      ["ILLUMINATION", `${alm.moon.illumination_pct}%`], ["PHASE", alm.moon.phase_name],
      ["SUN ALT", `${alm.sun.altitude_deg}°`], ["SUN AZ", `${alm.sun.azimuth_deg}°`],
    ];
    for (const [k, v] of rows) {
      almanac.appendChild(h("div", { class: "k", text: k }));
      almanac.appendChild(h("div", { class: "v", text: v }));
    }
  } else {
    almanac.appendChild(h("div", { class: "small muted", text: "Astronomical almanac unavailable." }));
  }
  grid.appendChild(panel({
    title: "Almanac", sub: "LOCAL TIMES", icon: "sun",
    tools: [btn("NAV", { size: "sm", onClick: () => { location.hash = "#/nav"; } })],
    body: almanac,
  }));

  /* feeds */
  const feedWrap = h("div", { class: "col" });
  const fsummary = dash.feeds || { feeds: [], latest: [] };
  const feedRows = fsummary.feeds || [];
  if (!feedRows.length) {
    feedWrap.appendChild(emptyState("No feed state", "Feeds are optional and require network.", "cloud"));
  } else {
    const counts = { OK: 0, STALE: 0, ERROR: 0, NEVER: 0 };
    for (const f of feedRows) {
      const key = f.status === "OK" || f.status === "STALE" || f.status === "ERROR" ? f.status : "NEVER";
      counts[key] += 1;
    }
    feedWrap.appendChild(h("div", { class: "row wrap gap-6" },
      badge(`OK ${counts.OK}`, "green"),
      counts.STALE ? badge(`STALE ${counts.STALE}`, "amber") : null,
      counts.ERROR ? badge(`ERROR ${counts.ERROR}`, "red") : null,
      counts.NEVER ? badge(`NEVER ${counts.NEVER}`, "muted") : null,
      h("span", { class: "tiny muted", text: `${feedRows.length} configured` })));
    const notCurrent = feedRows.filter((f) => f.status !== "OK").slice(0, 8);
    if (notCurrent.length) {
      const statusList = h("div", { class: "feed-status mt-10" });
      for (const f of notCurrent) {
        statusList.appendChild(h("div", { class: "feed-status-row" },
          h("span", { class: `badge ${f.status === "ERROR" ? "red" : f.status === "STALE" ? "amber" : "muted"}`, text: f.status || "NEVER" }),
          h("span", { class: "grow truncate", text: f.name || f.id }),
          h("span", { class: "tiny muted nowrap", text: f.error ? String(f.error).slice(0, 32) : fmt.ago(f.fetched_at) })));
      }
      feedWrap.appendChild(statusList);
    }
    const latest = (fsummary.latest || []).slice(0, 5);
    if (latest.length) {
      const list = h("div", { class: "list mt-10" });
      for (const it of latest) {
        const row = h("div", { class: `list-item ${it.severity === "CRITICAL" ? "alert" : it.severity === "ALERT" ? "warn" : ""}`.trim() });
        const main = h("div", { class: "li-main" });
        main.appendChild(h("div", { class: "li-title truncate", text: it.title || "Feed item" }));
        main.appendChild(h("div", { class: "li-sub truncate", text: `${it.source || ""}${it.place ? ` · ${it.place}` : ""}${it.time ? ` · ${fmt.date(it.time)}` : ""}` }));
        row.appendChild(main);
        if (it.url) row.appendChild(h("a", { class: "badge cyan", href: it.url, target: "_blank", rel: "noopener noreferrer", text: "SOURCE" }));
        list.appendChild(row);
      }
      feedWrap.appendChild(list);
    } else {
      feedWrap.appendChild(h("div", { class: "small muted mt-10", text: "No cached items. Use REFRESH when a network is available." }));
    }
  }
  grid.appendChild(panel({
    title: "Intelligence feeds", sub: "CACHED · VERIFY WITH OFFICIAL SOURCES", icon: "globe",
    tools: [btn("REFRESH", { size: "sm", icon: "refresh", onClick: () => refreshFeeds(root, params) })],
    body: feedWrap,
  }));

  /* library */
  const libRows = h("div", { class: "kv" });
  libRows.appendChild(h("span", { class: "k", text: "Documents" })); libRows.appendChild(h("span", { class: "v", text: fmt.num(lib.documents || 0, 0) }));
  libRows.appendChild(h("span", { class: "k", text: "Full text" })); libRows.appendChild(h("span", { class: "v", text: fmt.num(lib.text_indexed || 0, 0) }));
  libRows.appendChild(h("span", { class: "k", text: "Index size" })); libRows.appendChild(h("span", { class: "v", text: fmt.bytes(lib.db_bytes || 0) }));
  libRows.appendChild(h("span", { class: "k", text: "Job" })); libRows.appendChild(h("span", { class: "v", text: lib.job?.message || "idle" }));
  libRows.appendChild(h("div", { class: "wide mt-10" },
    h("div", { class: "row" },
      btn("OPEN LIBRARY", { size: "sm", onClick: () => { location.hash = "#/library"; } }),
      btn("SEARCH", { size: "sm", tone: "ghost", onClick: () => { location.hash = "#/library"; } }))));
  grid.appendChild(panel({ title: "Document library", icon: "library", body: libRows }));

  /* data & security */
  const schema = dash.db_schema || {};
  const secRows = h("div", { class: "kv" });
  const secPairs = [
    ["Vault", dash.vault?.unlocked ? "OPEN" : dash.vault?.configured ? "LOCKED" : "NOT SET"],
    ["OPSEC", settings.opsec_mode ? "ON" : "OFF"],
    ["Database", schema.ok === false ? "INCOMPLETE" : "OK"],
    ["DB size", fmt.bytes(sys.db_bytes)],
    ["Auto-sync", sync.opsec ? "paused" : sync.enabled === false ? "off" : "on"],
    ["Last sync", sync.last_success ? fmt.date(sync.last_success) : "never"],
    ["Feed coverage", `${sync.feed_ok ?? 0}/${sync.feed_total ?? 0} cached`],
    ["Data dir", sys.data_dir || "—"],
  ];
  for (const [k, v] of secPairs) {
    secRows.appendChild(h("span", { class: "k", text: k }));
    secRows.appendChild(h("span", { class: "v wrap-any", text: String(v) }));
  }
  const secFoot = h("div", { class: "row wrap mt-10" },
    btn("SECURITY", { size: "sm", onClick: () => { location.hash = "#/security"; } }),
    btn("SETTINGS", { size: "sm", tone: "ghost", onClick: () => { location.hash = "#/settings"; } }));
  secRows.appendChild(h("div", { class: "wide" }, secFoot));
  grid.appendChild(panel({ title: "Data & security", icon: "lock", body: secRows }));

  /* external picture */
  const extRows = h("div", { class: "kv" });
  const dc = r.defcon || {};
  for (const [k, v] of [
    ["DEFCON", dc.level != null ? `${dc.level}${dc.codename ? ` · ${dc.codename}` : ""}` : "—"],
    ["Reported readiness", dc.readiness || "—"],
    ["Driver", dc.driver || "—"],
    ["Updated", dc.updated ? fmt.date(dc.updated) : "—"],
    ["Source", "defconlevel.com · OSINT estimate"],
    ["Status", dc.stale ? "STALE CACHE" : dc.error ? "ERROR" : "OK"],
  ]) {
    extRows.appendChild(h("span", { class: "k", text: k }));
    extRows.appendChild(h("span", { class: "v wrap-any", text: String(v) }));
  }
  grid.appendChild(panel({
    title: "External picture", sub: "OSINT · NOT A LOCAL SENSOR", icon: "globe",
    body: extRows,
  }));

  return wrap;
}

/* ------------------------------------------------------------- actions */

function position() {
  const s = store.settings || {};
  return { lat: s.lat, lon: s.lon, ele: s.elevation_m };
}

async function refreshFeeds(root, params) {
  toast("Refreshing public feeds — network required", "warn");
  try {
    const out = await api.post("/api/feeds/refresh", {});
    const ok = (out.results || []).filter((x) => x.status === "OK").length;
    toast(`Feeds refreshed: ${ok}/${(out.results || []).length} OK`);
    render(root, params);
  } catch (err) { toast(err.message || "Feed refresh failed", "error"); }
}

async function showBrief() {
  let text = "";
  try { text = await api.text("/api/brief"); }
  catch (err) { toast(err.message || "Brief unavailable", "error"); return; }
  const pre = h("pre", { class: "brief", text });
  modal({
    title: "Situation report",
    sub: "UNCLASSIFIED // FIELD OPERATIONS // GENERATED LOCALLY",
    wide: true, body: pre,
    actions: [
      btn("COPY", { onClick: () => { navigator.clipboard?.writeText(text).then(() => toast("Brief copied")).catch(() => toast("Copy failed", "error")); } }),
      btn("SAVE TO LOG", { icon: "save", tone: "ghost", onClick: async () => {
        const ok = await confirmDialog({
          title: "Save SITREP",
          message: "Save this server-generated report to the mission log? It will be tagged SITREP.",
          confirmText: "SAVE",
        });
        if (!ok) return;
        try {
          const res = await api.post("/api/brief/save", {});
          if (res && res.ok === false) throw new Error(res.error || "Could not save SITREP");
          toast("SITREP saved to mission log");
        } catch (err) { toast(err.message || "Could not save SITREP", "error"); }
      } }),
      btn("MARKDOWN", { icon: "download", onClick: () => {
        location.href = "/api/brief?format=md&download=true";
      } }),
      btn("DOWNLOAD", { icon: "download", onClick: () => {
        const blob = new Blob([text], { type: "text/plain" });
        const a = h("a", { href: URL.createObjectURL(blob), download: `darksec-sitrep-${new Date().toISOString().slice(0, 10)}.txt` });
        document.body.appendChild(a); a.click(); a.remove();
      } }),
      btn("PRINT", { icon: "print", tone: "primary", onClick: () => {
        const win = window.open("", "_blank", "width=820,height=900");
        if (!win) { toast("Popup blocked — use download", "warn"); return; }
        const safe = text.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
        win.document.write(`<!doctype html><title>NIGHTWATCH SITREP</title><style>body{font:12px/1.55 "Courier New",monospace;color:#111;background:#fff;padding:24px;white-space:pre-wrap}h1{font:600 16px/1.3 monospace;letter-spacing:.14em;border-bottom:2px solid #111;padding-bottom:8px}</style><h1>NIGHTWATCH // SITUATION REPORT</h1><pre>${safe}</pre>`);
        win.document.close();
        setTimeout(() => { win.focus(); win.print(); }, 250);
      } }),
    ],
  });
}
