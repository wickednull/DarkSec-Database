import { api } from "../api.js";
import { store } from "../store.js";
import {
  h, panel, stat, gauge, badge, btn, pageHead, alertStrip, emptyState, loading, fmt, toast,
  tabs, sectionTitle, input, select, field,
} from "../components.js";
import { feedBadge, severityBadge, positionConfidence, opsecActive } from "./shared.js?v=opsec-1";
import * as U from "../units.js";

const AUTO_MS = 90_000;
let autoTimer = null;
let autoBusy = false;
let activeTab = "overview";

const TAB_ITEMS = [
  { id: "overview", label: "OVERVIEW" },
  { id: "defcon", label: "DEFCON & COMMANDS" },
  { id: "conflict", label: "CONFLICT" },
  { id: "cyber", label: "CYBER & NEWS" },
  { id: "events", label: "EVENTS & HAZARDS" },
  { id: "sensors", label: "AIR & SPACE" },
];

/* Market trend pills: the arrow itself carries the direction colour so the
   signal reads at a glance even when the theme accent is not green. Duplicate
   labels such as "Oil" and "Oil (Brent)" are collapsed to one signal. */
function dedupeMarkets(markets) {
  const seen = new Set();
  return (markets || []).filter((m) => {
    const key = String(m.label || "").toLowerCase()
      .replace(/\([^)]*\)/g, " ")
      .replace(/[^a-z0-9]+/g, " ")
      .trim();
    if (!key) return true;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function marketSignal(m) {
  const trend = m.trend === "up" || m.trend === "down" ? m.trend : "flat";
  const arrow = trend === "up" ? "▲" : trend === "down" ? "▼" : "•";
  const meaning = trend === "up" ? "rising" : trend === "down" ? "falling" : "flat";
  const link = h("a", {
    class: `badge market-signal ${trend}`,
    href: m.url || "#",
    target: "_blank",
    rel: "noopener noreferrer",
    title: `${m.label || "Signal"} ${m.value || ""} — ${meaning}`,
  });
  link.appendChild(h("span", { text: `${m.label || "Signal"} ${m.value || ""} ` }));
  link.appendChild(h("span", { class: `market-arrow ${trend}`, "aria-label": meaning, text: arrow }));
  return link;
}

export async function render(root, params = {}) {
  if (params.tab && TAB_ITEMS.some((t) => t.id === params.tab)) activeTab = params.tab;
  if (autoTimer) { clearInterval(autoTimer); autoTimer = null; }
  root.replaceChildren(loading("READING GLOBAL INTELLIGENCE"));
  let data;
  try {
    data = await api.get("/api/intel/overview");
  } catch (err) {
    root.replaceChildren(h("div", { class: "callout danger", text: err.message }));
    return;
  }
  root.replaceChildren();

  const threat = data.threat || {};
  const events = data.events || [];
  const aircraft = data.aircraft || [];
  const satellites = data.satellites || [];
  const air = data.air_quality || null;
  const sun = data.sun || null;
  const criticalList = (data.feeds || []).flatMap((f) => (f.items || [])).filter(
    (i) => ["CRITICAL", "SEVERE", "EXTREME"].includes(String(i.severity || "INFO").toUpperCase()),
  ).filter((i) => {
    const _s = store.settings || {};
    const _lat = Number(_s.lat), _lon = Number(_s.lon);
    if (!Number.isFinite(_lat) || !Number.isFinite(_lon) || i.lat == null || i.lon == null) return true;
    const R = 6371;
    const toRad = (x) => x * Math.PI / 180;
    const dlat = toRad(i.lat - _lat), dlon = toRad(i.lon - _lon);
    const a = Math.sin(dlat / 2) ** 2 + Math.cos(toRad(_lat)) * Math.cos(toRad(i.lat)) * Math.sin(dlon / 2) ** 2;
    const d = 2 * R * Math.asin(Math.sqrt(a));
    return d <= 2000;
  });
  const war = data.war || [];
  const conflictLive = data.conflict_live || [];
  const conflictVerified = data.conflict_verified || [];
  const warSummary = data.war_summary || {};
  const neoSummary = data.neo_summary || null;
  const neoObjects = data.neo_objects || [];
  const conflictNews = data.conflict_news || [];
  const disasterNews = data.disaster_news || [];
  const covidStats = data.covid_stats || null;
  const diseaseSummary = data.disease_summary || null;
  const feeds = data.feeds || [];
  const threatBand = String(threat.band || "NO DATA");
  let defcon = null;
  try { defcon = await api.get("/api/defcon"); } catch (err) { defcon = { error: err.message }; }
  const positionInfo = positionConfidence(store.settings || {});
  const observer = opsecActive(store.settings) ? "OP//MASKED" : fmt.coord(store.settings?.lat, store.settings?.lon, 4);
  const feedById = Object.fromEntries(feeds.map((f) => [f.id, f]));

  root.appendChild(pageHead({
    kicker: "OPERATIONS // GLOBAL INTELLIGENCE",
    title: "Global Threat & Live Intel",
    desc: "Cached public-source intelligence organized by mission area. Live conflict media (GDELT), verified conflict (UCDP), cybersecurity news (The Hacker News), world news, hazards, aircraft, satellites and space weather are age-labeled and readable offline. Cached data is never presented as a live warning.",
    actions: [
      btn("REFRESH INTEL", { icon: "refresh", tone: "primary", onClick: refreshIntel }),
      btn("OPEN MAP", { icon: "map", onClick: () => { location.hash = "#/map"; } }),
      btn("FEED HEALTH", { icon: "globe", tone: "ghost", onClick: () => { location.hash = "#/settings?section=intel"; } }),
    ],
  }));

  const sync = data.sync || store.state.sync || {};
  const syncTone = sync.opsec ? "amber" : sync.online ? "green" : "red";
  const syncLabel = sync.opsec
    ? "LINK PAUSED · OPSEC"
    : sync.online
      ? (sync.enabled === false ? "ONLINE · AUTO-SYNC OFF" : "LIVE · AUTO-SYNC ON")
      : "OFFLINE · CACHED DATA";
  root.appendChild(h("div", { class: "row gap-8 wrap mt-8 items-center" },
    badge(syncLabel, syncTone),
    h("span", { class: "tiny muted", text: `Last successful refresh ${fmt.ago(sync.last_success)} · ${sync.feed_ok ?? "?"}/${sync.feed_total ?? "?"} feeds cached · view auto-refreshes every 90 s` })));

  if (criticalList.length || threatBand === "SEVERE" || threatBand === "ELEVATED") {
    root.appendChild(alertStrip(
      `${criticalList.length} critical cached intel item(s) · local threat index ${threat.score ?? 0}/100 (${threatBand}). Confirm with official sources before acting.`,
      criticalList.length ? "red" : "amber",
    ));
  }
  if (activeTab === "conflict" || activeTab === "overview") {
    if (!warSummary.newest_age_hours || warSummary.newest_age_hours > 6) {
      root.appendChild(alertStrip(
        warSummary.newest_age_hours
          ? `Newest conflict report is ${fmt.ago(warSummary.newest_time)} old. Treat the conflict picture as cached history, not a live warning; refresh feeds before relying on it.`
          : "No dated conflict reports are cached. Refresh while online; do not treat an empty panel as a quiet picture.",
        "amber",
      ));
    }
  }

  const tabBar = tabs(TAB_ITEMS, activeTab, (id) => {
    activeTab = id;
    try { history.replaceState(null, "", `#/intel?tab=${id}`); } catch {}
    render(root);
  });

  // DEFCON tracker panel — global level, all 14 command readiness alerts,
  // rapid-alert counts and market signals from defconlevel.com.
  if (defcon) {
    const lvl = Number.isFinite(defcon.level) ? defcon.level : null;
    const tone = defconTone(lvl);
    const label = lvl != null ? `DEFCON ${lvl}${defcon.codename ? ` (${defcon.codename})` : ""}` : "DEFCON ?";
    const stale = !!defcon.stale || !!defcon.error;
    const cmds = defcon.commands || [];
    const summary = defcon.command_summary || {};
    const body = h("div", { class: "col gap-8" });
    body.appendChild(h("div", { class: "row gap-8 wrap items-center" },
      badge(label, tone),
      badge(stale ? "STALE" : "LIVE", stale ? "amber" : "green"),
      defcon.readiness ? h("span", { class: "small", text: defcon.readiness }) : null,
      defcon.nuclear_risk != null ? badge(`NUCLEAR RISK ${defcon.nuclear_risk}`, Number(defcon.nuclear_risk) <= 2 ? "red" : Number(defcon.nuclear_risk) === 3 ? "amber" : "muted") : null,
      defcon.changed ? h("span", { class: "tiny muted", text: `Estimate last changed ${defcon.changed}` }) : null,
      defcon.updated ? h("span", { class: "tiny muted", text: `· data updated ${fmt.date(defcon.updated)}` }) : null,
      defcon.fetched_at ? h("span", { class: "tiny muted", text: `· checked ${fmt.ago(defcon.fetched_at)}` }) : null));
    if (defcon.error) {
      body.appendChild(h("div", { class: "callout small amber" },
        `Upstream fetch failed: ${defcon.error}. ` +
        (defcon.stale ? "Showing the last value this console received; use REFRESH to retry."
                      : "No value has been received yet; use REFRESH when the network is back.")));
    }
    if (defcon.driver) {
      body.appendChild(h("div", { class: "small" },
        h("b", { text: "Primary driver: " }),
        h("span", { text: defcon.driver })));
    }
    if (defcon.summary) body.appendChild(h("p", { class: "small muted", text: defcon.summary.slice(0, 600) }));
    if (cmds.length) {
      const counts = h("div", { class: "row wrap gap-6" });
      if (defcon.commands_raised != null && defcon.commands_total) {
        counts.appendChild(badge(`RAISED ${defcon.commands_raised}/${defcon.commands_total}`, summary.high || summary.severe ? "amber" : "muted"));
      }
      if (summary.severe) counts.appendChild(badge(`SEVERE ${summary.severe}`, "red"));
      if (summary.high) counts.appendChild(badge(`HIGH ${summary.high}`, "red"));
      if (summary.elevated) counts.appendChild(badge(`ELEVATED ${summary.elevated}`, "amber"));
      if (summary.monitoring) counts.appendChild(badge(`MONITORING ${summary.monitoring}`, "muted"));
      if (defcon.alerts_total_24h != null) counts.appendChild(badge(`24H ALERTS ${defcon.alerts_total_24h}`, "cyan"));
      body.appendChild(counts);
      const list = h("div", { class: "row wrap gap-6" });
      for (const c of cmds) {
        const ct = defconTone(c.level);
        const b = badge(`${c.name} · ${c.level != null ? `${c.level}${c.label ? ` ${c.label}` : ""}` : "?"}`, ct);
        b.title = [c.description, c.area].filter(Boolean).join(" · ") || c.name;
        list.appendChild(c.url ? h("a", { href: c.url, target: "_blank", rel: "noopener noreferrer", style: { textDecoration: "none" } }, b) : b);
      }
      body.appendChild(list);
      body.appendChild(h("div", { class: "tiny muted", text: `${cmds.length} commands tracked (${(cmds || []).filter((c) => c.category === "geographic").length} geographic, ${(cmds || []).filter((c) => c.category === "functional").length} functional, ${(cmds || []).filter((c) => c.category === "monitoring").length} monitoring). Readiness is the site's own per-command estimate, separate from the single DEFCON level.` }));
    }
    const markets = dedupeMarkets(defcon.market_signals);
    if (markets.length) {
      const mrow = h("div", { class: "row wrap gap-6 items-center" });
      mrow.appendChild(h("span", { class: "tiny muted", text: "MARKET SIGNALS" }));
      for (const m of markets) {
        mrow.appendChild(marketSignal(m));
      }
      body.appendChild(mrow);
    }
    if ((defcon.alerts || []).length) {
      body.appendChild(buildDefconAlertList(defcon, 3));
      if (activeTab !== "defcon") {
        body.appendChild(btn("OPEN DEFCON & COMMANDS", { size: "sm", icon: "shield", tone: "primary", onClick: () => { activeTab = "defcon"; render(root); } }));
      }
    }
    body.appendChild(h("div", { class: "tiny muted", text: "Official DEFCON levels are classified. Values are defconlevel.com's OSINT estimate, not government-confirmed. Readiness Alerts are that site's own per-command estimates. Verify with official channels." }));
    root.appendChild(panel({
      title: "DEFCON Tracker", icon: "shield",
      sub: "Global alert level, command readiness, rapid alerts and market signals",
      tools: [btn("REFRESH", { size: "sm", icon: "refresh", onClick: async () => {
        try { defcon = await api.post("/api/defcon/refresh"); render(root); }
        catch (err) { toast(err.message || "DEFCON refresh failed", "error"); }
      } })],
      body,
    }));
  }

  root.appendChild(h("div", { class: "mt-14" }, tabBar));

  const body = h("div", { class: "mt-14" });
  root.appendChild(body);

  if (activeTab === "overview") renderOverview(body);
  else if (activeTab === "defcon") renderDefcon(body);
  else if (activeTab === "conflict") renderConflict(body);
  else if (activeTab === "cyber") renderCyber(body);
  else if (activeTab === "events") renderEvents(body);
  else if (activeTab === "sensors") await renderSensors(body);

  root.appendChild(h("div", { class: "tiny dim mt-14", text: "INTEL SOURCES: The Hacker News (cybersecurity RSS), GDELT 2.0 (automated media coding), UCDP Candidate Events (monthly verified), OpenSky Network, CelesTrak (TLE/SGP4), NASA NEO/EONET, USGS, BBC/Al Jazeera/Guardian/France24/DW, International Crisis Group, Open-Meteo, NOAA SWPC, NWS, ReliefWeb, GDACS, WHO, Safecast, defconlevel.com (OSINT DEFCON estimate). Every item shows its age; cached snapshots are never live warnings." }));

  return () => {};

  function renderOverview(host) {
    const stats = h("div", { class: "grid grid-4" });
    stats.appendChild(stat("THREAT INDEX", String(threat.score ?? 0), threatBand, (threatBand === "SEVERE" || threatBand === "ELEVATED") ? "acc" : ""));
    stats.appendChild(stat("DEFCON", defcon?.level != null ? String(defcon.level) : "—",
      defcon?.codename ? `${defcon.codename} · OSINT` : "OSINT estimate",
      defcon?.level != null && defcon.level <= 2 ? "acc" : ""));
    stats.appendChild(stat("CRITICAL CACHED", String(criticalList.length).padStart(3, "0"), "across all feeds"));
    stats.appendChild(stat("CONFLICT EVENTS", String(conflictLive.length + conflictVerified.length).padStart(3, "0"), `${conflictVerified.length} verified · ${conflictLive.length} live media`));
    stats.appendChild(stat("CYBER HEADLINES", String((feedById.thehackernews?.items || []).length).padStart(3, "0"), "The Hacker News cached"));
    stats.appendChild(stat("WORLD EVENTS", String(events.length).padStart(3, "0"), "geocoded cached events"));
    stats.appendChild(stat("AIRCRAFT", String(aircraft.length).padStart(3, "0"), "OpenSky + local ADS-B"));
    stats.appendChild(stat("SATELLITES", String(satellites.length).padStart(3, "0"), "over observer (SGP4)"));
    if (neoSummary) stats.appendChild(stat("NEO OBJECTS", String(neoSummary.total || 0), `${neoSummary.hazardous || 0} hazardous`, neoSummary.threat_level === "HIGH" || neoSummary.threat_level === "CRITICAL" ? "acc" : ""));
    host.appendChild(stats);

    const grid = h("div", { class: "panel-grid grid-2 mt-14" });
    host.appendChild(grid);

    grid.appendChild(panel({
      title: "Global Threat Index",
      sub: "Local aggregation over cached live events",
      icon: "warning",
      cls: "span-2",
      body: h("div", { class: "col gap-10" },
        h("div", { class: "row gap-14 wrap" },
          gauge(threat.score ?? 0, threatBand),
          h("div", { class: "col gap-4" },
            badge("METHOD", "LOCAL_WEIGHTED"),
            h("div", { class: "kv compact" },
              ...[
                ["CRITICAL ITEMS", String(criticalList.length)],
                ["BAND", threatBand],
                ["DEFCON", defcon?.level != null ? `${defcon.level}${defcon.codename ? ` · ${defcon.codename}` : ""}` : "—"],
                ["TOP SOURCE", Object.entries(threat.by_source || {}).sort((a, b) => b[1] - a[1])[0]?.[0] || "—"],
                ["EVENTS NEAR OPERATOR", String(threat.near_count ?? 0)],
              ].flatMap(([k, v]) => [h("span", { class: "k", text: k }), h("span", { class: "v", text: v })]),
            ),
          ),
        ),
        h("div", { class: "tiny muted", text: `${threat.events_scoped ? `Location-weighted from ${observer} (${positionInfo.mapLabel})` : "Global cached view (set a valid position for local weighting)"}: severity, distance, recency and source credibility are applied. ${threat.near_count ?? 0} weighted event(s) within the near-operator window. Cached data only — verify before acting.` }),
        h("div", { class: "tiny muted", text: defcon?.level != null
          ? `DEFCON ${defcon.level}${defcon.codename ? ` (${defcon.codename})` : ""} — ${defcon.readiness || "OSINT estimate"}${defcon.driver ? ` · primary driver: ${defcon.driver}` : ""}. Source: defconlevel.com. This is a separate OSINT estimate; it is not folded into the local threat score.`
          : "DEFCON estimate unavailable." }),
        h("div", { class: "tiny muted", text: sun ? `SOLAR STATE ${Number(sun?.sun?.altitude_deg) > 0 ? "DAY" : "NIGHT"} · SUN ALT ${sun?.sun?.altitude_deg ?? "—"}° · NEXT RISE ${fmt.date(sun?.sun?.next_rise)} · NEXT SET ${fmt.date(sun?.sun?.next_set)}` : "SOLAR STATE UNKNOWN" }),
      ),
    }));

    grid.appendChild(panel({
      title: "Source Health",
      sub: "Feed freshness, DEFCON cache and manual refresh",
      icon: "wifi",
      cls: "span-2",
      tools: [
        btn("REFRESH ALL", { size: "sm", icon: "refresh", tone: "primary", onClick: refreshSources }),
        btn("OPEN FEED HEALTH", { size: "sm", icon: "globe", tone: "ghost", onClick: () => { location.hash = "#/settings?section=intel"; } }),
      ],
      body: buildSourceHealth(),
    }));

    const thn = feedById.thehackernews;
    if (thn) {
      grid.appendChild(panel({
        title: "Cybersecurity (The Hacker News)",
        sub: `${thn.count ?? 0} cached item(s) · ${feedBadge(thn.status).textContent || thn.status} · fetched ${fmt.ago(thn.fetched_at)}`,
        icon: "book",
        body: buildFeedItemList(thn, 5),
        tools: [btn("REFRESH", { size: "sm", tone: "ghost", onClick: () => refreshFeed(thn) })],
      }));
    }

    grid.appendChild(panel({
      title: "Conflict Snapshot",
      sub: `${warSummary.live ?? conflictLive.length} live media · ${warSummary.verified ?? conflictVerified.length} verified · newest ${warSummary.newest_time ? fmt.ago(warSummary.newest_time) : "unavailable"}`,
      icon: "alert",
      body: buildConflictSnapshot(),
      tools: [btn("OPEN TAB", { size: "sm", tone: "ghost", onClick: () => { activeTab = "conflict"; render(root); } })],
    }));
    const hazardFeeds = [feedById.nws_alerts, feedById.gdacs, feedById.usgs_quakes, feedById.eonet].filter(Boolean);
    if (hazardFeeds.length) {
      grid.appendChild(panel({
        title: "Official Alerts & Hazards",
        sub: "NWS alerts · GDACS disasters · USGS earthquakes · NASA EONET",
        icon: "warning",
        cls: "span-2",
        tools: [btn("OPEN TAB", { size: "sm", tone: "ghost", onClick: () => { activeTab = "events"; render(root); } })],
        body: h("div", { class: "grid grid-2 gap-10" }, ...hazardFeeds.map((f) => newsCard(f, 4))),
      }));
    }
  }

  function defconTone(level) {
    if (level == null || !Number.isFinite(Number(level))) return "muted";
    return Number(level) <= 2 ? "red" : Number(level) === 3 ? "amber" : "green";
  }

  function buildDefconAlertList(dd, limit = 10) {
    const alerts = (dd.alerts || []).slice(0, limit);
    const wrap = h("div", { class: "col gap-8" });
    const counts = dd.alert_counts || [];
    if (counts.length) {
      const chips = h("div", { class: "row wrap gap-6 items-center" });
      chips.appendChild(h("span", { class: "tiny muted", text: "LAST 24H" }));
      for (const c of counts) {
        chips.appendChild(h("a", {
          class: "badge muted", href: c.url, target: "_blank", rel: "noopener noreferrer",
          text: `${c.label} ${c.count}`,
        }));
      }
      wrap.appendChild(chips);
    }
    if (!alerts.length) {
      wrap.appendChild(h("div", { class: "small muted", text: "No rapid-alert rows were parsed. Open the source stream for the latest items." }));
    } else {
      const list = h("div", { class: "list" });
      for (const a of alerts) {
        const tone = a.priority === "high" ? "red" : a.priority === "notable" ? "amber" : "muted";
        const row = h("div", { class: `list-item ${a.priority === "high" ? "alert" : ""}` });
        const main = h("div", { class: "li-main" });
        main.appendChild(h("div", { class: "li-title", text: a.title || "Rapid alert" }));
        main.appendChild(h("div", { class: "li-sub", text: `${a.category || "Uncategorised"} · ${fmt.ago(a.published_at)}${a.priority ? ` · ${String(a.priority).toUpperCase()}` : ""}` }));
        row.appendChild(main);
        const tools = h("div", { class: "row gap-6 mt-6 wrap" });
        if (a.priority) tools.appendChild(badge(String(a.priority).toUpperCase(), tone));
        if (a.url) tools.appendChild(h("a", { class: "badge cyan", href: a.url, target: "_blank", rel: "noopener noreferrer", text: "READ" }));
        row.appendChild(tools);
        list.appendChild(row);
      }
      wrap.appendChild(list);
    }
    const meta = [];
    if (dd.alerts_total_24h != null) meta.push(`${dd.alerts_total_24h} rapid alerts in the last 24 hours`);
    if (dd.alerts_updated) meta.push(`stream updated ${fmt.ago(dd.alerts_updated)}`);
    if (meta.length) wrap.appendChild(h("div", { class: "tiny muted", text: `${meta.join(" · ")}. Weather notices dominate this feed; military, cyber and diplomatic rows are included when the site publishes them.` }));
    return wrap;
  }

  function buildDefconCommandGroups(dd) {
    const commands = dd.commands || [];
    const wrap = h("div", { class: "col gap-14" });
    const groups = [
      ["geographic", "Geographic commands", "Regional areas of responsibility."],
      ["functional", "Functional commands", "Worldwide functional domains."],
      ["monitoring", "Monitoring commands", "Defcon Level monitoring commands, not official U.S. combatant commands."],
    ];
    for (const [cat, title, note] of groups) {
      const items = commands.filter((c) => (c.category || "functional") === cat);
      if (!items.length) continue;
      const box = h("div", { class: "col gap-6" });
      box.appendChild(h("div", { class: "side-label", text: title }));
      box.appendChild(h("div", { class: "tiny muted", text: note }));
      const grid = h("div", { class: "defcon-command-grid" });
      for (const c of items) {
        const tone = defconTone(c.level);
        const levelText = c.level != null ? `${c.level}${c.label ? ` ${c.label}` : ""}` : "—";
        const card = h("div", { class: `defcon-command ${tone}` },
          h("div", { class: "row gap-6 items-center wrap" },
            h("b", { class: "defcon-command-name", text: c.name || c.slug || "Command" }),
            badge(levelText, tone)),
          h("div", { class: "tiny muted", text: [c.description, c.area].filter(Boolean).join(" · ") || "Area of responsibility not published" }),
          h("div", { class: "row gap-6 mt-4 items-center" },
            badge(c.monitoring ? "MONITORING" : "COMMAND", "muted"),
            c.url ? h("a", { class: "badge cyan", href: c.url, target: "_blank", rel: "noopener noreferrer", text: "SOURCE" }) : null));
        grid.appendChild(card);
      }
      box.appendChild(grid);
      wrap.appendChild(box);
    }
    if (!commands.length) {
      wrap.appendChild(emptyState("No command readiness parsed", "The live page did not contain command cards. Use REFRESH to retry while online.", "shield"));
    }
    return wrap;
  }

  function buildDefconReadinessScale(dd) {
    const scale = dd.readiness_scale || [];
    if (!scale.length) return h("div", { class: "small muted", text: "Readiness scale unavailable." });
    const list = h("div", { class: "col gap-6" });
    for (const row of scale) {
      list.appendChild(h("div", { class: "row gap-8 items-start" },
        badge(`${row.level} ${row.label}`, defconTone(row.level)),
        h("div", { class: "small muted", text: row.definition || "" })));
    }
    return list;
  }

  function buildDefconMarkets(dd) {
    const markets = dedupeMarkets(dd.market_signals);
    if (!markets.length) return h("div", { class: "small muted", text: "No market signals parsed from the current-level page." });
    const list = h("div", { class: "col gap-6" });
    for (const m of markets) {
      list.appendChild(h("div", { class: "row gap-8 items-center" },
        marketSignal(m),
        h("span", { class: "tiny muted", text: m.trend === "up" ? "rising" : m.trend === "down" ? "falling" : "flat" })));
    }
    return list;
  }

  function renderDefcon(host) {
    host.appendChild(sectionTitle("DEFCON & Combatant Command Readiness",
      "Global OSINT estimate, all 14 tracked commands, rapid alerts and market signals from defconlevel.com"));
    if (!defcon || (defcon.level == null && !(defcon.commands || []).length)) {
      host.appendChild(emptyState("DEFCON data unavailable",
        "Use REFRESH while online, or read the cached value on the overview tab.", "shield"));
      return;
    }
    const lvl = Number.isFinite(defcon.level) ? defcon.level : null;
    const summary = defcon.command_summary || {};
    const stats = h("div", { class: "grid grid-4 mt-10" });
    stats.appendChild(stat("GLOBAL DEFCON", lvl != null ? String(lvl) : "—",
      defcon.codename || "OSINT estimate", lvl != null && lvl <= 2 ? "acc" : ""));
    stats.appendChild(stat("COMMANDS RAISED",
      `${defcon.commands_raised ?? "—"}/${defcon.commands_total ?? "—"}`,
      `${summary.high || 0} high · ${summary.severe || 0} severe`));
    stats.appendChild(stat("ELEVATED", String(summary.elevated || 0).padStart(2, "0"), "readiness level 3"));
    stats.appendChild(stat("24H RAPID ALERTS", String(defcon.alerts_total_24h ?? "—"), "military · cyber · weather"));
    stats.appendChild(stat("NUCLEAR RISK", defcon.nuclear_risk != null ? String(defcon.nuclear_risk) : "—", "site assessment", defcon.nuclear_risk != null && defcon.nuclear_risk <= 2 ? "acc" : ""));
    stats.appendChild(stat("TRACKED COMMANDS", String(summary.total || (defcon.commands || []).length).padStart(2, "0"), `${summary.monitoring || 0} monitoring`));
    host.appendChild(stats);

    const estimate = h("div", { class: "col gap-6 mt-14" });
    estimate.appendChild(h("div", { class: "row gap-8 wrap items-center" },
      badge(defconTone(lvl) === "muted" ? "STALE / UNKNOWN" : `DEFCON ${lvl}`, defconTone(lvl)),
      defcon.readiness ? h("span", { class: "small", text: defcon.readiness }) : null,
      defcon.changed ? h("span", { class: "tiny muted", text: `Estimate last changed ${defcon.changed}` }) : null,
      defcon.fetched_at ? h("span", { class: "tiny muted", text: `checked ${fmt.ago(defcon.fetched_at)}` }) : null));
    if (defcon.driver) estimate.appendChild(h("div", { class: "small" }, h("b", { text: "Primary driver: " }), defcon.driver));
    if (defcon.summary) estimate.appendChild(h("p", { class: "small muted", text: defcon.summary }));
    estimate.appendChild(h("div", { class: "tiny muted", text: "Official DEFCON levels are classified. This is defconlevel.com's OSINT estimate and per-command Readiness Alerts are the site's own estimates, not government-confirmed. Verify with official channels." }));
    host.appendChild(panel({ title: "Current Estimate", icon: "shield", body: estimate }));

    const grid = h("div", { class: "panel-grid grid-2 mt-14" });
    grid.appendChild(panel({
      title: "Command Readiness",
      sub: `${(defcon.commands || []).length} commands tracked · per-command OSINT estimates`,
      icon: "shield",
      cls: "span-2",
      body: buildDefconCommandGroups(defcon),
      tools: [btn("OPEN COMMANDS PAGE", { size: "sm", icon: "link", tone: "ghost", onClick: () => window.open("https://www.defconlevel.com/commands", "_blank", "noopener") })],
    }));
    grid.appendChild(panel({
      title: "Defconlevel Rapid Alerts",
      sub: defcon.alerts_total_24h != null ? `${defcon.alerts_total_24h} in the last 24 hours` : "Latest parsed rows",
      icon: "alert",
      cls: "span-2",
      body: buildDefconAlertList(defcon, 20),
    }));
    grid.appendChild(panel({
      title: "Readiness Scale",
      sub: "5 (Normal) to 1 (Severe)",
      icon: "info",
      body: buildDefconReadinessScale(defcon),
    }));
    grid.appendChild(panel({
      title: "Market Signals",
      sub: "Site-tracked oil, gold, gas and rates",
      icon: "signal",
      body: buildDefconMarkets(defcon),
    }));
    host.appendChild(grid);
  }

  function buildSourceHealth() {
    const counts = { OK: 0, STALE: 0, ERROR: 0, NEVER: 0 };
    for (const f of feeds) {
      const status = String(f.status || "NEVER").toUpperCase();
      counts[status] = (counts[status] || 0) + 1;
    }
    const summary = h("div", { class: "row wrap gap-6 items-center" });
    summary.append(
      badge(`OK ${counts.OK}`, counts.OK ? "green" : "muted"),
      badge(`STALE ${counts.STALE}`, counts.STALE ? "amber" : "muted"),
      badge(`ERROR ${counts.ERROR}`, counts.ERROR ? "red" : "muted"),
      badge(`NEVER ${counts.NEVER}`, counts.NEVER ? "muted" : "green"),
      badge(`DEFCON ${defcon?.level != null ? defcon.level : "?"}`, defconTone(defcon?.level)),
      badge(defcon?.error ? "DEFCON CACHED" : "DEFCON CACHE OK", defcon?.error ? "amber" : "green"),
    );
    const problemFeeds = feeds
      .filter((f) => !["OK"].includes(String(f.status || "NEVER").toUpperCase()))
      .sort((a, b) => String(a.status).localeCompare(String(b.status)) || String(a.name).localeCompare(String(b.name)))
      .slice(0, 8);
    const list = h("div", { class: "list mt-8" });
    if (!problemFeeds.length) {
      list.appendChild(h("div", { class: "callout small", text: "All registered sources are within their freshness window. Cached data still needs verification before acting." }));
    } else {
      for (const f of problemFeeds) {
        const status = String(f.status || "NEVER").toUpperCase();
        const tone = status === "ERROR" ? "red" : status === "STALE" ? "amber" : "muted";
        const row = h("div", { class: "list-item" });
        const main = h("div", { class: "li-main" });
        main.appendChild(h("div", { class: "li-title", text: f.name || f.id }));
        const bits = [String(f.kind || "").toUpperCase(), `${f.count ?? 0} item(s)`, `fetched ${fmt.ago(f.fetched_at)}`];
        if (f.stale_reason) bits.push(`stale: ${f.stale_reason}`);
        main.appendChild(h("div", { class: "li-sub", text: bits.filter(Boolean).join(" · ") }));
        if (f.error) main.appendChild(h("div", { class: "li-sub", style: { color: "var(--red)" }, text: String(f.error).slice(0, 180) }));
        row.appendChild(main);
        const tools = h("div", { class: "row gap-6 wrap" });
        tools.appendChild(badge(status, tone));
        tools.appendChild(btn("TEST", { size: "sm", tone: "ghost", icon: "refresh", onClick: () => refreshFeed(f) }));
        row.appendChild(tools);
        list.appendChild(row);
      }
    }
    const note = h("div", { class: "tiny muted mt-8", text: "A feed showing STALE or NEVER is not a quiet picture. Refresh requires network; cached rows remain readable offline and are never presented as live warnings. Critical rows still count toward the local threat index." });
    return h("div", { class: "col" }, summary, list, note);
  }

  async function refreshSources() {
    toast("Refreshing feeds and DEFCON estimate", "warn");
    const [feedRes, defconRes] = await Promise.allSettled([
      api.post("/api/feeds/refresh", {}),
      api.post("/api/defcon/refresh"),
    ]);
    if (defconRes.status === "fulfilled") defcon = defconRes.value;
    const results = feedRes.status === "fulfilled" ? (feedRes.value.results || []) : [];
    const ok = results.filter((r) => r.status === "OK").length;
    const problems = [];
    if (feedRes.status === "rejected") problems.push(feedRes.reason?.message || "feeds failed");
    if (defconRes.status === "rejected") problems.push(defconRes.reason?.message || "DEFCON failed");
    if (problems.length) toast(`Partial refresh: ${problems.join("; ")}`, "warn");
    else toast(`Sources refreshed: ${ok}/${results.length} feeds OK · DEFCON ${defcon?.level ?? "?"}`);
    render(root);
  }

  function buildConflictSnapshot() {
    const rows = [...(conflictLive || []).slice(0, 2).map((x) => ({ ...x, _kind: "live" })),
      ...(conflictVerified || []).slice(0, 2).map((x) => ({ ...x, _kind: "verified" })),
      ...(war || []).slice(0, 2).map((x) => ({ ...x, _kind: "headline" }))];
    if (!rows.length) return emptyState("No conflict reporting cached", "Refresh intel feeds while online.", "globe");
    const list = h("div", { class: "list" });
    for (const it of rows) {
      const row = h("div", { class: `list-item ${it.severity === "CRITICAL" ? "alert" : ""}` });
      const main = h("div", { class: "li-main" });
      main.appendChild(h("div", { class: "li-title", text: it.title || "Item" }));
      main.appendChild(h("div", { class: "li-sub", text: `${it._kind === "verified" ? "UCDP" : it._kind === "live" ? "GDELT" : (it.source || "headline")} · ${fmt.ago(it.time)}` }));
      row.appendChild(main);
      if (it.url) row.appendChild(h("a", { class: "badge cyan", href: it.url, target: "_blank", rel: "noopener noreferrer", text: "SOURCE" }));
      list.appendChild(row);
    }
    return list;
  }

  function renderConflict(host) {
    host.appendChild(sectionTitle("Conflict & War Intelligence", "GDELT media reports, UCDP verified events, defense reporting and humanitarian analysis"));
    const grid = h("div", { class: "panel-grid grid-2 mt-10" });
    host.appendChild(grid);

    grid.appendChild(panel({
      title: "Conflict Reporting",
      sub: `${warSummary.live ?? conflictLive.length} live media · ${warSummary.verified ?? conflictVerified.length} verified · ${warSummary.headlines ?? war.length} headlines · newest ${warSummary.newest_time ? fmt.ago(warSummary.newest_time) : "unavailable"}`,
      icon: "alert",
      cls: "span-2",
      body: buildWar(war),
    }));

    if (conflictNews.length > 0) {
      grid.appendChild(panel({
        title: "Conflict News (NewsAPI)",
        sub: `${conflictNews.length} real-time conflict stories`,
        icon: "alert",
        body: buildNews(conflictNews),
      }));
    }

    const warFeedIds = ["bbc_middle_east", "twz_defense", "breaking_defense", "defense_one", "long_war_journal", "war_on_the_rocks"];
    const warFeeds = warFeedIds.map((id) => feedById[id]).filter(Boolean);
    if (warFeeds.length) {
      grid.appendChild(panel({
        title: "Defense & War Reporting",
        sub: "Specialized conflict and defense sources (cached)",
        icon: "alert",
        cls: "span-2",
        body: h("div", { class: "grid grid-2 gap-10" }, ...warFeeds.map((f) => newsCard(f, 4))),
      }));
    }

    const analysisFeeds = ["reliefweb", "crisisgroup"].map((id) => feedById[id]).filter(Boolean);
    if (analysisFeeds.length) {
      grid.appendChild(panel({
        title: "Humanitarian & Conflict Analysis",
        sub: "ReliefWeb updates and International Crisis Group analysis",
        icon: "globe",
        cls: "span-2",
        body: h("div", { class: "grid grid-2 gap-10" }, ...analysisFeeds.map((f) => newsCard(f, 4))),
      }));
    }
  }

  function renderCyber(host) {
    host.appendChild(sectionTitle("Cybersecurity & World News", "The Hacker News RSS and general world-news wires"));
    const grid = h("div", { class: "panel-grid grid-2 mt-10" });
    host.appendChild(grid);

    const thn = feedById.thehackernews;
    grid.appendChild(panel({
      title: "The Hacker News",
      sub: thn ? `Cybersecurity RSS · ${thn.count ?? 0} cached · fetched ${fmt.ago(thn.fetched_at)} · ${thn.status || "?"}` : "Feed not yet cached",
      icon: "book",
      cls: "span-2",
      tools: thn ? [btn("REFRESH", { size: "sm", tone: "ghost", onClick: () => refreshFeed(thn) })] : [],
      body: thn ? buildFeedItemList(thn, 12, { showSummary: true }) : emptyState("The Hacker News feed is not cached yet", "Refresh intel while online to ingest https://feeds.feedburner.com/TheHackersNews.", "book"),
    }));

    const worldFeedIds = ["bbc_world", "guardian_world", "aljazeera_world", "france24_world", "dw_news"];
    const worldFeeds = worldFeedIds.map((id) => feedById[id]).filter(Boolean);
    if (worldFeeds.length) {
      grid.appendChild(panel({
        title: "World News Feeds",
        sub: "General international reporting · headlines are age-labeled",
        icon: "globe",
        cls: "span-2",
        body: h("div", { class: "grid grid-2 gap-10" }, ...worldFeeds.map((f) => newsCard(f, 4))),
      }));
    }
  }

  function renderEvents(host) {
    host.appendChild(sectionTitle("Global Events & Hazards", "Geocoded cached events, near-earth objects, and disease tracking"));
    const grid = h("div", { class: "panel-grid grid-2 mt-10" });
    host.appendChild(grid);

    const hazardEvents = (events || []).filter((ev) =>
      ev.kind !== "conflict" && ev.feed_id !== "gdelt_conflict" && ev.feed_id !== "ucdp_candidate");
    grid.appendChild(panel({
      title: "Global Hazard Events",
      sub: `${hazardEvents.length} cached hazard event(s) with coordinates · conflict events are in the Conflict tab`,
      icon: "globe",
      cls: "span-2",
      body: buildEvents(hazardEvents),
    }));

    const rsoe = feedById.rsoe_edis;
    if (rsoe) {
      grid.appendChild(panel({
        title: "RSOE EDIS Disaster Events",
        sub: `Global hazard monitor · ${rsoe.count ?? 0} cached · fetched ${fmt.ago(rsoe.fetched_at)} · ${rsoe.status || "?"}`,
        icon: "alert",
        cls: "span-2",
        tools: [btn("REFRESH", { size: "sm", tone: "ghost", onClick: () => refreshFeed(rsoe) })],
        body: rsoe.count
          ? buildRsoePanel(rsoe)
          : emptyState("RSOE EDIS not cached yet", "Refresh intel while online to ingest https://rsoe-edis.org/eventList.", "alert"),
      }));
    }

    const officialHazards = [feedById.nws_alerts, feedById.usgs_quakes, feedById.gdacs, feedById.eonet].filter(Boolean);
    if (officialHazards.length) {
      grid.appendChild(panel({
        title: "Official Alerts, Earthquakes & Disaster Hazards",
        sub: "NWS · USGS · GDACS · NASA EONET — cached public feeds",
        icon: "warning",
        cls: "span-2",
        body: h("div", { class: "grid grid-2 gap-10" }, ...officialHazards.map((f) => newsCard(f, 4))),
      }));
    }

    if (disasterNews.length > 0) {
      grid.appendChild(panel({
        title: "Disaster News (NewsAPI)",
        sub: `${disasterNews.length} real-time disaster stories`,
        icon: "alert",
        cls: "span-2",
        body: buildNews(disasterNews),
      }));
    }

    const cbrnFeeds = [feedById.smithsonian_volcano, feedById.safecast].filter(Boolean);
    if (cbrnFeeds.length) {
      grid.appendChild(panel({
        title: "Volcano & Radiation",
        sub: "Smithsonian volcanic activity and Safecast radiation reports",
        icon: "alert",
        cls: "span-2",
        body: h("div", { class: "grid grid-2 gap-10" }, ...cbrnFeeds.map((f) => newsCard(f, 4))),
      }));
    }

    const healthFeeds = [feedById.who_don].filter(Boolean);
    if (healthFeeds.length) {
      grid.appendChild(panel({
        title: "Health & Outbreaks",
        sub: "WHO news and outbreak reporting",
        icon: "biohazard",
        cls: "span-2",
        body: h("div", { class: "grid grid-2 gap-10" }, ...healthFeeds.map((f) => newsCard(f, 4))),
      }));
    }

    if (neoSummary) {
      grid.appendChild(panel({
        title: "Near-Earth Objects (NASA)",
        sub: `${neoSummary.total} objects · ${neoSummary.hazardous} hazardous · max threat ${neoSummary.max_threat_score ?? 0}/100 (${neoSummary.threat_level || "UNKNOWN"})`,
        icon: "alert",
        body: buildNEO(neoObjects),
      }));
    }

    if (covidStats && Object.keys(covidStats).length > 0) {
      grid.appendChild(panel({
        title: "Disease Tracking (COVID-19)",
        sub: `Active outbreaks: ${diseaseSummary?.active_outbreaks || 0} · Severity: ${covidStats.severity || "UNKNOWN"}`,
        icon: "biohazard",
        body: buildDisease(covidStats),
      }));
    }
  }

  async function renderSensors(host) {
    host.appendChild(sectionTitle("Air, Space & Environment", "Public and local aircraft positions, satellite passes, and air quality"));
    const grid = h("div", { class: "panel-grid grid-2 mt-10" });
    host.appendChild(grid);

    grid.appendChild(panel({
      title: "Aircraft (OpenSky + local ADS-B)",
      sub: `${aircraft.length} cached position(s)`,
      icon: "satellite",
      body: buildAircraft(aircraft),
    }));

    grid.appendChild(panel({
      title: "Satellite Watch (CelesTrak TLE)",
      sub: `SGP4 prediction for observer ${observer} · ${positionInfo.mapLabel}`,
      icon: "satellite",
      body: buildSats(satellites),
    }));

    grid.appendChild(panel({
      title: "Future Satellite Pass Planner",
      sub: `Next passes above 10° · observer ${observer}`,
      icon: "satellite",
      cls: "span-2",
      body: buildPassPlanner(),
    }));

    const airBody = air ? h("div", { class: "col gap-4" },
      h("div", { class: "big-num", text: String(air.aqi ?? "—") }),
      h("div", { class: "tiny muted", text: `AQI ${air.aqi ?? "—"} · ${air.category || "UNKNOWN"} · ${air.source || ""} · fetched ${fmt.ago(air.time)}` }),
      h("div", { class: "small muted", text: "Air quality layer refreshes while online; cached snapshot remains readable offline." }),
    ) : h("div", { class: "small muted", text: "No air quality snapshot cached. Refresh while online." });
    grid.appendChild(panel({
      title: "Air Quality (Open-Meteo)",
      sub: "US AQI snapshot",
      icon: "wind",
      cls: "span-2",
      body: airBody,
    }));
    const kpFeed = feedById.swpc_kp;
    const scalesFeed = feedById.swpc_scales;
    if (kpFeed || scalesFeed) {
      grid.appendChild(panel({
        title: "Space Weather (NOAA SWPC)",
        sub: "Planetary K-index and NOAA space-weather scales",
        icon: "sun",
        cls: "span-2",
        body: h("div", { class: "grid grid-2 gap-10" }, ...[kpFeed, scalesFeed].filter(Boolean).map((f) => newsCard(f, 5))),
      }));
    }
  }

  async function refreshIntel() {
    toast("Refreshing public intel feeds", "warn");
    try {
      const out = await api.post("/api/intel/refresh", {});
      const ok = (out.results || []).filter((r) => r.status === "OK").length;
      toast(`Intel refresh: ${ok}/${(out.results || []).length} source(s) OK`);
      render(root);
    } catch (err) { toast(err.message || "Intel refresh failed", "error"); }
  }

  function buildFeedItemList(f, limit = 8, opts = {}) {
    const wrap = h("div", { class: "col gap-6" });
    const items = f.items || [];
    if (!items.length) {
      wrap.appendChild(emptyState("No cached items", f.error ? String(f.error) : "Refresh while online to fetch items.", "book"));
      return wrap;
    }
    const list = h("div", { class: "list" });
    if (opts.scroll) Object.assign(list.style, { maxHeight: "440px", overflow: "auto" });
    for (const it of items.slice(0, limit)) {
      const row = h("div", { class: "list-item" });
      const main = h("div", { class: "li-main" });
      main.appendChild(h("div", { class: "li-title", text: it.title || "Feed item" }));
      const meta = [f.name, fmt.ago(it.time)].filter(Boolean).join(" · ");
      main.appendChild(h("div", { class: "li-sub", text: meta }));
      if (opts.showSummary && it.summary) {
        main.appendChild(h("div", { class: "li-sub", text: String(it.summary).slice(0, 180) + (String(it.summary).length > 180 ? "…" : "") }));
      }
      row.appendChild(main);
      const tools = h("div", { class: "row gap-6 mt-6 wrap" });
      if (it.category) tools.appendChild(badge(it.category, "muted"));
      if (it.time) tools.appendChild(badge(fmt.ago(it.time), "muted"));
      if (it.url) tools.appendChild(h("a", { class: "badge cyan", href: it.url, target: "_blank", rel: "noopener noreferrer", text: "READ" }));
      row.appendChild(tools);
      list.appendChild(row);
    }
    wrap.appendChild(list);
    return wrap;
  }

  function buildRsoePanel(f) {
    const wrap = h("div", { class: "col gap-8" });
    const items = f.items || [];
    if (!items.length) {
      wrap.appendChild(emptyState("RSOE EDIS not cached yet", "Refresh intel while online to ingest https://rsoe-edis.org/eventList.", "alert"));
      return wrap;
    }
    const counts = {};
    for (const it of items) {
      const cat = it.category || "Uncategorized";
      counts[cat] = (counts[cat] || 0) + 1;
    }
    const cats = Object.entries(counts).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    const sel = select([
      { value: "", label: `All categories (${items.length})` },
      ...cats.map(([cat, n]) => ({ value: cat, label: `${cat} (${n})` })),
    ], "");
    const host = h("div");
    const renderList = () => {
      const filtered = sel.value ? items.filter((it) => (it.category || "Uncategorized") === sel.value) : items;
      host.replaceChildren(buildFeedItemList({ ...f, items: filtered }, filtered.length, { showSummary: true, scroll: true }));
    };
    sel.addEventListener("change", renderList);
    wrap.append(sel, host);
    renderList();
    return wrap;
  }

  function buildAircraft(items) {
    const wrap = h("div", { class: "col" });
    if (!items.length) {
      wrap.appendChild(emptyState("No aircraft positions cached", "Start the ADS-B receiver or refresh while online to pull public OpenSky positions.", "satellite"));
      return wrap;
    }
    const list = h("div", { class: "list" });
    for (const a of items.slice(0, 12)) {
      const main = h("div", { class: "li-main" });
      main.appendChild(h("div", { class: "li-title", text: a.callsign || a.title || "?" }));
      main.appendChild(h("div", { class: "li-sub", text: `ALT ${U.altM(a.alt_m)} · SPD ${U.speedKmh(a.speed_kmh)} · HDG ${a.heading_deg != null ? Math.round(a.heading_deg) + "\u00b0" : "—"}${a.source ? ` · ${a.source}` : ""}` }));
      const row = h("div", { class: "list-item" });
      row.appendChild(main);
      list.appendChild(row);
    }
    wrap.appendChild(list);
    return wrap;
  }

  function buildSats(items) {
    const wrap = h("div", { class: "col" });
    if (!items.length) {
      wrap.appendChild(emptyState("No satellite overhead passes cached", "Requires CelesTrak TLE refresh and network. Propagation is SGP4.", "satellite"));
      return wrap;
    }
    const list = h("div", { class: "list" });
    for (const s of items.slice(0, 8)) {
      const row = h("div", { class: "list-item" });
      const main = h("div", { class: "li-main" });
      main.appendChild(h("div", { class: "li-title", text: `${s.name} (NORAD ${s.norad})` }));
      main.appendChild(h("div", { class: "li-sub", text: `ALT ${U.altKm(s.alt_km)} · ELEV ${Math.round(s.elevation_deg)} deg over observer` }));
      row.appendChild(main);
      list.appendChild(row);
    }
    wrap.appendChild(list);
    return wrap;
  }

  function buildPassPlanner() {
    const body = h("div", { class: "col gap-8" });
    const windowCtl = select([
      { value: "6", label: "Next 6 hours" },
      { value: "12", label: "Next 12 hours" },
      { value: "24", label: "Next 24 hours" },
    ], "12");
    const filter = input({ type: "search", placeholder: "ISS, NOAA 19, METEOR, 25544…" });
    const results = h("div", { class: "col gap-6" });
    const run = () => loadPasses(results, windowCtl.value, filter.value.trim());
    const controls = h("div", { class: "row wrap gap-10 items-end" },
      field("Window", windowCtl),
      field("Name / NORAD filter", filter),
      btn("PREDICT", { size: "sm", tone: "primary", icon: "refresh", onClick: run }));
    filter.addEventListener("keydown", (e) => { if (e.key === "Enter") run(); });
    windowCtl.addEventListener("change", run);
    body.append(controls, results);
    setTimeout(run, 40);
    return body;
  }

  async function loadPasses(target, hours = "12", query = "") {
    target.replaceChildren(loading("COMPUTING SGP4 PASSES"));
    try {
      const params = new URLSearchParams({ hours: String(hours), min_elevation: "10", limit: "30" });
      if (query) params.set("q", query);
      const out = await api.get(`/api/intel/satellite-passes?${params.toString()}`);
      const items = out.items || [];
      if (!target.isConnected) return;
      target.replaceChildren();
      if (!items.length) {
        target.appendChild(emptyState("No passes above 10° in this window",
          "Refresh CelesTrak TLEs while online, widen the window, or search a specific satellite. The planner uses the cached catalogue; it does not fetch on demand.",
          "satellite"));
        return;
      }
      const list = h("div", { class: "list" });
      for (const p of items) {
        const row = h("div", { class: "list-item" });
        const main = h("div", { class: "li-main" });
        main.appendChild(h("div", { class: "li-title", text: `${p.name} (NORAD ${p.norad})` }));
        main.appendChild(h("div", { class: "li-sub", text: `rise ${fmt.time(p.rise)} · peak ${fmt.time(p.peak)} · set ${p.set ? fmt.time(p.set) : "ongoing"} · ${p.duration_min} min · azimuth ${Math.round(p.azimuth_deg)}°` }));
        row.appendChild(main);
        row.appendChild(badge(`MAX ${Math.round(p.max_elevation_deg)}°`, p.max_elevation_deg >= 45 ? "green" : p.max_elevation_deg >= 25 ? "amber" : "muted"));
        if (p.ongoing) row.appendChild(badge("IN VIEW", "cyan"));
        list.appendChild(row);
      }
      target.appendChild(list);
      target.appendChild(h("div", { class: "tiny dim mt-6",
        text: "Predicted from cached TLEs; times shown in device local time. Recheck before a capture and use a freshly downloaded TLE for precision pointing." }));
    } catch (err) {
      if (target.isConnected) target.replaceChildren(h("div", { class: "callout danger small", text: err.message || "Pass prediction failed" }));
    }
  }

  function buildWar(items) {
    const wrap = h("div", { class: "col gap-14" });
    const live = conflictLive || [];
    const verified = conflictVerified || [];
    if (!items.length && !live.length && !verified.length) {
      wrap.appendChild(emptyState("No current conflict reporting cached", "Refresh intel feeds while online. An empty panel is not evidence that a conflict is quiet.", "globe"));
      return wrap;
    }

    function section(title, note, rows, kind) {
      const box = h("div", { class: "col gap-4" });
      box.appendChild(h("div", { class: "side-label", text: title }));
      box.appendChild(h("div", { class: "tiny muted", text: note }));
      const list = h("div", { class: "list" });
      for (const it of rows) {
        const ageH = Number(it.age_hours);
        const ageTone = !Number.isFinite(ageH) ? "amber" : ageH > 72 ? "amber" : "green";
        const row = h("div", { class: `list-item ${it.severity === "CRITICAL" ? "alert" : ""}` });
        const main = h("div", { class: "li-main" });
        main.appendChild(h("div", { class: "li-title", text: it.title || "Item" }));
        if (kind === "verified") {
          const deaths = Number(it.fatalities) || 0;
          main.appendChild(h("div", { class: "li-sub", text: `${it.country || it.place || "location unstated"} · ${fmt.date(it.time, false)} · ${deaths ? `${deaths} reported killed` : "no confirmed deaths recorded"} · ${it.event_type || "armed violence"}` }));
          if (it.source_headline) main.appendChild(h("div", { class: "li-sub", text: it.source_headline }));
        } else if (kind === "live") {
          const conf = it.confidence ? ` · ${String(it.confidence).toUpperCase()} confidence` : "";
          main.appendChild(h("div", { class: "li-sub", text: `${it.source || "GDELT"} · ${it.place || "location approximate"} · ${it.precision || "reported location"}${it.mentions ? ` · ${it.mentions} mentions` : ""}${conf}` }));
        } else {
          main.appendChild(h("div", { class: "li-sub", text: `${it.source || ""}${it.age_hours != null ? ` · ${fmt.ago(it.time)}` : " · age unknown"}` }));
        }
        row.appendChild(main);
        const tools = h("div", { class: "row gap-6 mt-6 wrap" });
        tools.appendChild(badge(it.age_hours != null ? fmt.ago(it.time) : "AGE UNKNOWN", ageTone));
        if (kind === "verified") tools.appendChild(badge("UCDP VERIFIED", "cyan"));
        if (kind === "live") tools.appendChild(badge("UNVERIFIED MEDIA", "amber"));
        if (it.severity === "CRITICAL") tools.appendChild(severityBadge("CRITICAL"));
        if (it.url) tools.appendChild(h("a", { class: "badge cyan", href: it.url, target: "_blank", rel: "noopener noreferrer", text: "SOURCE" }));
        row.appendChild(tools);
        list.appendChild(row);
      }
      box.appendChild(list);
      return box;
    }

    if (live.length) {
      wrap.appendChild(section("UNVERIFIED MEDIA REPORTS // GDELT", "Source article headlines, not verified events. GDELT code labels, actors and geocoding are automated and can be wrong.", live.slice(0, 12), "live"));
    }
    if (verified.length) {
      wrap.appendChild(section("VERIFIED EVENTS // UCDP CANDIDATE", "Monthly verified release with a lag of weeks, not a live warning.", verified.slice(0, 12), "verified"));
    }
    if (items.length) {
      wrap.appendChild(section("CURRENT CONFLICT HEADLINES", "Wire and humanitarian reporting from the last 7 days. Confirm with the linked source.", items.slice(0, 15), "headline"));
    }
    wrap.appendChild(h("div", { class: "tiny dim", text: "UCDP is a monthly verified dataset; GDELT is automated media coding. Neither is a confirmed targeting picture. Use the linked source and official warnings before acting." }));
    return wrap;
  }

  function buildNEO(items) {
    const wrap = h("div", { class: "col" });
    if (!items.length) {
      wrap.appendChild(emptyState("No near-earth objects detected", "NASA NEO data refreshes automatically.", "globe"));
      return wrap;
    }
    const list = h("div", { class: "list" });
    for (const obj of items.slice(0, 10)) {
      const isHazardous = obj.is_hazardous;
      const row = h("div", { class: `list-item ${isHazardous ? "warn" : ""}` });
      const main = h("div", { class: "li-main" });
      main.appendChild(h("div", { class: "li-title", text: obj.name || "Unknown Object" }));
      main.appendChild(h("div", { class: "li-sub", text: `${U.lengthM(obj.diameter_meters)} · ${U.distKm(obj.miss_distance_km)} (${obj.miss_distance_ld.toFixed(2)} LD) · ${U.speedKmh(obj.velocity_kmh)}` }));
      main.appendChild(h("div", { class: "li-sub", text: `${obj.threat_level} threat (${obj.threat_score}/100)${isHazardous ? " · HAZARDOUS" : ""}` }));
      row.appendChild(main);
      const tools = h("div", { class: "row gap-6 mt-6" });
      if (obj.url) tools.appendChild(h("a", { class: "badge cyan", href: obj.url, target: "_blank", rel: "noopener noreferrer", text: "NASA JPL" }));
      row.appendChild(tools);
      list.appendChild(row);
    }
    wrap.appendChild(list);
    return wrap;
  }

  function buildNews(items) {
    const wrap = h("div", { class: "col" });
    if (!items.length) {
      wrap.appendChild(emptyState("No news articles available", "NewsAPI requires an API key. Configure in settings.", "globe"));
      return wrap;
    }
    const list = h("div", { class: "list" });
    for (const article of items.slice(0, 10)) {
      const row = h("div", { class: `list-item ${article.severity === "CRITICAL" ? "alert" : ""}` });
      const main = h("div", { class: "li-main" });
      main.appendChild(h("div", { class: "li-title", text: article.title || "Untitled" }));
      main.appendChild(h("div", { class: "li-sub", text: `${article.source || "Unknown"} · ${article.severity || "INFO"} · Relevance: ${article.relevance_score || 0}/100` }));
      if (article.description) {
        main.appendChild(h("div", { class: "li-sub", text: article.description.slice(0, 140) + (article.description.length > 140 ? "…" : "") }));
      }
      if (article.published_at) {
        main.appendChild(h("div", { class: "li-sub text-xs", text: `Published: ${new Date(article.published_at).toLocaleString()}` }));
      }
      row.appendChild(main);
      const tools = h("div", { class: "row gap-6 mt-6" });
      if (article.url) tools.appendChild(h("a", { class: "badge cyan", href: article.url, target: "_blank", rel: "noopener noreferrer", text: "READ" }));
      row.appendChild(tools);
      list.appendChild(row);
    }
    wrap.appendChild(list);
    return wrap;
  }

  function buildDisease(stats) {
    const wrap = h("div", { class: "col" });
    if (!stats || Object.keys(stats).length === 0) {
      wrap.appendChild(emptyState("No disease tracking data available", "Disease data refreshes automatically.", "globe"));
      return wrap;
    }
    const content = h("div", { class: "col gap-6" });
    const header = h("div", { class: "row gap-6 items-center" });
    header.appendChild(h("div", { class: "li-title", text: stats.disease || "Unknown Disease" }));
    header.appendChild(severityBadge(stats.severity || "INFO"));
    content.appendChild(header);
    const metrics = h("div", { class: "grid grid-2 gap-4 mt-4" });
    for (const [label, value, cls] of [
      ["Total Cases", (stats.cases || 0).toLocaleString(), ""],
      ["Active Cases", (stats.active || 0).toLocaleString(), ""],
      ["Deaths", (stats.deaths || 0).toLocaleString(), "text-red"],
      ["Critical", (stats.critical || 0).toLocaleString(), "text-orange"],
      ["Recovered", (stats.recovered || 0).toLocaleString(), "text-green"],
      ["Tests", (stats.tests || 0).toLocaleString(), ""],
    ]) {
      metrics.appendChild(h("div", { class: "stat-box" },
        h("div", { class: "stat-label", text: label }),
        h("div", { class: `stat-value ${cls}`.trim(), text: value })));
    }
    content.appendChild(metrics);
    if (stats.updated) content.appendChild(h("div", { class: "li-sub text-xs mt-4", text: `Last updated: ${new Date(stats.updated).toLocaleString()}` }));
    const tools = h("div", { class: "row gap-6 mt-6" });
    tools.appendChild(h("a", { class: "badge cyan", href: "https://disease.sh/", target: "_blank", rel: "noopener noreferrer", text: "SOURCE: Disease.sh" }));
    content.appendChild(tools);
    wrap.appendChild(content);
    return wrap;
  }

  function distFromOperator(ev) {
    const s = store.settings || {};
    const la1 = Number(s.lat), lo1 = Number(s.lon);
    const la2 = Number(ev.lat), lo2 = Number(ev.lon);
    if (![la1, lo1, la2, lo2].every(Number.isFinite)) return null;
    const R = 6371;
    const dLat = (la2 - la1) * Math.PI / 180;
    const dLon = (lo2 - lo1) * Math.PI / 180;
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(la1 * Math.PI / 180) * Math.cos(la2 * Math.PI / 180) * Math.sin(dLon / 2) ** 2;
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  function buildEvents(items) {
    const wrap = h("div", { class: "col" });
    if (!items.length) {
      wrap.appendChild(emptyState("No live events cached with coordinates", "Refresh feeds while online. Operator-entered events live in MISSION LOG.", "globe"));
      return wrap;
    }
    const list = h("div", { class: "list" });
    for (const ev of items.slice(0, 25)) {
      const isCrit = ["CRITICAL", "SEVERE", "EXTREME"].includes(String(ev.severity || "INFO").toUpperCase());
      const dist = distFromOperator(ev);
      const row = h("div", { class: `list-item ${isCrit ? "alert" : ""}` });
      const main = h("div", { class: "li-main" });
      main.appendChild(h("div", { class: "li-title", text: ev.title || "Event" }));
      main.appendChild(h("div", { class: "li-sub", text: `${ev.source || ""} · ${ev.severity || ""}${ev.mag != null ? ` · M${ev.mag}` : ""}${ev.place ? ` · ${ev.place}` : ""}${ev.depth_km != null ? ` · ${U.distKm(ev.depth_km)} depth` : ""}${ev.time ? ` · ${fmt.date(ev.time)}` : ""}${dist != null ? ` · ${U.distKm(dist)} from operator` : ""}` }));
      row.appendChild(main);
      const tools = h("div", { class: "row gap-6 mt-6 wrap" });
      tools.appendChild(badge(fmt.ago(ev.time), "muted"));
      if (ev.lat != null && ev.lon != null) tools.appendChild(btn("LOG", { size: "sm", tone: "ghost", icon: "plus", onClick: () => logIncident(ev) }));
      if (ev.url) tools.appendChild(h("a", { class: "badge cyan", href: ev.url, target: "_blank", rel: "noopener noreferrer", text: "SOURCE" }));
      row.appendChild(tools);
      list.appendChild(row);
    }
    wrap.appendChild(list);
    return wrap;
  }

  async function logIncident(ev) {
    try {
      await api.post("/api/records/incidents", {
        title: String(ev.title || "Global intel event").slice(0, 200),
        severity: String(ev.severity || "INFO").toUpperCase(),
        category: "GLOBAL",
        detail: `Live intel: ${ev.source || "unknown"}${ev.mag != null ? ` M${ev.mag}` : ""} · ${ev.summary || ""}`.slice(0, 1000),
        lat: ev.lat, lon: ev.lon, resolved: 0,
      });
      toast("Incident logged to mission log");
      render(root);
    } catch (err) { toast(err.message || "Could not log incident", "error"); }
  }

  function newsCard(f, limit = 3) {
    const body = h("div", { class: "col gap-6" });
    body.appendChild(h("div", { class: "tiny muted", text: `${String(f.kind || "").toUpperCase()} · fetched ${fmt.ago(f.fetched_at)} · ${f.count ?? 0} cached${f.error ? ` · ${f.error}` : ""}` }));
    const items = f.items || [];
    for (const it of items.slice(0, limit)) {
      const line = h("div", { class: "small" });
      if (it.url) {
        line.appendChild(h("a", { href: it.url, target: "_blank", rel: "noopener noreferrer", text: it.title || "Feed item", style: { color: "inherit", textDecoration: "none" } }));
      } else {
        line.textContent = it.title || "Feed item";
      }
      body.appendChild(line);
    }
    if (!items.length) body.appendChild(h("div", { class: "small muted", text: "No items cached yet." }));
    const card = h("div", { class: "panel", style: { padding: 0 } });
    const head = h("div", { class: "panel-head" });
    head.appendChild(h("div", { class: "dev-name", text: f.name }));
    head.appendChild(feedBadge(f.status));
    const tools = h("div", { class: "panel-tools row gap-4" });
    if (f.url) tools.appendChild(h("a", { class: "btn btn-sm btn-ghost", href: f.url, target: "_blank", rel: "noopener noreferrer", text: "SOURCE" }));
    tools.appendChild(btn("REFRESH", { size: "sm", tone: "ghost", onClick: () => refreshFeed(f) }));
    head.appendChild(tools);
    card.appendChild(head);
    card.appendChild(h("div", { class: "panel-body" }, body));
    return card;
  }

  function refreshFeed(f) {
    api.post("/api/feeds/refresh", { id: f.id }).then((out) => {
      const result = (out.results || [])[0] || {};
      if (result.status === "OK") toast(`${f.name}: ${result.count ?? 0} items`);
      else toast(`${f.name}: ${result.error || result.status || "failed"}`, "error");
      render(root);
    }).catch((err) => toast(err.message || "Refresh failed", "error"));
  }

  autoTimer = setInterval(async () => {
    if (autoBusy || document.hidden) return;
    if (!location.hash.startsWith("#/intel")) return;
    if (document.querySelector(".modal.open, .modal-backdrop")) return;
    autoBusy = true;
    const y = window.scrollY;
    try {
      await render(root);
      window.scrollTo(0, y);
    } catch {}
    finally { autoBusy = false; }
  }, AUTO_MS);

  return () => {
    if (autoTimer) { clearInterval(autoTimer); autoTimer = null; }
  };
}
