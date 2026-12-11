import { api, download } from "../api.js";
import { store } from "../store.js";
import {
  h, panel, pageHead, btn, field, input, select, checkbox, toggle, badge, toast,
  modal, fmt, loading, emptyState, confirmDialog, icon, copyText,
} from "../components.js";
import {
  kv, progressBar, statusTone, positionConfidence, manualPositionMetadata, gpsPositionMetadata,
  geocodedPositionMetadata, opsecActive,
} from "./shared.js?v=opsec-1";
import { soundCue, setSoundEnabled } from "../sound.js";
import { voicePanel } from "../voice.js";
import { downloadsWidget } from "./downloads.js?v=1";

export async function render(root, params = {}) {
  root.replaceChildren(loading("LOADING CONFIGURATION"));
  let status;
  try {
    status = await store.loadStatus({ force: true });
  } catch (err) {
    root.replaceChildren(h("div", { class: "callout danger", text: err.message }));
    return;
  }
  const settings = { ...store.settings };
  let disposed = false;
  let pollTimer = null;
  let cachePollTimer = null;
  let cacheStatusPollTimer = null;
  const cleanups = [];
  let gpsCandidate = null;
  let phoneSessionId = null;
  let bundlePoll = null;
  let lastBundlePhase = "";
  let phonePollTimer = null;
  let libStats = status.library || {};

  root.replaceChildren();
  root.classList.add("settings-page");
  root.appendChild(pageHead({
    kicker: "SYSTEM // CONFIGURATION",
    title: "System Settings",
    desc: "Local identity, position, radio limits, offline maps and data custody. Network actions are explicit and labeled.",
    actions: [
      btn("REFRESH", { icon: "refresh", onClick: () => render(root) }),
      btn("BACKUP DATA", { icon: "save", tone: "primary", onClick: backupNow }),
    ],
  }));

  const SETTINGS_SECTIONS = [
    { id: "identity", num: "01", label: "Identity", icon: "settings", title: "Identity & display",
      desc: "Callsign, operator profile, theme, units and interface behavior." },
    { id: "position", num: "02", label: "Position", icon: "compass", title: "Position & GPS",
      desc: "Manual coordinates, verified fixes and browser-assisted phone GPS." },
    { id: "radio", num: "03", label: "Radio & network", icon: "radio", title: "Radio & network",
      desc: "SDR gain defaults, the transmit interlock and LAN/mobile listeners." },
    { id: "maps", num: "04", label: "Maps & library", icon: "map", title: "Maps & library",
      desc: "Offline tile sources, vector layers and the document archive." },
    { id: "intel", num: "05", label: "Feeds & overlays", icon: "globe", title: "Feeds & overlays",
      desc: "Public intelligence sources, CCTV catalogs and ALPR overlays." },
    { id: "assistant", num: "06", label: "Assistant", icon: "cpu", title: "Delamain / local AI",
      desc: "Local model connection, tool access, generation limits and privacy boundaries." },
    { id: "system", num: "07", label: "System", icon: "database", title: "System & maintenance",
      desc: "Host status, vault custody, audit trail, program updates and local backups." },
  ];
  const sectionsById = Object.fromEntries(SETTINGS_SECTIONS.map((s) => [s.id, s]));
  const nav = h("nav", { class: "settings-nav", "aria-label": "Settings sections" });
  const navButtons = {};
  const scrollHost = document.querySelector(".main");

  function settingsDetails(summary, ...children) {
    return h("details", { class: "settings-details" },
      h("summary", {}, typeof summary === "string" ? h("span", { text: summary }) : summary),
      h("div", { class: "sd-body" }, ...children));
  }

  function setActiveSection(id) {
    for (const [key, button] of Object.entries(navButtons)) {
      button.classList.toggle("active", key === id);
    }
  }

  function jumpToSection(id, { instant = false } = {}) {
    const target = document.getElementById(`set-${id}`);
    if (!target) return;
    setActiveSection(id);
    const host = scrollHost || document.scrollingElement;
    if (!host) return;
    const top = Math.max(0,
      target.getBoundingClientRect().top - host.getBoundingClientRect().top + host.scrollTop - 12);
    try {
      if (instant) {
        const previous = host.style.scrollBehavior;
        host.style.scrollBehavior = "auto";
        host.scrollTo({ top, behavior: "auto" });
        host.style.scrollBehavior = previous;
      } else {
        host.scrollTo({ top, behavior: "smooth" });
      }
    } catch { host.scrollTop = top; }
  }

  for (const section of SETTINGS_SECTIONS) {
    const button = h("button", {
      type: "button", class: "settings-nav-btn", title: section.title,
      onClick: () => jumpToSection(section.id),
    }, h("span", { class: "settings-nav-num", text: section.num }),
       h("span", { text: section.label }));
    navButtons[section.id] = button;
    nav.appendChild(button);
  }
  root.appendChild(nav);

  // Compact overview strip so the page opens with useful context instead of a
  // wall of controls. Values are read from the status payload already loaded
  // above; nothing here triggers extra network work.
  const position = positionConfidence(settings);
  const vault = status.vault || {};
  const readiness = status.readiness || {};
  const overviewItems = [
    ["BUILD", `v${status.version || "?"}`, ""],
    ["POSITION", position.mapLabel || "UNVERIFIED", position.tone === "danger" ? "red" : position.tone === "warn" ? "amber" : ""],
    ["LINK", status.online ? "ONLINE" : "OFFLINE", status.online ? "green" : "amber"],
    ["VAULT", !vault.configured ? "NOT SET" : vault.unlocked ? "UNLOCKED" : "LOCKED",
      !vault.configured ? "muted" : vault.unlocked ? "amber" : "green"],
    ["READINESS", readiness.score != null ? `${readiness.score} ${readiness.band || ""}`.trim() : "—",
      readiness.score != null && readiness.score < 60 ? "amber" : "green"],
    ["LIBRARY", `${libStats.documents || 0} docs`, ""],
  ];
  root.appendChild(h("div", { class: "settings-overview" },
    ...overviewItems.map(([label, value, tone]) => h("div", { class: "settings-overview-item" },
      h("span", { class: "so-label", text: label }),
      h("b", { class: `so-value ${tone}`.trim(), text: value })))));
  setActiveSection(SETTINGS_SECTIONS[0].id);

  if (scrollHost) {
    const onScroll = () => {
      const threshold = scrollHost.getBoundingClientRect().top + 130;
      let active = SETTINGS_SECTIONS[0].id;
      for (const section of SETTINGS_SECTIONS) {
        const head = document.getElementById(`set-${section.id}`);
        if (head && head.getBoundingClientRect().top <= threshold) active = section.id;
      }
      setActiveSection(active);
    };
    scrollHost.addEventListener("scroll", onScroll, { passive: true });
    cleanups.push(() => scrollHost.removeEventListener("scroll", onScroll));
  }

  const grid = h("div", { class: "panel-grid grid-2 settings-grid mt-14" });
  root.appendChild(grid);

  function addSectionHead(id) {
    const section = sectionsById[id];
    if (!section) return;
    grid.appendChild(h("div", { class: "settings-section-head", id: `set-${id}` },
      h("div", { class: "ss-index", text: section.num }),
      h("div", { class: "ss-copy" },
        h("h2", { text: section.title }),
        h("p", { text: section.desc }))));
  }

  function groupSettingsSections() {
    // Turn the flat grid into one visual card per numbered section. The
    // section header stays the scroll target and each group gets its own
    // two-column panel row.
    const grouped = document.createDocumentFragment();
    let section = null;
    let sectionGrid = null;
    for (const child of [...grid.children]) {
      if (child.classList.contains("settings-section-head")) {
        section = h("section", { class: "settings-section" }, child);
        sectionGrid = h("div", { class: "settings-section-grid" });
        section.appendChild(sectionGrid);
        grouped.appendChild(section);
      } else if (sectionGrid) {
        sectionGrid.appendChild(child);
      } else {
        grouped.appendChild(child);
      }
    }
    grid.replaceChildren(grouped);
  }

  /* ------------------------------------------------------------ identity */
  const callsign = input({ value: settings.callsign || "", maxlength: 40 });
  const team = input({ value: settings.team || "", maxlength: 80 });
  const operator = input({ value: settings.operator || "", maxlength: 80, placeholder: "Optional — avoid real names in the field" });
  const themeMode = select([
    { value: "dark", label: "Dark background" },
    { value: "light", label: "Light background" },
    { value: "system", label: "Follow system" },
  ], settings.theme_mode || "dark");
  const darkTheme = select([
    { value: "nightwatch", label: "Nightwatch (default)" },
    { value: "midnight", label: "Midnight blue" },
    { value: "blackout", label: "Blackout" },
    { value: "forest", label: "Forest" },
    { value: "slate", label: "Slate" },
    { value: "ocean", label: "Ocean" },
    { value: "ember", label: "Ember" },
    { value: "plum", label: "Plum" },
    { value: "contrast", label: "High contrast" },
  ], settings.dark_theme || settings.theme || "nightwatch");
  const lightTheme = select([
    { value: "daylight", label: "Daylight · soft cool" },
    { value: "paper", label: "Paper · warm rose" },
    { value: "solarized", label: "Solarized · cream" },
    { value: "cloud", label: "Cloud · neutral" },
    { value: "sand", label: "Sand · parchment" },
    { value: "mint", label: "Mint · sage" },
    { value: "blueprint", label: "Blueprint · cool blue" },
    { value: "lavender", label: "Lavender · orchid" },
    { value: "contrast-light", label: "High contrast light" },
  ], settings.light_theme || "daylight");
  const accent = select([
    { value: "green", label: "Green phosphor" },
    { value: "amber", label: "Amber CRT" },
    { value: "cyan", label: "Cyan night" },
    { value: "red", label: "Red alert" },
    { value: "violet", label: "Violet" },
    { value: "blue", label: "Ice blue" },
    { value: "orange", label: "Tactical orange" },
    { value: "magenta", label: "Magenta" },
    { value: "mono", label: "Monochrome" },
  ], settings.accent || "green");
  const fontScale = select([
    { value: "0.9", label: "Small (90%)" },
    { value: "1", label: "Normal (100%)" },
    { value: "1.1", label: "Large (110%)" },
    { value: "1.2", label: "Extra large (120%)" },
    { value: "1.35", label: "Maximum (135%)" },
  ], String(settings.font_scale ?? 1));
  const gridFormat = select([
    { value: "mgrs", label: "MGRS" },
    { value: "utm", label: "UTM" },
    { value: "dd", label: "Decimal degrees" },
  ], settings.grid_format || "mgrs");
  const units = select([
    { value: "metric", label: "Metric" },
    { value: "imperial", label: "Imperial" },
  ], settings.units || "metric");
  const dateFormat = select([
    { value: "iso", label: "ISO 8601" },
    { value: "local", label: "Local" },
  ], settings.date_format || "iso");
  const timezone = input({ value: settings.timezone || "auto", placeholder: "auto or IANA zone" });
  const epoch = input({ value: settings.epoch || "", placeholder: "ISO date/time, optional mission epoch" });
  const scanlines = checkbox("Scanline overlay", !!settings.scanlines);
  const sound = checkbox("Interface sound cues", !!settings.sound);
  const soundTestBtn = btn("TEST CUE", { size: "sm", tone: "ghost", icon: "signal", onClick: () => {
    const on = sound.querySelector("input").checked;
    setSoundEnabled(on);
    if (on) soundCue("ok");
    else toast("Enable interface sound cues first", "warn");
  } });
  scanlines.querySelector("input").addEventListener("change", () => {
    const on = scanlines.querySelector("input").checked;
    document.body.classList.toggle("no-scan", !on);
    const el = document.getElementById("scanlines");
    if (el) el.style.display = on ? "" : "none";
  });
  sound.querySelector("input").addEventListener("change", () => {
    const on = sound.querySelector("input").checked;
    setSoundEnabled(on);
    if (on) soundCue("ok");
  });
  const opsec = checkbox("OPSEC blackout on start", !!settings.opsec_mode);

  const identity = panel({
    title: "Operator profile",
    icon: "settings",
    cls: "span-2",
    body: h("div", { class: "col" },
      h("div", { class: "settings-identity-layout" },
        h("div", { class: "col" },
          h("div", { class: "settings-subhead", text: "Operator" }),
          h("div", { class: "form-grid" },
            field("Callsign", callsign), field("Team", team),
            h("div", { class: "wide" }, field("Operator", operator, "Optional. Stored only in the local database."))),
          h("div", { class: "col gap-6" },
            scanlines, h("div", { class: "row gap-8" }, sound, soundTestBtn), opsec)),
        h("div", { class: "col" },
          h("div", { class: "settings-subhead", text: "Appearance" }),
          h("div", { class: "form-grid" },
            field("Background", themeMode), field("Accent", accent),
            field("Dark theme", darkTheme), field("Light theme", lightTheme),
            h("div", { class: "wide" }, field("Font size", fontScale, "Scales the whole interface."))),
          h("div", { class: "hint", text: "The sun/moon button in the top bar switches between the selected dark and light themes." })),
        h("div", { class: "col" },
          h("div", { class: "settings-subhead", text: "Display & region" }),
          h("div", { class: "form-grid" },
            field("Default grid", gridFormat), field("Units", units),
            field("Date format", dateFormat), field("Timezone", timezone, "auto uses the host clock."),
            h("div", { class: "wide" }, field("Mission epoch", epoch, "Shown as H+ / H- in the status bar."))))),
      h("div", { class: "settings-actions" },
        btn("SAVE IDENTITY", { tone: "primary", icon: "save", onClick: saveIdentity }))),
  });
  addSectionHead("identity");
  grid.appendChild(identity);

  /* ------------------------------------------------------------ position */
  const lat = input({ type: "number", step: "0.000001", min: -90, max: 90, value: settings.lat ?? "", class: "input opsec-mask" });
  const lon = input({ type: "number", step: "0.000001", min: -180, max: 180, value: settings.lon ?? "", class: "input opsec-mask" });
  const elevation = input({ type: "number", step: "1", value: settings.elevation_m ?? 0 });
  const declination = input({ type: "number", step: "0.1", value: settings.declination ?? 0 });
  const coordPreview = h("div", { class: "coord-block" });
  const addressQuery = input({ type: "search", maxlength: 200, placeholder: "Street, town/region, country", autocomplete: "off" });
  const geocodeResults = h("div", { class: "col gap-6" });
  const geocodeButton = btn("LOOK UP ADDRESS", { icon: "search", onClick: lookupAddress });
  const phoneInterface = select([{ value: "", label: "Loading local interfaces…" }], "");
  const positionInfo = positionConfidence(settings);
  const positionStatus = h("div", {
    class: `callout ${positionInfo.tone} small`,
    text: positionInfo.text,
  });
  const staleHours = input({
    type: "number", min: "0.1", max: "168", step: "0.5",
    value: settings.position_stale_hours ?? 6,
  });
  const acceptRadius = input({
    type: "number", min: "10", max: "10000", step: "10",
    value: settings.position_accept_radius_m ?? 500,
  });
  const acceptStaleBtn = btn("ACCEPT STALE FIX", {
    icon: "check", tone: "amber",
    disabled: !positionInfo.stale || !!settings.opsec_mode,
    title: settings.opsec_mode
      ? "Disabled in OPSEC mode"
      : (positionInfo.stale
        ? "Confirm the saved fix is still valid"
        : "Only a stale GPS/phone fix can be accepted"),
    onClick: () => acceptStaleFix(),
  });
  const posPanel = panel({
    title: "Position",
    sub: "Used by navigation, almanac and map",
    icon: "compass",
    body: h("div", { class: "col" },
      h("div", { class: "settings-subhead", text: "Coordinates" }),
      h("div", { class: "form-grid" },
        field("Latitude", lat), field("Longitude", lon),
        field("Elevation (m)", elevation), field("Magnetic declination (°)", declination, "Positive east. Verify against a current model or map.")),
      positionStatus,
      h("div", { class: "settings-subhead", text: "Fix validation" }),
      h("div", { class: "form-grid" },
        field("Mark stale after (hours)", staleHours, "GPS and phone fixes older than this are marked STALE. 0.1–168 hours; 0.25 = 15 minutes."),
        field("Same-location radius (m)", acceptRadius, "A fresh fix within this distance can re-confirm a stale saved position.")),
      h("div", { class: "settings-actions" },
        btn("SAVE STALENESS", { icon: "save", onClick: saveStaleness }),
        acceptStaleBtn),
      h("div", { class: "tiny muted", text: "ACCEPT STALE FIX compares against a current GPS/browser fix when available; without one it asks you to confirm you are still within this radius of the saved coordinate." }),
      h("div", { class: "settings-subhead", text: "Set home location from address" }),
      field("Address", addressQuery, "One-shot lookup; not saved after selecting a result."),
      settingsDetails("Address lookup privacy and behavior",
        h("p", { class: "settings-note-text", text: "Clicking LOOK UP sends the full address to OpenStreetMap Nominatim. Do not use it for a sensitive location. Lookup is disabled in OPSEC mode; the address is not saved to disk but may remain in memory cache for up to 24 hours. Only selected coordinates are saved. Verify the result on the map; elevation is not supplied." })),
      h("div", { class: "row wrap" }, geocodeButton),
      geocodeResults,
      coordPreview,
      h("div", { class: "settings-actions" },
        btn("SAVE POSITION", { tone: "primary", icon: "save", onClick: savePosition }),
        btn("GPS FIX", { icon: "satellite", onClick: gpsFix }),
        btn("PHONE GPS (BROWSER)", { icon: "smartphone", onClick: browserGpsFix }),
        btn("OPEN MAP", { icon: "map", onClick: () => { location.hash = "#/map"; } }),
        btn("NAV TOOLS", { icon: "route", onClick: () => { location.hash = "#/nav"; } }))),
  });
  addSectionHead("position");
  grid.appendChild(posPanel);

  const phoneQrWrap = h("div", { class: "phone-gps-qr-wrap" });
  const phoneState = h("div", { class: "callout small", text: settings.opsec_mode
    ? "Phone GPS sharing is disabled in OPSEC mode."
    : "No phone session. The temporary HTTPS listener is off until you start a session." });
  const phoneFix = h("div", { class: "tiny muted", text: "No phone fix received." });
  const phoneUrl = h("div", { class: "small mono wrap-text" });
  const phoneStartButton = btn("START PHONE GPS", { icon: "satellite", tone: "primary", onClick: startPhoneGps });
  const phoneStopButton = btn("STOP SESSION", { icon: "close", tone: "ghost", onClick: stopPhoneGps, disabled: true });
  const phoneAcceptButton = btn("RE-APPLY LATEST FIX", { icon: "check", tone: "primary", onClick: acceptPhoneGps, disabled: true });
  const phoneGpsPanel = panel({
    title: "Phone GPS · Browser", icon: "satellite",
    sub: "Temporary HTTPS on one selected local interface · no cloud relay",
    body: h("div", { class: "col gap-8" },
      h("div", { class: "settings-subhead", text: "Link" }),
      field("Computer interface", phoneInterface, "Connect the phone and computer to the same trusted Wi-Fi or phone hotspot."),
      settingsDetails("How phone GPS works · privacy and limits",
        h("p", { class: "settings-note-text", text: "The phone uses its normal browser—no external app. This creates a separate HTTPS listener bound only to the selected local IP; the main API remains loopback-only. Keep the phone page open — the session stays connected and fixes keep saving automatically while you work in other NightWatch tabs (not a fixed 5-minute cutoff). Use a trusted AP that allows device-to-device traffic; some phone hotspots isolate clients. iOS/Android may show a self-signed-certificate warning: continue only if you started this session, the URL IP matches this interface, and you are on your private network. The phone must grant location permission. OPSEC mode or STOP ends the listener. Fresh fixes are saved automatically as your position (while OPSEC is off) and update navigation, the almanac, weather/intel references and the status-bar GPS source/age. The listener stays open for newer fixes until you stop it; RE-APPLY is only needed if an automatic save was missed." })),
      h("div", { class: "settings-actions" }, phoneStartButton, phoneStopButton, phoneAcceptButton),
      phoneQrWrap, phoneUrl, phoneState, phoneFix),
  });
  phoneStartButton.disabled = true;
  grid.appendChild(phoneGpsPanel);
  loadPhoneInterfaces();
  reattachPhoneGps();
  cleanups.push(() => {
    // Keep the backend phone GPS listener/session alive across tab navigation.
    // Only stop it via explicit STOP, phone leave/stop, OPSEC, or idle expiry.
    if (phonePollTimer) clearInterval(phonePollTimer);
    phonePollTimer = null;
  });
  cleanups.push(store.subscribe((state, type) => {
    if (!["opsec", "settings", "status"].includes(type)) return;
    const opsec = !!state.opsec || !!state.settings?.opsec_mode;
    phoneStartButton.disabled = opsec || !!phoneSessionId;
    if (opsec && phoneSessionId) stopPhoneGps();
    else if (!opsec) loadPhoneInterfaces();
    updateCoordPreview();
  }));

  /* ---------------------------------------------------- LAN / mobile access */
  const lanToggle = checkbox("Enable LAN / mobile access", !!settings.lan_access_enabled);
  const lanInput = lanToggle.querySelector("input");
  const lanEasy = checkbox("Easy access: any device on this LAN can open the console without a token", settings.lan_easy_access !== false);
  const lanPort = h("input", { class: "input", type: "number", min: "1", max: "65535", step: "1", value: String(settings.lan_port || 8080) });
  const lanTls = checkbox("Use self-signed HTTPS instead of HTTP (advanced)", !!settings.lan_tls);
  const lanSave = btn("SAVE LAN SETTINGS", { size: "sm", icon: "save", onClick: saveLanSettings });
  const lanStatus = h("div", { class: "small muted", text: "Checking..." });
  const lanUrl = h("div", { class: "small mono wrap-any", text: "" });
  const lanQr = h("img", { alt: "LAN access QR code", style: { display: "none", maxWidth: "320px", height: "auto", border: "1px solid var(--line)", background: "#fff" } });
  const lanCopy = btn("COPY URL", { size: "sm", icon: "copy", onClick: async () => {
    const url = lanUrl.textContent.trim();
    if (!url) return;
    try { await navigator.clipboard.writeText(url); toast("LAN URL copied", "ok"); }
    catch { toast("Could not copy; select the URL manually", "warn"); }
  } });
  const lanPanel = panel({
    title: "LAN / mobile access", icon: "wifi",
    sub: "Open the console from a phone/tablet on the trusted local network",
    body: h("div", { class: "col gap-8" },
      h("div", { class: "settings-subhead", text: "Listener" }),
      settingsDetails("Privacy and exposure",
        h("p", { class: "settings-note-text", text: "Starts a separate HTTP listener on all interfaces at the selected port; the main API stays loopback-only. Easy access lets any device on this private LAN open the console without a launch token. Use it only on a network you trust, never on public Wi-Fi or the internet. OPSEC mode disables LAN access." })),
      lanToggle,
      lanEasy,
      h("div", { class: "form-grid" },
        field("LAN port", lanPort, "Default 8080. Use 80 only if NightWatch can bind privileged ports; otherwise open http://<ip>:8080/."),
        field("Transport", lanTls, "HTTP is simplest. HTTPS uses a self-signed certificate and phones will warn.")),
      h("div", { class: "settings-actions" }, lanSave),
      h("div", { class: "row gap-6" }, h("span", { class: "small muted", text: "Status:" }), lanStatus),
      lanUrl,
      lanQr,
      h("div", { class: "settings-actions" }, lanCopy),
      h("div", { class: "tiny muted", text: "On the phone or another computer, open the URL (or scan the QR). With easy access on, no token or certificate warning is needed." }),
    ),
  });
  addSectionHead("radio");
  // lanPanel is appended after the SDR column below, so the receiver and its
  // transmit interlock are the first thing in the Radio section.
  lanInput.disabled = !!settings.opsec_mode;

  async function saveLanSettings() {
    const port = Number(lanPort.value);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      toast("LAN port must be between 1 and 65535", "warn");
      return;
    }
    try {
      await store.saveSettings({
        lan_easy_access: lanEasy.querySelector("input").checked,
        lan_port: port,
        lan_tls: lanTls.querySelector("input").checked,
      });
      toast("LAN settings saved");
      await refreshLan();
    } catch (err) {
      toast(err.message || "Could not save LAN settings", "error");
    }
  }

  async function refreshLan() {
    try {
      const st = await api.get("/api/lan/status");
      lanInput.checked = !!st.enabled;
      lanStatus.textContent = st.enabled
        ? `ACTIVE · ${st.scheme || "http"}://${st.ip}:${st.port}${st.easy_access ? " · easy access" : ""}${st.managed === false ? " · started with --lan" : ""}`
        : (st.error ? `ERROR · ${st.error}` : "INACTIVE");
      if (st.enabled && st.managed === false) lanInput.disabled = true;
      if (st.enabled && st.url) {
        lanUrl.textContent = st.url;
        lanQr.src = `/api/lan/qr?${Date.now()}`;
        lanQr.style.display = "block";
      } else {
        lanUrl.textContent = "";
        lanQr.style.display = "none";
      }
    } catch (err) {
      lanStatus.textContent = err.message || "unavailable";
    }
  }
  lanInput.addEventListener("change", async () => {
    try {
      let lanResult = null;
      if (lanInput.checked) lanResult = await api.post("/api/lan/start");
      else await api.post("/api/lan/stop");
      await refreshLan();
      if (lanInput.checked && lanResult && !lanResult.enabled) {
        toast(lanResult.error || "LAN listener could not start", "error", 8000);
      }
      // When LAN/mobile access is enabled, also start phone GPS on the LAN IP
      // if possible, so a mobile browser can provide a position fix.
      if (lanInput.checked) {
        try {
          const st = await api.get("/api/lan/status");
          if (st?.ip && !phoneSessionId) {
            if (![...phoneInterface.options].some(o => o.value === st.ip)) {
              const opt = document.createElement("option");
              opt.value = st.ip; opt.textContent = `${st.ip} (LAN)`;
              phoneInterface.appendChild(opt);
            }
            phoneInterface.value = st.ip;
            await startPhoneGps();
          }
        } catch {}
      }
      toast(lanInput.checked ? "LAN access started" : "LAN access stopped", "warn");
    } catch (err) {
      toast(err.message || "LAN toggle failed", "error");
      lanInput.checked = !lanInput.checked;
      await refreshLan();
    }
  });
  refreshLan();
  cleanups.push(store.subscribe((state, type) => {
    if (!["opsec", "settings"].includes(type)) return;
    const opsec = !!state.opsec || !!state.settings?.opsec_mode;
    lanInput.disabled = opsec;
    if (opsec) { api.post("/api/lan/stop").then(refreshLan).catch(() => {}); }
    else refreshLan();
  }));

  /* --------------------------------------------------------------- radio */
  const lna = input({ type: "number", min: 0, max: 40, value: settings.sdr_lna_gain ?? 32 });
  const vga = input({ type: "number", min: 0, max: 62, value: settings.sdr_rx_gain ?? 40 });
  const amp = checkbox("Enable HackRF RF amplifier (+14 dB, more noise, more battery)", !!settings.sdr_amp);

  const radioPanel = panel({
    title: "SDR receiver",
    sub: "HackRF gain defaults",
    icon: "antenna",
    body: h("div", { class: "col" },
      h("div", { class: "settings-subhead", text: "Gain defaults" }),
      h("div", { class: "form-grid" },
        field("LNA gain (dB)", lna), field("VGA gain (dB)", vga)),
      amp,
      h("div", { class: "hint", text: "Start with LNA 24–32 and VGA 30–40. Strong local signals may require less gain. Never connect a transmit antenna to the receive input while transmitting with another radio." }),
      h("div", { class: "settings-actions" },
        btn("SAVE RADIO", { tone: "primary", icon: "save", onClick: saveRadio }),
        btn("OPEN SDR", { icon: "antenna", onClick: () => { location.hash = "#/sdr"; } }))),
  });
  grid.appendChild(radioPanel);

  /* ------------------------------------------------------------ transmit */
  const txState = status.tx_enabled;
  const txEnabled = checkbox("Enable transmit capability", !!settings.sdr_tx_enabled);
  const txAttested = checkbox("I have recorded the legal attestation", !!settings.sdr_tx_attested);
  const txPanel = panel({
    title: "Transmit gate",
    sub: "Hard interlock · audited",
    icon: "warning",
    cls: "tx-gate",
    body: h("div", { class: "col" },
      h("div", { class: "tx-warning" },
        h("strong", { text: "TRANSMITTING IS A LEGAL ACT. " }),
        "You must hold a valid licence or operate under an applicable emergency exception, use the correct power and bandwidth, and avoid interfering with distress, aviation, marine, public safety and protected bands. NightWatch logs every transmit attempt."),
      h("div", { class: "row wrap" },
        badge(txState ? "TX ENABLED" : "TX DISABLED", txState ? "red" : "green"),
        badge(settings.sdr_tx_attested ? "ATTESTED" : "NOT ATTESTED", settings.sdr_tx_attested ? "amber" : "muted")),
      txEnabled, txAttested,
      h("div", { class: "settings-actions" },
        btn("APPLY TX SETTINGS", { tone: "danger", icon: "lock", onClick: () => saveTx(txEnabled, txAttested) })),
      h("div", { class: "tiny muted", text: "Every individual transmission still requires the exact word TRANSMIT plus a fresh attestation in the SDR module." })),
  });
  // Keep the transmit interlock directly under the receiver settings. A nested
  // column means it follows the receiver even when the LAN panel is taller.
  grid.appendChild(h("div", { class: "col gap-14" }, radioPanel, txPanel));
  grid.appendChild(lanPanel);

  /* ---------------------------------------------------------------- map */
  const tileSource = select([
    { value: "esri_imagery", label: "Satellite imagery (Esri)" },
    { value: "esri_street", label: "Street map (Esri)" },
    { value: "carto_dark", label: "Dark tactical (CARTO)" },
    { value: "usgs_topo", label: "USGS topo (US, public domain)" },
    { value: "usgs_imagery", label: "USGS imagery (US)" },
    { value: "opentopomap", label: "OpenTopoMap" },
  ], settings.tile_source || "esri_imagery");
  api.get("/api/map/cache/sources").then((r) => {
    const opts = (r.sources || []).map((s) => ({
      value: s.id,
      label: s.name + (s.tile_count ? ` · ${s.tile_count} cached` : ""),
    }));
    if (!opts.length) return;
    const current = tileSource.value;
    tileSource.replaceChildren();
    for (const o of opts) tileSource.appendChild(h("option", { value: o.value, text: o.label }));
    tileSource.value = opts.some((o) => o.value === current) ? current : opts[0].value;
  }).catch(() => {});
  const cartoApiKey = input({
    value: settings.carto_api_key || "",
    placeholder: "CARTO basemaps API key (optional)",
    type: "password",
    autocomplete: "off",
  });
  const mbtiles = input({ value: settings.mbtiles_path || "", placeholder: "/path/to/region.mbtiles or /media/USB/maps" });
  const mbStatusText = h("div", { class: "tiny muted", text: settings.mbtiles_path ? "Checking archive…" : "No local archive configured." });
  const mbSuggest = h("div", { class: "col gap-4 mt-6" });
  const mbStatus = h("div", {}, mbStatusText, mbSuggest);
  const mbScan = btn("FIND ON USB", { size: "sm", icon: "search", onClick: () => scanMbtiles() });
  const mbCheck = btn("CHECK", { size: "sm", icon: "check", onClick: () => checkMbtiles() });
  const mbDiag = btn("DIAGNOSE", { size: "sm", icon: "info", onClick: () => diagnoseMbtiles() });
  const mbRow = h("div", { class: "row gap-6 wrap" }, h("div", { class: "grow" }, mbtiles), mbScan, mbCheck, mbDiag);
  const mapCache = input({ value: settings.map_cache_path || "", placeholder: "/media/USB/NightWatch-Tiles (empty = app folder)" });
  const cacheStatus = h("div", { class: "tiny muted", text: "Checking tile cache…" });
  const cacheScan = btn("FIND USB", { size: "sm", icon: "search", onClick: () => scanCacheLocations() });
  const cacheCheck = btn("CHECK", { size: "sm", icon: "check", onClick: () => refreshCacheStatus(true) });
  const cacheRow = h("div", { class: "row gap-6 wrap" }, h("div", { class: "grow" }, mapCache), cacheScan, cacheCheck);
  const mapVector = checkbox("Render offline vector basemap", settings.map_vector !== false);
  const mapAutoPack = checkbox("Cache viewed map areas automatically while online", settings.map_auto_pack !== false);
  const mapAutoResume = checkbox("Resume interrupted offline packs on startup", settings.map_auto_resume === true);
  const mapSpace = checkbox("Starfield space background in the 3D globe", settings.map_space_background !== false);
  const mapLabels = checkbox("Place/street labels over satellite imagery", settings.map_labels_overlay !== false);
  const cacheSummary = h("div", { class: "col gap-4" });
  const cacheRefresh = btn("REFRESH CACHE INFO", { size: "sm", icon: "refresh", onClick: () => loadCacheSummary() });
  const cacheVerify = btn("VERIFY & REPAIR", { size: "sm", icon: "check", onClick: verifyTileCache });
  const cacheCopy = btn("COPY TO USB", { size: "sm", icon: "copy", onClick: copyCacheToUsb });
  const cacheTransfer = btn("TRANSFER TO USB", { size: "sm", icon: "upload", onClick: transferCacheToUsb });
  const cacheClear = btn("CLEAR ALL TILES", { size: "sm", tone: "danger", icon: "trash", onClick: clearAllTiles });
  const cacheDownload = btn("DOWNLOAD OFFLINE PACK", { size: "sm", icon: "download", onClick: () => { location.hash = "#/map?download=1"; } });
  const layersBox = h("div", { class: "col gap-4" }, h("div", { class: "tiny muted", text: "Loading layers…" }));
  const mapPanel = panel({
    title: "Offline maps",
    icon: "layers",
    cls: "span-2",
    body: h("div", { class: "col" },
      h("div", { class: "settings-subhead", text: "Tile source" }),
      h("div", { class: "form-grid" },
        field("Tile source", tileSource, "Used for live view and for new offline downloads. Bundled and cached tiles are always preferred."),
        field("CARTO basemaps API key", cartoApiKey, "Used for the Dark tactical (CARTO) basemap. Leave blank if your CARTO access does not require a key."),
        field("MBTiles / tile path", mbRow, "A single .mbtiles archive (or a .pbf/.mvt file that is really an SQLite archive), a folder of archives, or a folder of loose {z}/{x}/{y}.pbf vector tiles — including a mounted USB drive. Raster tiles draw on both maps; vector PBF tiles draw in the 3D GL map. Read in place, read-only — keep the drive mounted while using it.")),
      mbStatus,
      field("Tile cache location", cacheRow, "Where downloaded raster tiles are stored. Point this at a USB folder for large offline packs. Empty uses the app's maps/tiles/cache. Existing tiles can be copied when you switch."),
      cacheStatus,
      h("div", { class: "settings-subhead", text: "Cache maintenance" }),
      cacheSummary,
      h("div", { class: "settings-actions" }, cacheRefresh, cacheCopy, cacheTransfer, cacheVerify, cacheClear, cacheDownload),
      h("div", { class: "tiny muted", text: "Download progress, per-tile logs and cancel controls are shown in Active downloads below, in Map → Downloads, and in the global Downloads popup (Ctrl/⌘ + Shift + D)." }),
      mapVector,
      mapAutoPack,
      mapAutoResume,
      mapSpace,
      mapLabels,
      h("div", { class: "settings-subhead", text: "Layers" }),
      layersBox,
      h("div", { class: "settings-actions" },
        btn("SAVE MAP", { tone: "primary", icon: "save", onClick: saveMap }),
        btn("OPEN MAP", { icon: "map", onClick: () => { location.hash = "#/map"; } }))),
  });
  addSectionHead("maps");
  grid.appendChild(mapPanel);
  const activeDownloadsPanel = downloadsWidget({
    title: "Active downloads",
    sub: "Tile-cache progress while you work elsewhere",
    cls: "span-2",
    limit: 6,
    pollMs: 2000,
  });
  grid.appendChild(activeDownloadsPanel);
  cleanups.push(() => activeDownloadsPanel.destroy?.());
  loadLayers(layersBox);
  if (settings.mbtiles_path) checkMbtiles(settings.mbtiles_path);
  refreshCacheStatus(true);
  loadCacheSummary();

  /* ------------------------------------------------------------ library */
  const autoDeep = checkbox("Extract full text automatically when indexing", settings.auto_deep_index !== false);
  const deep = checkbox("Deep text extraction (slower, enables full-text search)", true);
  const force = checkbox("Re-index unchanged files", false);
  const libBox = h("div", { class: "col" });
  const bundleUrl = input({ value: settings.document_bundle_manifest_url || "", placeholder: "https://…/document-library.bundle.json" });
  const bundleProgress = progressBar(0);
  const bundleStatus = h("div", { class: "tiny muted", text: "Bundle status unavailable" });
  const bundleJobText = h("div", { class: "tiny muted", text: "" });
  const bundleDownloadBtn = btn("DOWNLOAD DOCUMENT LIBRARY", { tone: "primary", icon: "download", onClick: downloadBundle });
  const bundleCancelBtn = btn("CANCEL", { size: "sm", tone: "ghost", onClick: cancelBundle, disabled: true });
  const libPanel = panel({
    title: "Document library",
    sub: "Local archive + optional downloadable bundle",
    icon: "library",
    cls: "span-2",
    tools: [btn("OPEN", { size: "sm", onClick: () => { location.hash = "#/library"; } })],
    body: h("div", { class: "col" },
      libBox,
      h("div", { class: "settings-subhead", text: "Index" }),
      autoDeep,
      h("div", { class: "settings-check-grid" }, deep, force),
      h("div", { class: "settings-actions" },
        btn("START INDEX", { tone: "primary", icon: "database", onClick: startIndex }),
        btn("REFRESH", { icon: "refresh", onClick: refreshLibrary })),
      h("div", { class: "hint", text: "Deep indexing reads every PDF and can take hours on a large archive. It runs in the background; the console remains usable." }),
      h("div", { class: "settings-subhead", text: "Bundle" }),
      field("Manifest URL", bundleUrl, "Official document-library bundle manifest. Leave this URL unless a newer release provides a different manifest."),
      h("div", { class: "settings-actions" }, bundleDownloadBtn, bundleCancelBtn),
      bundleProgress,
      bundleJobText,
      bundleStatus,
      settingsDetails("Redistribution and installer behavior",
        h("p", { class: "settings-note-text", text: "Only install a bundle you are legally allowed to redistribute. The installer verifies SHA-256, extracts document files into fielddata/library, and starts a metadata index. Existing files are kept." }))),
  });
  grid.appendChild(libPanel);
  renderLibrary(libBox, libStats);
  loadBundleStatus();

  /* ------------------------------------------------------------- feeds */
  const feedAuto = checkbox("Automatically fetch public feeds while online", !!settings.feed_auto_refresh);
  const feedInterval = select([
    { value: 5, label: "Every 5 minutes" },
    { value: 10, label: "Every 10 minutes (recommended)" },
    { value: 15, label: "Every 15 minutes" },
    { value: 30, label: "Every 30 minutes" },
    { value: 60, label: "Every 60 minutes" },
  ], settings.feed_refresh_min ?? 10);
  const criticalRadius = h("input", {
    type: "range", min: "100", max: "10000", step: "100",
    value: String(settings.critical_radius_km ?? 2000), class: "settings-range",
  });
  const criticalRadiusValue = h("output", { text: `${criticalRadius.value} km` });
  criticalRadius.addEventListener("input", () => {
    criticalRadiusValue.textContent = `${criticalRadius.value} km`;
  });
  const feedHealthBox = h("div", { class: "col gap-6" });
  const feedHealthSummary = h("span", { text: "Source health & editing" });
  let feedHealthDetails = null;
  const collapseFeedHealth = () => {
    if (!feedHealthDetails) return;
    feedHealthDetails.open = false;
    feedHealthDetails.scrollIntoView({ block: "nearest" });
  };
  feedHealthDetails = settingsDetails(feedHealthSummary,
    h("div", { class: "tiny muted mb-10", text: "Refresh tests the live source. Editing a URL or parser clears that feed's cached payload so old items are not shown under the new source." }),
    h("div", { class: "row gap-6 wrap mb-10" },
      btn("COLLAPSE", { size: "sm", tone: "ghost", icon: "minus", onClick: collapseFeedHealth }),
      btn("REFRESH ALL", { size: "sm", tone: "ghost", icon: "refresh", onClick: refreshFeeds })),
    feedHealthBox,
    h("div", { class: "row gap-6 mt-10" },
      btn("COLLAPSE FEED HEALTH", { size: "sm", tone: "ghost", icon: "minus", onClick: collapseFeedHealth })));
  feedHealthDetails.open = false;
  const feedPanel = panel({
    title: "Intelligence feeds",
    sub: "Automatic while online · cached offline",
    icon: "globe",
    body: h("div", { class: "col" },
      h("div", { class: "settings-subhead", text: "Automatic refresh" }),
      feedAuto,
      field("Check cadence", feedInterval, "Fast-moving safety sources still use their own conservative minimum intervals to respect upstream rate limits."),
      h("div", { class: "settings-subhead", text: "Alert radius" }),
      field("Critical feed distance", h("div", { class: "range-row" }, criticalRadius, criticalRadiusValue),
        "Cached CRITICAL/SEVERE events within this distance drive the SITREP alert strip and brief."),
      settingsDetails("What is fetched and when",
        h("p", { class: "settings-note-text", text: "When online and OPSEC is off, the console refreshes public feeds in the background: space weather, earthquakes, NWS alerts, GDACS/EONET hazards, Safecast radiation reports, volcanic activity, weather, aircraft, satellites and world news. OPSEC blackout pauses all automatic fetching. Offline, the last successful cache remains readable with its age shown. Treat all feed content as unverified until confirmed with an official source." })),
      h("div", { class: "settings-actions" },
        btn("SAVE SYNC & ALERT", { icon: "save", onClick: saveFeed }),
        btn("SYNC NOW", { icon: "refresh", onClick: refreshFeeds })),
      feedHealthDetails),
  });
  addSectionHead("intel");
  grid.appendChild(feedPanel);
  loadFeedHealth(feedHealthBox).then((count) => {
    if (count) feedHealthSummary.textContent = `Source health & editing · ${count} feeds`;
  });

  /* ------------------------------------------------------- cctv catalog */
  const cctvCatalogBox = h("div", { class: "col gap-6 mt-10" });
  const cctvCatalogPanel = panel({
    title: "CCTV / camera catalog",
    sub: "Local/imported packs · cached global layer",
    icon: "camera",
    body: h("div", { class: "col" },
      h("div", { class: "settings-subhead", text: "Catalog" }),
      settingsDetails("Sources and attribution",
        h("p", { class: "settings-note-text", text: "Merges cached CCTV layers on the map: OSM surveillance locations (Overpass, operator-triggered) and local/imported camera catalogs. Imported items preserve provider credit/license metadata when available. Verify source terms before redistributing data or fetching snapshots. See docs/DATA_SOURCES.md." })),
      h("div", { class: "settings-actions" },
        btn("IMPORT/REFRESH CATALOG", { icon: "download", tone: "primary", onClick: () => importCctvCatalog(cctvCatalogBox) }),
        btn("REFRESH OSM CCTV", { icon: "refresh", onClick: () => refreshOsmCctv(cctvCatalogBox) }),
        btn("STATUS", { icon: "info", onClick: () => loadCctvCatalog(cctvCatalogBox) })),
      cctvCatalogBox),
  });
  grid.appendChild(cctvCatalogPanel);
  loadCctvCatalog(cctvCatalogBox);

  const alprGlobalBox = h("div", { class: "col gap-6" });
  const alprGlobalPanel = panel({
    title: "Global ALPR cameras",
    sub: "DeFlock / OpenStreetMap · ODbL",
    icon: "camera",
    cls: "span-2",
    body: h("div", { class: "col" },
      h("div", { class: "settings-subhead", text: "Overlay" }),
      settingsDetails("Coverage and license",
        h("p", { class: "settings-note-text", text: "Downloads the US and Canada DeFlock ALPR GeoJSON (~39 MB) into fielddata/maps/alpr. The map shows individual cameras when zoomed in and clusters at low zoom. Manual refresh only; locations are community-mapped — verify on OpenStreetMap." })),
      h("div", { class: "settings-actions" },
        btn("REFRESH GLOBAL ALPR", { icon: "download", tone: "primary", onClick: () => refreshGlobalAlpr(alprGlobalBox) }),
        btn("STATUS", { icon: "info", onClick: () => loadAlprStatus(alprGlobalBox) })),
      alprGlobalBox),
  });
  grid.appendChild(alprGlobalPanel);
  loadAlprStatus(alprGlobalBox);

  /* ------------------------------------------------------------ security */
  const secPanel = panel({
    title: "Data custody",
    icon: "shield",
    body: h("div", { class: "col" },
      h("div", { class: "settings-subhead", text: "Vault & exports" }),
      h("p", { class: "settings-note-text", text: "The vault remains unlocked until you manually lock it or the app exits. Lock it when you finish handling sensitive notes." }),
      h("div", { class: "settings-actions" },
        btn("VAULT & NOTES", { icon: "lock", onClick: () => { location.hash = "#/security?tab=vault"; } }),
        btn("EXPORT JSON", { icon: "download", onClick: () => download("/api/logistics/export?fmt=json", "darksec-export.json") }),
        btn("EXPORT CSV", { icon: "download", onClick: () => download("/api/logistics/export?fmt=csv", "darksec-export.csv") })),
      settingsDetails("Custody and recovery",
        h("p", { class: "settings-note-text", text: "Encrypted notes are never included in exports or backups in plaintext. Losing the vault passphrase means losing the notes; there is no recovery key." }))),
  });
  /* ---------------------------------------------------------- assistant */
  const assistantEnabled = checkbox("Enable Delamain (local AI / Ollama)", !!settings.assistant_enabled);
  const assistantThink = checkbox("Enable model thinking/reasoning", !!settings.assistant_think);
  const assistantTools = checkbox("Allow Delamain tools (live status, records, library, vault notes)", settings.assistant_tools !== false);
  const assistantToolsAuto = checkbox("Load tools only when needed (faster)", settings.assistant_tools_auto !== false);
  const assistantSystemTools = checkbox("Allow Delamain system file tools (list/read/write, non-sudo)", !!settings.assistant_system_tools);
  const assistantSystemRoot = input({ value: settings.assistant_system_root || "~", placeholder: "~" });
  const assistantMedicalTools = checkbox("Allow Delamain medical record reads (patients, vitals, meds)", !!settings.assistant_medical_tools);
  const assistantHistoryEncrypted = checkbox("Encrypt chat history with the vault (requires unlocked vault)", !!settings.assistant_history_encrypted);
  const assistantLibrary = checkbox("Auto-include library excerpts for manual/document questions", settings.assistant_library_context !== false);
  const assistantHistoryFilter = checkbox("Filter risky/refused topics from chat history", settings.assistant_history_filter !== false);
  const ollamaBase = input({ value: settings.ollama_base_url || "http://127.0.0.1:11434", placeholder: "http://127.0.0.1:11434" });
  const ollamaModel = input({ value: settings.ollama_model || "", placeholder: "e.g. llama3.2, mistral, qwen3.5:4b" });
  const assistantTemp = input({ type: "number", step: "0.1", min: "0", max: "2", value: settings.assistant_temperature ?? 0.2 });
  const assistantTimeout = input({ type: "number", step: "1", min: "5", max: "1800", value: settings.assistant_timeout_sec ?? 300 });
  const assistantCtx = input({ type: "number", step: "512", min: "512", max: "32768", value: settings.assistant_num_ctx ?? 4096 });
  const assistantMaxTokens = input({ type: "number", step: "512", min: "128", max: "8192", value: settings.assistant_max_tokens ?? 2048 });
  function parsePersonalities(raw) {
    let list = raw;
    if (typeof list === "string") {
      try { list = JSON.parse(list); } catch { list = []; }
    }
    if (!Array.isArray(list)) list = [];
    return list
      .filter((p) => p && typeof p === "object" && p.name && p.prompt)
      .map((p) => ({ id: String(p.id || ""), name: String(p.name), prompt: String(p.prompt) }));
  }
  let personalities = parsePersonalities(settings.assistant_personalities);
  if (!personalities.length) {
    personalities = [{ id: "field", name: "Field standard", prompt: String(settings.assistant_system_prompt || "") }];
  }
  let activePersonalityId = String(settings.assistant_personality || personalities[0].id);
  if (!personalities.some((p) => p.id === activePersonalityId)) activePersonalityId = personalities[0].id;
  const activePersonality = () => personalities.find((p) => p.id === activePersonalityId) || personalities[0];

  const personalitySelect = select(personalities.map((p) => ({ value: p.id, label: p.name })), activePersonalityId);
  const personalityEdit = btn("EDIT", { size: "sm", icon: "edit", onClick: () => editPersonality() });
  const personalityNew = btn("NEW", { size: "sm", icon: "plus", onClick: () => newPersonality() });
  const personalityDelete = btn("DELETE", { size: "sm", tone: "ghost", icon: "trash", onClick: () => deletePersonality() });
  const assistantPrompt = h("textarea", { class: "input mono", rows: "7", style: { width: "100%", resize: "vertical" } });
  assistantPrompt.value = activePersonality().prompt;

  function paintPersonality() {
    personalitySelect.replaceChildren(...personalities.map((p) => h("option", { value: p.id, text: p.name })));
    personalitySelect.value = activePersonalityId;
    assistantPrompt.value = activePersonality().prompt;
    personalityDelete.disabled = personalities.length <= 1;
  }
  async function persistPersonalities(label) {
    try {
      await store.saveSettings({
        assistant_personalities: personalities.map((p) => ({ id: p.id, name: p.name, prompt: p.prompt })),
        assistant_personality: activePersonalityId,
        assistant_system_prompt: activePersonality().prompt,
      });
      toast(label);
      status = await store.loadStatus({ force: true });
    } catch (err) { toast(err.message || "Could not save personality", "error"); }
  }
  function personalityDialog({ title, sub, name = "", prompt = "", onSave }) {
    const nameIn = input({ value: name, maxlength: 60 });
    const promptIn = h("textarea", { class: "input mono", rows: "10", style: { width: "100%", resize: "vertical" } });
    promptIn.value = prompt;
    const m = modal({
      title, sub,
      body: h("div", { class: "col gap-10" },
        field("NAME", nameIn, "Shown in the personality selector."),
        field("SYSTEM PROMPT", promptIn, "How Delamain should sound and what to prioritise. Safety and tool rules still apply.")),
      actions: [
        btn("CANCEL", { tone: "ghost", onClick: () => m.close() }),
        btn("SAVE", { tone: "primary", icon: "save", onClick: () => {
          const nm = nameIn.value.trim();
          const pr = promptIn.value.trim();
          if (!nm || !pr) { toast("Personality name and prompt are both required", "warn"); return; }
          m.close();
          onSave(nm, pr);
        } }),
      ],
    });
  }
  function newPersonality() {
    personalityDialog({
      title: "New personality",
      sub: "Add another voice and behavior preset for Delamain",
      prompt: assistantPrompt.value,
      onSave: async (nm, pr) => {
        const id = `p-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
        personalities.push({ id, name: nm, prompt: pr });
        activePersonalityId = id;
        paintPersonality();
        await persistPersonalities(`Personality “${nm}” added`);
      },
    });
  }
  function editPersonality() {
    const p = activePersonality();
    personalityDialog({
      title: "Edit personality", sub: p.name,
      name: p.name, prompt: p.prompt,
      onSave: async (nm, pr) => {
        p.name = nm;
        p.prompt = pr;
        paintPersonality();
        await persistPersonalities(`Personality “${nm}” saved`);
      },
    });
  }
  async function deletePersonality() {
    const p = activePersonality();
    if (personalities.length <= 1) { toast("Keep at least one personality", "warn"); return; }
    const ok = await confirmDialog({
      title: "Delete personality", confirmText: "DELETE", danger: true,
      message: `Delete “${p.name}”? The remaining personalities are untouched.`,
    });
    if (!ok) return;
    personalities = personalities.filter((x) => x.id !== p.id);
    activePersonalityId = personalities[0].id;
    paintPersonality();
    await persistPersonalities(`Personality “${p.name}” deleted`);
  }
  personalitySelect.addEventListener("change", async () => {
    activePersonalityId = personalitySelect.value;
    assistantPrompt.value = activePersonality().prompt;
    await persistPersonalities(`Personality: ${activePersonality().name}`);
  });
  paintPersonality();
  const assistantSafety = settingsDetails("Safety, privacy and tool boundaries",
    h("div", { class: "col gap-6" },
      h("div", { class: "callout small", text: "Thinking/reasoning can improve complex answers but is much slower on CPU-only systems (especially Qwen 3.5). If responses stall, disable thinking or increase timeout." }),
      h("div", { class: "callout small amber", text: "The app calls Ollama through the local backend. AI output can be wrong or incomplete—verify critical medical, navigation, legal, and hazard decisions." }),
      h("div", { class: "callout small amber", text: "System file tools run as your user with no sudo. Writes are restricted to the configured root, existing files are backed up, and credential/key paths are blocked. Leave this off unless you need it." }),
      h("div", { class: "callout small amber", text: "Medical record tools are read-only and expose patient identities, vitals and medication history to the local model. Verify patient identity and do not treat AI output as diagnosis or prescription." }),
      h("div", { class: "callout small amber", text: "Encrypted chat history stores conversation titles and messages with the vault key. The vault must be configured and unlocked; when it is locked, chats are not saved and history cannot be read. Toggling the setting migrates existing history while the vault is unlocked." })));
  assistantSafety.classList.add("warn");
  /* ------------------------------------------------- Ollama runtime */
  const ollamaRuntimeBox = h("div", { class: "col gap-8" });
  const ollamaJobLog = h("pre", {
    class: "update-log",
    style: { margin: 0, whiteSpace: "pre-wrap", maxHeight: "170px" },
    text: "No setup job running.",
  });
  const ollamaCancel = btn("CANCEL JOB", { size: "sm", tone: "danger", onClick: async () => {
    if (!ollamaJobId) return;
    try {
      await api.post(`/api/assistant/jobs/${encodeURIComponent(ollamaJobId)}/cancel`, {});
      toast("Cancelling Ollama job…", "warn");
    } catch (err) { toast(err.message || "Could not cancel the job", "error"); }
  } });
  ollamaCancel.hidden = true;
  const ollamaCustom = input({ placeholder: "custom model, e.g. deepseek-r1:8b or hf.co/user/repo:tag" });
  let ollamaRuntime = null;
  let ollamaJobId = null;
  let ollamaPollTimer = null;

  const ollamaPanel = panel({
    title: "Ollama runtime",
    sub: "Local model engine · install, start and pull",
    icon: "cpu",
    cls: "span-2",
    body: h("div", { class: "col gap-8" },
      ollamaRuntimeBox,
      h("div", { class: "row gap-6", style: { alignItems: "flex-end" } },
        h("div", { class: "grow" }, field("CUSTOM MODEL", ollamaCustom,
          "Any Ollama model name; pulled with `ollama pull`. Model names are validated.")),
        btn("PULL CUSTOM", { size: "sm", icon: "download", onClick: () => pullOllama(ollamaCustom.value.trim()) })),
      h("div", { class: "row gap-6" },
        h("span", { class: "tiny muted grow", text: "Setup log · newest first" }),
        ollamaCancel),
      ollamaJobLog),
  });

  async function loadOllamaRuntime() {
    try {
      const [rt, st] = await Promise.all([
        api.get("/api/assistant/runtime"),
        api.get("/api/assistant/status").catch(() => null),
      ]);
      ollamaRuntime = {
        ...rt,
        reachable: !!st?.reachable,
        statusError: st?.error || "",
        configured: st?.model || "",
        installedModels: (st?.models || []).map((m) => m.name),
      };
    } catch (err) {
      ollamaRuntime = { statusError: err.message };
    }
    renderOllamaRuntime();
  }

  function renderOllamaRuntime() {
    ollamaRuntimeBox.replaceChildren();
    const rt = ollamaRuntime || {};
    if (!rt.platform) {
      ollamaRuntimeBox.appendChild(h("div", { class: "callout danger",
        text: rt.statusError || "Ollama runtime status unavailable" }));
      return;
    }
    const installedNames = new Set((rt.installedModels || []).map((n) => String(n)));
    ollamaRuntimeBox.appendChild(h("div", { class: "tiny muted wrap-any", text:
      `${rt.installed ? `Engine installed${rt.version ? ` · ${rt.version}` : ""}` : "Engine not installed"} · ` +
      `${rt.reachable ? "daemon reachable" : "daemon not reachable"}` +
      (rt.configured ? ` · active model ${rt.configured}` : " · no active model") }));

    const actions = h("div", { class: "row gap-6 wrap" });
    if (!rt.installed && rt.install_command) {
      actions.appendChild(btn("INSTALL OLLAMA", { size: "sm", tone: "primary", icon: "download",
        disabled: !rt.can_install, onClick: installOllama }));
      actions.appendChild(btn("COPY COMMAND", { size: "sm", tone: "ghost",
        onClick: () => copyText(rt.install_command) }));
    }
    if (rt.installed && !rt.reachable) {
      actions.appendChild(btn("START OLLAMA", { size: "sm", tone: "primary", icon: "play",
        onClick: startOllamaServer }));
    }
    actions.appendChild(btn("REFRESH", { size: "sm", tone: "ghost", onClick: loadOllamaRuntime }));
    ollamaRuntimeBox.appendChild(actions);

    if (!rt.installed && rt.install_command) {
      ollamaRuntimeBox.appendChild(h("div", { class: "tiny muted wrap-any", text:
        `${rt.install_note || "Install Ollama, then press REFRESH."} ` +
        `Command: ${rt.install_command}` }));
    }

    const models = rt.models || [];
    if (models.length) {
      ollamaRuntimeBox.appendChild(h("div", { class: "settings-subhead", text: "Curated models" }));
      const list = h("div", { class: "col gap-6" });
      for (const m of models) {
        const isInstalled = installedNames.has(m.name)
          || installedNames.has(String(m.name).split(":")[0]);
        const isActive = rt.configured === m.name;
        const actionsCell = h("div", { class: "row gap-6" });
        if (isActive) actionsCell.appendChild(badge("ACTIVE", "green"));
        else if (isInstalled) actionsCell.appendChild(btn("USE", { size: "sm", tone: "ghost",
          onClick: () => useOllamaModel(m.name) }));
        else actionsCell.appendChild(btn("PULL", { size: "sm", tone: "primary", icon: "download",
          onClick: () => pullOllama(m.name) }));
        list.appendChild(h("div", { class: "list-item" },
          h("div", { class: "li-main" },
            h("div", { class: "li-title", text: `${m.name}${m.label ? ` · ${m.label}` : ""}` }),
            h("div", { class: "li-sub", text: `${m.size || ""}${m.note ? ` · ${m.note}` : ""}` })),
          actionsCell));
      }
      ollamaRuntimeBox.appendChild(list);
    }
  }

  async function startOllamaJob(path, body, label) {
    try {
      const job = await api.post(path, body);
      ollamaJobId = job.id;
      ollamaCancel.hidden = false;
      ollamaJobLog.textContent = `${label}…`;
      ollamaPoll();
    } catch (err) {
      toast(err.message || `${label} failed`, "error");
    }
  }
  function installOllama() {
    startOllamaJob("/api/assistant/install", {}, "Installing Ollama");
  }
  function pullOllama(model) {
    if (!model) { toast("Enter a model name", "warn"); return; }
    startOllamaJob("/api/assistant/pull", { model }, `Pulling ${model}`);
  }
  async function startOllamaServer() {
    try {
      await api.post("/api/assistant/serve", {});
      toast("Starting Ollama…", "warn");
      setTimeout(loadOllamaRuntime, 1800);
    } catch (err) { toast(err.message || "Could not start Ollama", "error"); }
  }
  async function useOllamaModel(model) {
    try {
      await store.saveSettings({ ollama_model: model });
      ollamaModel.value = model;
      toast(`Active model: ${model}`, "success");
      await loadOllamaRuntime();
      await testAssistant();
    } catch (err) { toast(err.message || "Could not set the model", "error"); }
  }
  async function ollamaPoll() {
    if (ollamaPollTimer) { clearTimeout(ollamaPollTimer); ollamaPollTimer = null; }
    if (!ollamaJobId) return;
    try {
      const job = await api.get(`/api/assistant/jobs/${encodeURIComponent(ollamaJobId)}`);
      // Newest first, matching the other logs in the app.
      ollamaJobLog.textContent = (job.log || []).slice(-120).reverse().join("\n") || "Starting…";
      if (job.state === "running") {
        ollamaPollTimer = setTimeout(ollamaPoll, 1200);
        return;
      }
      ollamaJobId = null;
      ollamaCancel.hidden = true;
      if (job.state === "done") {
        toast(job.kind === "install" ? "Ollama installed" : `Pulled ${job.model || "model"}`, "success");
      } else if (job.state === "cancelled") {
        toast("Ollama job cancelled", "warn");
      } else {
        toast(job.error || `Ollama job ${job.state}`, "error");
      }
      await loadOllamaRuntime();
      // If nothing was configured yet, the model just pulled becomes active.
      if (job.kind === "pull" && job.model && !ollamaRuntime?.configured) {
        try {
          await store.saveSettings({ ollama_model: job.model });
          ollamaModel.value = job.model;
          toast(`Active model set to ${job.model}`, "success");
        } catch { /* leave the operator to press USE */ }
      }
      await testAssistant();
    } catch (err) {
      ollamaJobLog.textContent = `Status unavailable: ${err.message}`;
      ollamaPollTimer = setTimeout(ollamaPoll, 3000);
    }
  }
  cleanups.push(() => { if (ollamaPollTimer) clearTimeout(ollamaPollTimer); });
  loadOllamaRuntime();

  const assistantPanel = panel({
    title: "Delamain / Ollama",
    sub: "Local AI model integration for assistant chat and field support",
    icon: "cpu",
    cls: "span-2",
    body: h("div", { class: "settings-assistant-layout" },
      h("div", { class: "col gap-10" },
        assistantEnabled,
        h("div", { class: "settings-subhead", text: "Tools & behavior" }),
        h("div", { class: "settings-check-grid" },
          assistantTools, assistantToolsAuto, assistantLibrary, assistantThink,
          assistantSystemTools, assistantMedicalTools, assistantHistoryEncrypted, assistantHistoryFilter),
        h("div", { class: "settings-subhead", text: "Model connection" }),
        h("div", { class: "form-grid" },
          field("Ollama base URL", ollamaBase, "Local endpoint. Default: http://127.0.0.1:11434"),
          field("Model", ollamaModel, "Must be pulled in Ollama (e.g. `ollama pull llama3.2`)."),
          h("div", { class: "wide" }, field("System tools root", assistantSystemRoot, "Paths are restricted to this root. Sensitive credential paths are blocked. Runs as your user; never sudo.")))),
      h("div", { class: "col gap-10" },
        h("div", { class: "settings-subhead", text: "Generation limits" }),
        h("div", { class: "form-grid" },
          field("Temperature", assistantTemp), field("Timeout (sec)", assistantTimeout, "Per-request Ollama read timeout. The chat waits this long for activity before reporting a stall."),
          field("Context tokens", assistantCtx), field("Max reply tokens", assistantMaxTokens, "Raise for long guides. 2048 is the default; higher is slower on CPU. If answers stop mid-sentence, increase this.")),
        h("div", { class: "settings-subhead", text: "Personality" }),
        h("div", { class: "row wrap gap-6", style: { alignItems: "flex-end" } },
          h("div", { style: { flex: "1 1 220px" } }, field("ACTIVE", personalitySelect)),
          personalityEdit, personalityNew, personalityDelete),
        field("SYSTEM PROMPT", assistantPrompt, "Edit the selected personality here, or use EDIT/NEW to manage the list. Saved with SAVE ASSISTANT."),
        h("div", { class: "settings-actions" },
          btn("SAVE ASSISTANT", { tone: "primary", icon: "save", onClick: saveAssistant }),
          btn("TEST CONNECTION", { icon: "refresh", onClick: testAssistant }),
          btn("OPEN ASSISTANT", { icon: "cpu", tone: "ghost", onClick: () => { location.hash = "#/assistant"; } })),
        assistantSafety)),
  });
  addSectionHead("assistant");
  grid.appendChild(ollamaPanel);
  grid.appendChild(assistantPanel);
  const voicePanelNode = await voicePanel();
  grid.appendChild(voicePanelNode);
  cleanups.push(() => voicePanelNode.__cleanup?.());

  async function saveAssistant() {
    activePersonality().prompt = assistantPrompt.value;
    await saveSimple({
      assistant_enabled: assistantEnabled.querySelector("input").checked,
      assistant_think: assistantThink.querySelector("input").checked,
      assistant_tools: assistantTools.querySelector("input").checked,
      assistant_tools_auto: assistantToolsAuto.querySelector("input").checked,
      assistant_system_tools: assistantSystemTools.querySelector("input").checked,
      assistant_system_root: assistantSystemRoot.value.trim() || "~",
      assistant_medical_tools: assistantMedicalTools.querySelector("input").checked,
      assistant_history_encrypted: assistantHistoryEncrypted.querySelector("input").checked,
      assistant_library_context: assistantLibrary.querySelector("input").checked,
      assistant_history_filter: assistantHistoryFilter.querySelector("input").checked,
      ollama_base_url: ollamaBase.value.trim(),
      ollama_model: ollamaModel.value.trim(),
      assistant_temperature: Number(assistantTemp.value),
      assistant_timeout_sec: Number(assistantTimeout.value),
      assistant_num_ctx: Number(assistantCtx.value),
      assistant_max_tokens: Number(assistantMaxTokens.value),
      assistant_system_prompt: assistantPrompt.value,
      assistant_personality: activePersonalityId,
      assistant_personalities: personalities.map((p) => ({ id: p.id, name: p.name, prompt: p.prompt })),
    }, "Assistant settings saved");
  }
  async function testAssistant() {
    toast("Testing Ollama connection…", "warn");
    try {
      const r = await api.get("/api/assistant/status");
      if (r.reachable) toast(`Ollama reachable · ${(r.models||[]).length} model(s)${r.warning ? " · " + r.warning : ""}`, "ok");
      else toast(r.error || "Ollama not reachable", "error");
    } catch (e) { toast(e.message, "error"); }
  }

  /* ------------------------------------------------------------- system */
  const sys = status.system || {};
  const sysBox = h("div", { class: "col" });
  sysBox.appendChild(kv([
    ["Host", sys.hostname || "—"],
    ["Platform", sys.platform || "—"],
    ["CPU", `${sys.cpu_count ?? "—"} cores · load ${sys.load_1m ?? "—"}`],
    ["Memory", `${fmt.num(sys.memory_pct, 1)}% used`],
    ["Disk", `${fmt.num(sys.disk_pct, 1)}% used · ${fmt.bytes(sys.disk_free)} free`],
    ["Data directory", sys.data_dir || "—"],
    ["Database", fmt.bytes(sys.db_bytes)],
    ["Uptime", fmt.duration(sys.uptime_s)],
    ["Version", `NightWatch ${status.version || ""} · ${status.codename || ""}`],
  ]));
  const auditBox = h("div", { class: "list" });
  const auditSummary = h("span", { text: "Recent audit events" });
  const auditDetails = settingsDetails(auditSummary, auditBox);
  const sysPanel = panel({
    title: "Platform & audit",
    icon: "cpu",
    cls: "span-2",
    tools: [btn("REFRESH", { size: "sm", icon: "refresh", onClick: () => loadAudit(auditBox).then((n) => { auditSummary.textContent = `Recent audit events · ${n}`; }) })],
    body: h("div", { class: "col" },
      h("div", { class: "settings-subhead", text: "Host" }),
      sysBox,
      h("div", { class: "settings-subhead", text: "Audit trail" }),
      auditDetails),
  });
  addSectionHead("system");
  grid.appendChild(sysPanel);
  grid.appendChild(secPanel);
  loadAudit(auditBox).then((n) => { auditSummary.textContent = `Recent audit events · ${n}`; });

  /* ------------------------------------------------------ program updates */
  const updateBox = h("div", { class: "col" });
  const updateMsg = h("div", { class: "callout small", text: "Checking local update state…" });
  const updateBar = progressBar(0);
  const updateBarText = h("div", { class: "tiny muted", text: "Idle" });
  const updateLog = h("div", { class: "update-log", role: "log", "aria-live": "polite" });
  const updateProgressWrap = h("div", { class: "col gap-6", style: { display: "none" } },
    updateBar, updateBarText, updateLog);
  let updateRunning = false;
  const updateCheckBtn = btn("CHECK FOR UPDATES", { icon: "refresh", onClick: checkUpdates });
  const updateApplyBtn = btn("UPDATE NOW", { tone: "primary", icon: "download", onClick: applyUpdate, disabled: true });
  const updatePanel = panel({
    title: "Program updates",
    icon: "download",
    sub: "Fast-forward only · from the configured git remote",
    body: h("div", { class: "col gap-8" },
      h("div", { class: "settings-subhead", text: "Git remote" }),
      updateBox,
      updateMsg,
      updateProgressWrap,
      h("div", { class: "settings-actions" }, updateCheckBtn, updateApplyBtn),
      settingsDetails("What an update changes",
        h("p", { class: "settings-note-text", text: "Updating fetches and fast-forwards program files from origin. The progress bar and log show each step: checking, fetching, backing up local changes, fast-forwarding, reapplying local edits and finishing. Operator data in fielddata/ is ignored by git and is never changed. Local tracked edits are saved to fielddata/backups and reapplied; untracked files are kept. Restart NightWatch after a successful update to run the new code. Checking for updates contacts the configured remote." }))),
  });
  grid.appendChild(updatePanel);
  loadUpdateStatus();

  /* ------------------------------------------------------------ backups */
  const backupsBox = h("div", { class: "list" });
  const backupPanel = panel({
    title: "Local backups",
    icon: "save",
    cls: "span-2",
    body: h("div", { class: "col" },
      h("div", { class: "settings-subhead", text: "Archives" }),
      h("p", { class: "settings-note-text", text: "Backups contain operator data and settings, not document files or plaintext notes. Copy them to removable media and protect them." }),
      h("div", { class: "settings-actions" }, btn("CREATE BACKUP", { tone: "primary", icon: "save", onClick: backupNow })),
      backupsBox),
  });
  grid.appendChild(backupPanel);
  loadBackups(backupsBox);

  /* -------------------------------------------------------------- actions */
  async function saveIdentity() {
    await saveSimple({
      callsign: callsign.value.trim() || "NIGHTWATCH",
      team: team.value.trim(),
      operator: operator.value.trim(),
      theme_mode: themeMode.value,
      dark_theme: darkTheme.value,
      light_theme: lightTheme.value,
      theme: themeMode.value === "light" ? lightTheme.value : darkTheme.value,
      accent: accent.value,
      font_scale: Number(fontScale.value),
      grid_format: gridFormat.value,
      units: units.value,
      date_format: dateFormat.value,
      timezone: timezone.value.trim() || "auto",
      epoch: epoch.value.trim(),
      scanlines: scanlines.querySelector("input").checked,
      sound: sound.querySelector("input").checked,
      opsec_mode: opsec.querySelector("input").checked,
    }, "Identity saved");
  }

  async function savePosition() {
    const la = Number(lat.value), lo = Number(lon.value);
    if (!Number.isFinite(la) || la < -90 || la > 90) { toast("Latitude must be -90 to 90", "warn"); return; }
    if (!Number.isFinite(lo) || lo < -180 || lo > 180) { toast("Longitude must be -180 to 180", "warn"); return; }
    const isGpsCandidate = gpsCandidate
      && Math.abs(la - Number(gpsCandidate.lat)) < 1e-7
      && Math.abs(lo - Number(gpsCandidate.lon)) < 1e-7;
    const metadata = isGpsCandidate ? gpsPositionMetadata(gpsCandidate) : manualPositionMetadata();
    await saveSimple({
      lat: la, lon: lo, elevation_m: Number(elevation.value) || 0,
      declination: Number(declination.value) || 0,
      position_stale_hours: Number(staleHours.value) || 6,
      position_accept_radius_m: Number(acceptRadius.value) || 500,
      ...metadata,
    }, "Position saved");
    gpsCandidate = null;
    render(root);
  }

  async function saveStaleness() {
    const hours = Number(staleHours.value);
    const radius = Number(acceptRadius.value);
    if (!Number.isFinite(hours) || hours < 0.1 || hours > 168) {
      toast("Stale hours must be between 0.1 and 168", "warn");
      return;
    }
    if (!Number.isFinite(radius) || radius < 10 || radius > 10000) {
      toast("Same-location radius must be between 10 and 10000 m", "warn");
      return;
    }
    if (await saveSimple({
      position_stale_hours: hours,
      position_accept_radius_m: radius,
    }, "Fix staleness saved")) {
      render(root);
    }
  }

  async function currentFixForAccept() {
    try {
      const g = await api.get("/api/nav/gps");
      if (g?.fix && Number.isFinite(Number(g.lat)) && Number.isFinite(Number(g.lon))) {
        return { lat: Number(g.lat), lon: Number(g.lon), source: "gpsd" };
      }
    } catch {}
    if (navigator.geolocation) {
      return await new Promise((resolve) => {
        let done = false;
        const finish = (value) => {
          if (done) return;
          done = true;
          resolve(value);
        };
        try {
          navigator.geolocation.getCurrentPosition(
            (pos) => finish({
              lat: pos.coords.latitude,
              lon: pos.coords.longitude,
              source: "browser",
            }),
            () => finish(null),
            { enableHighAccuracy: true, timeout: 8000, maximumAge: 60000 },
          );
        } catch {
          finish(null);
        }
      });
    }
    return null;
  }

  async function acceptStaleFix() {
    const savedLat = Number(settings.lat);
    const savedLon = Number(settings.lon);
    if (!Number.isFinite(savedLat) || !Number.isFinite(savedLon)) {
      toast("No saved GPS/phone position to accept", "warn");
      return;
    }
    const radius = Number(acceptRadius.value) || 500;
    acceptStaleBtn.disabled = true;
    try {
      const current = await currentFixForAccept();
      let confirmed = false;
      if (!current) {
        confirmed = await confirmDialog({
          title: "Accept stale fix?",
          message: `No live GPS/browser fix is available. Confirm you are still within ${fmt.num(radius, 0)} m of the saved position ${savedLat.toFixed(5)}, ${savedLon.toFixed(5)}.`,
          confirmText: "ACCEPT FIX",
        });
        if (!confirmed) return;
      }
      const payload = { radius_m: radius, confirmed };
      if (current) {
        payload.lat = current.lat;
        payload.lon = current.lon;
        payload.source = current.source;
      }
      const out = await api.post("/api/position/accept-stale", payload);
      toast(out.distance_m != null
        ? `Stale fix accepted; current fix ${fmt.num(out.distance_m, 0)} m away`
        : "Stale fix accepted as still valid", "ok");
      await store.loadStatus({ force: true });
      render(root);
    } catch (err) {
      toast(err.message || "Could not accept the stale fix", "error");
    } finally {
      try { acceptStaleBtn.disabled = false; } catch {}
    }
  }

  async function saveRadio() {
    await saveSimple({ sdr_lna_gain: Number(lna.value), sdr_rx_gain: Number(vga.value), sdr_amp: amp.querySelector("input").checked }, "Radio defaults saved");
  }

  async function saveMap() {
    const nextCache = mapCache.value.trim();
    const oldCache = String(settings.map_cache_path || "");
    const nextMbtiles = mbtiles.value.trim();
    const oldMbtiles = String(settings.mbtiles_path || "").trim();
    if (nextMbtiles && nextMbtiles !== oldMbtiles) {
      const ok = await confirmDialog({
        title: "External map pack — experimental",
        message: "Using map packs downloaded separately (MBTiles / USB tile folders) is experimental and still a work in progress. " +
          "Some packs may not render labels, roads, or styles correctly. Raster packs work in 2D and 3D; vector/PBF packs work best in 3D GL. " +
          "Keep the drive mounted while using it, and verify the map before relying on it in the field.",
        confirmText: "USE MAP PACK",
      });
      if (!ok) return;
    }
    const patch = {
      tile_source: tileSource.value, mbtiles_path: nextMbtiles,
      carto_api_key: cartoApiKey.value.trim(),
      map_vector: mapVector.querySelector("input").checked,
      map_auto_pack: mapAutoPack.querySelector("input").checked,
      map_auto_resume: mapAutoResume.querySelector("input").checked,
      map_space_background: mapSpace.querySelector("input").checked,
      map_labels_overlay: mapLabels.querySelector("input").checked,
      map_cache_path: nextCache,
    };
    if (nextCache !== oldCache) {
      let stats = null;
      // Never wait for a full cache inventory here; the switch itself only
      // needs to know whether anything is stored.
      try { stats = await api.get("/api/map/cache/status?wait=0"); } catch { stats = null; }
      const hasTiles = stats ? (stats.pending ? !!stats.has_tiles : Number(stats.tile_count) > 0) : false;
      if (hasTiles) {
        let destination = nextCache;
        if (!destination) {
          const locations = await api.get("/api/map/cache/locations").catch(() => null);
          destination = (locations?.items || []).find((item) => item.default)?.path || "";
        }
        const choice = await cacheSwitchChoice(stats.path || oldCache || "the current folder",
          destination, stats.pending ? null : stats.tile_count,
          stats.pending ? 0 : stats.total_mb, stats.pending ? 0 : stats.disk_mb);
        if (choice === "cancel") {
          toast("Tile cache location unchanged", "warn");
          return;
        }
        if (choice === "copy") {
          if (!destination) {
            toast("Could not determine the default cache folder", "error");
            return;
          }
          try {
            await copyCacheTo(destination);
            toast(stats.pending ? "Copy finished" : `Copied ${Number(stats.tile_count).toLocaleString()} tiles`, "success");
          } catch (err) {
            toast(`Copy failed: ${err.message || err}`, "error");
            return;
          }
        }
      }
    }
    const ok = await saveSimple(patch, "Map settings saved");
    if (!ok) return;
    settings.map_cache_path = String(store.settings.map_cache_path ?? nextCache);
    mapCache.value = settings.map_cache_path;
    await refreshCacheStatus(true);
    await loadCacheSummary();
    loadLayers(layersBox);
  }

  async function saveFeed() {
    await saveSimple({
      feed_auto_refresh: feedAuto.querySelector("input").checked,
      feed_refresh_min: Number(feedInterval.value) || 10,
      critical_radius_km: Number(criticalRadius.value) || 2000,
    }, "Sync settings saved");
  }

  async function saveSimple(patch, label) {
    try {
      await store.saveSettings(patch);
      toast(label || "Settings saved");
      status = await store.loadStatus({ force: true });
      return true;
    } catch (err) {
      toast(err.message || "Could not save settings", "error");
      return false;
    }
  }

  let updateInfo = null;

  function renderUpdate(info) {
    updateInfo = info || {};
    const rows = [
      ["Install", updateInfo.root || (updateInfo.frozen ? "packaged build" : "not a git checkout")],
      ["Version", `${updateInfo.version || status.version || "—"}${updateInfo.commit ? ` · ${updateInfo.commit}` : ""}`],
      ["Branch", updateInfo.branch || "—"],
      ["Remote", updateInfo.remote_url || "—"],
      ["Working tree", updateInfo.dirty == null ? "unknown"
        : updateInfo.dirty ? `modified · ${updateInfo.dirty_count} tracked file(s) · backed up on update`
        : updateInfo.untracked_count ? `clean · ${updateInfo.untracked_count} untracked file(s)`
        : "clean"],
    ];
    if (updateInfo.subject) rows.push(["Current commit", `${updateInfo.commit_date || ""} · ${updateInfo.subject}`]);
    if (updateInfo.latest?.commit) rows.push(["Latest", `${updateInfo.latest.commit_date || ""} · ${updateInfo.latest.subject || ""}`]);
    if (updateInfo.checked_at) rows.push(["Last check", fmt.date(updateInfo.checked_at)]);
    if (updateInfo.behind != null) rows.push(["Status", updateInfo.behind > 0 ? `${updateInfo.behind} update commit(s) available` : "up to date"]);
    updateBox.replaceChildren(kv(rows));
    if (updateInfo.dirty_files?.length) {
      const more = updateInfo.dirty_count > updateInfo.dirty_files.length ? " …" : "";
      updateBox.appendChild(h("div", { class: "tiny muted wrap-any", text: `Local changes: ${updateInfo.dirty_files.join(", ")}${more}` }));
    }
    if (updateInfo.untracked_count) {
      updateBox.appendChild(h("div", { class: "tiny muted", text: `${updateInfo.untracked_count} untracked file(s) will be kept; files the update would create are moved to the backup folder first.` }));
    }
    if (updateInfo.backup_dir) {
      updateBox.appendChild(h("div", { class: "tiny muted wrap-any", text: `Last update backup: ${updateInfo.backup_dir}` }));
    }
    if (updateInfo.local_changes) {
      const label = updateInfo.local_changes === "reapplied" ? "Local changes reapplied"
        : updateInfo.local_changes === "saved" ? "Local changes saved to backup (not reapplied)"
        : updateInfo.local_changes === "untracked-moved" ? "Conflicting untracked files moved to backup"
        : "No local changes";
      updateBox.appendChild(h("div", { class: "tiny muted", text: label }));
    }
    let text;
    if (updateInfo.error) text = updateInfo.error;
    else if (updateInfo.frozen) text = "Packaged builds cannot self-update. Install a newer release.";
    else if (updateInfo.repo === false) text = "This installation is not a git checkout, so self-update is unavailable.";
    else if (updateInfo.dirty && updateInfo.update_available) text = `Update available${updateInfo.latest?.commit ? `: ${updateInfo.latest.commit} · ${updateInfo.latest.subject}` : `: ${updateInfo.behind} commit(s) behind`}. Local changes will be backed up and reapplied.`;
    else if (updateInfo.dirty) text = updateInfo.reason || "Local changes will be backed up and reapplied when you update.";
    else if (updateInfo.update_available) text = `Update available${updateInfo.latest?.commit ? `: ${updateInfo.latest.commit} · ${updateInfo.latest.subject}` : `: ${updateInfo.behind} commit(s) behind`}.`;
    else if (updateInfo.behind === 0) text = "Already up to date.";
    else text = "Press CHECK FOR UPDATES to contact the configured remote.";
    const problem = !!(updateInfo.error || updateInfo.frozen || updateInfo.repo === false || updateInfo.dirty || updateInfo.update_available);
    updateMsg.className = `callout small ${problem ? "amber" : ""}`.trim();
    updateMsg.textContent = text;
    updateApplyBtn.disabled = !updateInfo.can_update;
  }

  async function loadUpdateStatus() {
    try {
      renderUpdate(await api.get("/api/update/status"));
    } catch (err) {
      updateMsg.className = "callout small amber";
      updateMsg.textContent = err.message || "Update status unavailable";
    }
    try {
      const job = await api.get("/api/update/job");
      if (job && job.state === "running") {
        updateRunning = true;
        updateApplyBtn.disabled = true;
        updateCheckBtn.disabled = true;
        showUpdateJob(job);
        pollUpdateJob(job.id).finally(() => {
          updateRunning = false;
          updateCheckBtn.disabled = false;
          updateApplyBtn.disabled = !updateInfo?.can_update;
        });
      }
    } catch { /* older backend or no job */ }
  }

  async function checkUpdates() {
    if (updateRunning) return;
    const label = updateCheckBtn.querySelector("span");
    const original = label?.textContent;
    updateCheckBtn.disabled = true;
    if (label) label.textContent = "CHECKING…";
    try {
      const info = await api.post("/api/update/check");
      renderUpdate(info);
      if (info.error) toast(info.error, "error");
      else if (info.update_available) toast(`${info.behind} update commit(s) available`, "warn");
      else toast("Already up to date");
    } catch (err) {
      toast(err.message || "Update check failed", "error");
    } finally {
      updateCheckBtn.disabled = false;
      if (label && original) label.textContent = original;
    }
  }

  function appendUpdateLog(lines) {
    const next = lines || [];
    let start = Number(updateLog.dataset.count || 0);
    // The backend trims its log buffer (600 lines, drops the oldest 200), so
    // the index can move backwards. Rebuild instead of silently going stale.
    if (start > next.length) {
      updateLog.replaceChildren();
      start = 0;
    }
    // Prepend in arrival order: the newest entry ends up at the top, so the
    // operator never has to chase it down a scrollbar.
    for (let i = start; i < next.length; i++) {
      const line = next[i] || {};
      updateLog.prepend(h("div", { class: `update-log-line ${line.level || "info"}` },
        h("span", { class: "ts", text: fmt.time(line.ts) }),
        h("span", { text: line.message || "" })));
    }
    updateLog.dataset.count = String(next.length);
  }

  function showUpdateJob(job) {
    updateProgressWrap.style.display = "";
    const pct = Math.max(0, Math.min(100, Number(job?.percent) || 0));
    const fill = updateBar.firstChild;
    if (fill) fill.style.width = `${pct}%`;
    updateBarText.textContent = `${pct}% · ${job?.step || "Working"}`;
    appendUpdateLog(job?.log || []);
  }

  async function pollUpdateJob(jobId) {
    let lastStep = "";
    while (true) {
      let job;
      try {
        job = await api.get(`/api/update/job/${encodeURIComponent(jobId)}`);
      } catch (err) {
        updateMsg.className = "callout small amber";
        updateMsg.textContent = err.message || "Lost contact with the update job";
        return null;
      }
      showUpdateJob(job);
      if (job.step && job.step !== lastStep) {
        lastStep = job.step;
        updateMsg.className = "callout small";
        updateMsg.textContent = `${job.step} · ${Number(job.percent) || 0}%`;
      }
      if (job.state === "done" || job.state === "error") {
        if (job.result) renderUpdate(job.result);
        if (job.state === "error") {
          const error = job.error || job.result?.error || "Update failed";
          updateMsg.className = "callout small amber";
          updateMsg.textContent = error;
          toast(error, "error", 9000);
        } else if (job.result?.local_changes === "saved") {
          toast(job.result.message || "Updated. Local changes saved to backup.", "warn", 9000);
        } else if (job.result?.updated) {
          toast("Updated. Restart NightWatch to run the new code.", "ok");
        } else {
          toast(job.result?.message || "Already up to date");
        }
        return job;
      }
      await new Promise((resolve) => setTimeout(resolve, 700));
    }
  }

  async function applyUpdate() {
    if (updateRunning) return;
    const ok = await confirmDialog({
      title: "Update NightWatch",
      message: updateInfo?.dirty
        ? `Fetch and fast-forward program files from ${updateInfo?.remote_url || "origin"}? Your modified tracked files will be saved to fielddata/backups (patch + copies) and reapplied on top of the new code. If they conflict, the updated tree stays clean and the backup is kept for manual recovery. Operator data in fielddata/ is not changed. NightWatch must be restarted afterward.`
        : `Fetch and fast-forward program files from ${updateInfo?.remote_url || "origin"}? Operator data in fielddata/ is not changed. NightWatch must be restarted afterward.`,
      confirmText: "UPDATE",
      requireText: "UPDATE",
    });
    if (!ok) return;
    updateRunning = true;
    updateApplyBtn.disabled = true;
    updateCheckBtn.disabled = true;
    updateMsg.className = "callout small";
    updateMsg.textContent = "Starting update…";
    updateProgressWrap.style.display = "";
    updateLog.replaceChildren();
    delete updateLog.dataset.count;
    const fill = updateBar.firstChild;
    if (fill) fill.style.width = "0%";
    updateBarText.textContent = "0% · Starting";
    try {
      const job = await api.post("/api/update/job");
      if (!job?.id) throw new Error("The update job did not start");
      showUpdateJob(job);
      await pollUpdateJob(job.id);
    } catch (err) {
      updateMsg.className = "callout small amber";
      updateMsg.textContent = err.message || "Update failed";
      toast(err.message || "Update failed", "error", 9000);
    } finally {
      updateRunning = false;
      updateCheckBtn.disabled = false;
      updateApplyBtn.disabled = !updateInfo?.can_update;
    }
  }

  function saveTx(enabledCtl, attestedCtl) {
    const enabled = enabledCtl.querySelector("input").checked;
    const attested = attestedCtl.querySelector("input").checked;
    if (!enabled && !attested) {
      saveSimple({ sdr_tx_enabled: false, sdr_tx_attested: false }, "Transmit disabled").then(() => render(root));
      return;
    }
    if (enabled && !attested) { toast("Record the legal attestation before enabling transmit", "warn"); return; }
    const confirmInput = input({ placeholder: "I AM RESPONSIBLE", autocomplete: "off" });
    const m = modal({
      title: "Transmit legal gate",
      sub: "This action is logged",
      narrow: true,
      body: h("div", { class: "col" },
        h("div", { class: "tx-warning", text: "You are about to enable a radio transmitter. Confirm that you are licensed or operating under a lawful emergency exception, that you will use the minimum power necessary, and that you will not transmit on distress, aviation, marine, public-safety or protected frequencies." }),
        field("Type I AM RESPONSIBLE to continue", confirmInput)),
      actions: [
        btn("CANCEL", { tone: "ghost", onClick: () => m.close() }),
        btn("ENABLE TX", { tone: "danger", onClick: async () => {
          if (confirmInput.value.trim().toUpperCase() !== "I AM RESPONSIBLE") {
            toast("Type I AM RESPONSIBLE exactly", "warn");
            return;
          }
          try {
            await store.saveSettings({ sdr_tx_enabled: enabled, sdr_tx_attested: attested, tx_ack: "I AM RESPONSIBLE" });
            toast(enabled ? "Transmit enabled — still requires TRANSMIT per action" : "Attestation recorded", enabled ? "warn" : "");
            m.close();
            render(root);
          } catch (err) {
            toast(err.message || "TX settings rejected", "error");
          }
        } }),
      ],
    });
  }

  async function gpsFix() {
    try {
      const g = await api.get("/api/nav/gps");
      if (!g.fix) { toast(g.note || "No GPS fix available", "warn"); return; }
      gpsCandidate = g;
      lat.value = g.lat; lon.value = g.lon;
      if (g.alt_m != null) elevation.value = Math.round(g.alt_m);
      const accuracy = g.accuracy_m != null && Number.isFinite(Number(g.accuracy_m))
        ? ` · estimated ±${fmt.num(g.accuracy_m, 1)} m` : " · accuracy unavailable";
      positionStatus.className = "callout warn small";
      positionStatus.textContent = `GPS fix captured ${fmt.ago(g.time || new Date().toISOString())}${accuracy}. Review the coordinate and SAVE POSITION to apply it; this is not live tracking.`;
      toast("GPS fix copied — review and save");
      updateCoordPreview();
    } catch (err) { toast(err.message || "GPS unavailable", "error"); }
  }

  async function browserGpsFix() {
    if (!navigator.geolocation) { toast("Browser geolocation not supported", "warn"); return; }
    toast("Requesting location permission…", "warn");
    navigator.geolocation.getCurrentPosition(async (pos) => {
      const c = pos.coords;
      lat.value = c.latitude;
      lon.value = c.longitude;
      if (Number.isFinite(c.altitude)) elevation.value = Math.round(c.altitude);
      const accuracy = Number.isFinite(c.accuracy) ? `±${fmt.num(c.accuracy, 1)} m` : "accuracy unavailable";
      const lanEnabled = !!(store.settings?.lan_access_enabled || lanInput?.checked);
      if (lanEnabled) {
        try {
          await store.saveSettings({
            lat: c.latitude,
            lon: c.longitude,
            elevation_m: Number.isFinite(c.altitude) ? Math.round(c.altitude) : store.settings?.elevation_m,
            position_source: "phone",
            position_updated_at: new Date().toISOString(),
            position_fix_at: new Date().toISOString(),
            position_accuracy_m: Number.isFinite(c.accuracy) ? c.accuracy : null,
            position_mode: 3,
            position_accepted_at: "",
          });
          await store.loadStatus({ force: true });
          const quality = positionConfidence(store.settings);
          positionStatus.className = `callout ${quality.tone} small`;
          positionStatus.textContent = `Phone/browser fix auto-saved over LAN (${accuracy}).`;
          toast("Phone location saved", "ok");
          await updateCoordPreview();
          return;
        } catch (err) {
          toast(err.message || "Could not save phone location", "error");
        }
      }
      positionStatus.className = "callout warn small";
      positionStatus.textContent = `Phone/browser fix captured (${accuracy}). Review the coordinate and SAVE POSITION to apply it; this is not live tracking.`;
      toast("Location captured — review and save", "ok");
      await updateCoordPreview();
    }, (err) => {
      toast(err.message || "Location permission denied", "error");
    }, { enableHighAccuracy: true, timeout: 15000, maximumAge: 0 });
  }

  async function loadPhoneInterfaces() {
    if (store.state.opsec || store.settings?.opsec_mode) return;
    try {
      const out = await api.get("/api/phone-gps/interfaces");
      const items = out.interfaces || [];
      phoneInterface.replaceChildren(
        h("option", { value: "", text: items.length ? "— select computer interface —" : "No active private IPv4 interface" }),
        ...items.map((item) => h("option", {
          value: item.ip,
          text: `${item.interface} · ${item.ip}`,
        })),
      );
      if (items.length) phoneInterface.value = items[0].ip;
      phoneStartButton.disabled = !items.length || !!phoneSessionId;
    } catch (err) {
      phoneInterface.replaceChildren(h("option", { value: "", text: "Could not list local interfaces" }));
      phoneStartButton.disabled = true;
      phoneState.className = "callout danger small";
      phoneState.textContent = err.message || "Could not list local interfaces.";
    }
  }

  async function reattachPhoneGps() {
    if (store.state.opsec || store.settings?.opsec_mode || disposed) return;
    try {
      const status = await api.get("/api/phone-gps/status");
      if (!status || !status.session_id) return;
      if (!["waiting", "receiving", "starting"].includes(status.state)) return;
      phoneSessionId = status.session_id;
      phoneStartButton.disabled = true;
      phoneStopButton.disabled = false;
      if (status.url) {
        try {
          const u = new URL(status.url);
          phoneUrl.textContent = `Phone URL: ${u.protocol}//${u.host}/ · active session`;
        } catch { phoneUrl.textContent = `Phone URL: active session`; }
      }
      const image = h("img", {
        class: "phone-gps-qr",
        alt: "Temporary local HTTPS phone GPS QR code",
        src: `/api/phone-gps/qr.svg?session_id=${encodeURIComponent(phoneSessionId)}`,
      });
      image.addEventListener("error", () => {}, { once: true });
      phoneQrWrap.replaceChildren(image);
      if (!phonePollTimer) phonePollTimer = setInterval(refreshPhoneGps, 1000);
      await refreshPhoneGps();
    } catch {}
  }

  async function startPhoneGps() {
    if (store.state.opsec || store.settings?.opsec_mode) {
      toast("Phone GPS pairing is disabled in OPSEC mode", "warn");
      return;
    }
    if (!phoneInterface.value) {
      toast("Choose an active private network interface first", "warn");
      return;
    }
    phoneStartButton.disabled = true;
    phoneState.className = "callout small";
    phoneState.textContent = "Starting the temporary HTTPS listener on the selected interface…";
    phoneQrWrap.replaceChildren(loading("CREATING ONE-TIME QR"));
    try {
      const session = await api.post("/api/phone-gps/pair", { ip: phoneInterface.value });
      phoneSessionId = session.session_id;
      const image = h("img", {
        class: "phone-gps-qr",
        alt: "Temporary local HTTPS phone GPS QR code",
        src: `/api/phone-gps/qr.svg?session_id=${encodeURIComponent(phoneSessionId)}`,
      });
      image.addEventListener("error", () => {
        phoneQrWrap.replaceChildren(h("div", { class: "callout danger small", text: "Could not load the pairing QR. Stop this session and try again." }));
      }, { once: true });
      phoneQrWrap.replaceChildren(image);
      phoneStartButton.disabled = true;
      phoneStopButton.disabled = false;
      phoneAcceptButton.disabled = true;
      phoneState.className = "callout warn small";
      phoneUrl.textContent = `Phone URL: https://${session.ip}:${session.port}/ · QR expires ${fmt.date(session.expires_at)}`;
      phoneState.textContent = "Scan with the iPhone camera, review the certificate warning, continue only if the IP matches, then tap START GPS in Safari.";
      phonePollTimer = setInterval(refreshPhoneGps, 1000);
      await refreshPhoneGps();
    } catch (err) {
      phoneStartButton.disabled = false;
      phoneQrWrap.replaceChildren();
      phoneState.className = "callout danger small";
      phoneState.textContent = err.message || "Could not start local HTTPS phone GPS.";
      toast(phoneState.textContent, "error");
    }
  }

  async function refreshPhoneGps() {
    if (!phoneSessionId || disposed) return;
    try {
      const status = await api.get("/api/phone-gps/status");
      if (status.state === "disabled") {
        phoneState.className = "callout danger small";
        phoneState.textContent = "Phone GPS listener stopped because OPSEC mode is active.";
        phoneAcceptButton.disabled = true;
        phoneStopButton.disabled = true;
        phoneStartButton.disabled = true;
        clearInterval(phonePollTimer); phonePollTimer = null; phoneSessionId = null;
        phoneQrWrap.replaceChildren();
        phoneUrl.textContent = "";
        return;
      }
      const tone = status.state === "error" || status.state === "expired" ? "danger"
        : status.latest_fix ? "" : "warn";
      phoneState.className = `callout ${tone} small`;
      phoneState.textContent = status.error
        || (status.state === "receiving"
          ? "Phone browser is sending location updates. Each fresh fix is saved automatically as your position."
          : status.state === "expired" ? "Phone GPS session expired. Start a new session."
            : "Waiting for the phone browser to open the QR page and start GPS sharing." );
      const fix = status.latest_fix;
      if (fix) {
        phoneFix.replaceChildren(kv([
          ["PHONE POSITION", opsecActive(store.settings) ? "OP//MASKED" : fmt.coord(fix.lat, fix.lon, 6)],
          ["REPORTED ACCURACY", `±${fmt.num(fix.accuracy_m, 1)} m`],
          ["FIX TIME", fmt.date(fix.timestamp)],
          ["RECEIVED", `${fmt.ago(fix.received_at)} · ${fix.age_seconds}s old`],
          ["ALTITUDE", fix.alt_m != null ? `${fmt.num(fix.alt_m, 1)} m (not applied)` : "not reported"],
          ["AUTO-SAVED", fix.accepted
            ? `yes${fix.accepted_at ? ` · ${fmt.ago(fix.accepted_at)}` : ""}`
            : "pending (OPSEC or write error)"],
        ]));
        phoneAcceptButton.disabled = Number(fix.age_seconds) > 30;
      } else {
        phoneFix.textContent = "No phone fix received.";
        phoneAcceptButton.disabled = true;
      }
      if (status.state === "expired") {
        phoneStartButton.disabled = false;
        phoneStopButton.disabled = true;
        phoneAcceptButton.disabled = true;
        clearInterval(phonePollTimer); phonePollTimer = null; phoneSessionId = null;
        phoneQrWrap.replaceChildren();
        phoneUrl.textContent = "";
      }
    } catch (err) {
      phoneState.className = "callout danger small";
      phoneState.textContent = err.message || "Phone GPS status unavailable.";
    }
  }

  async function acceptPhoneGps() {
    if (!phoneSessionId) return;
    phoneAcceptButton.disabled = true;
    try {
      const fix = await api.post("/api/phone-gps/accept", {});
      await store.loadStatus({ force: true });
      lat.value = store.settings.lat;
      lon.value = store.settings.lon;
      const quality = positionConfidence(store.settings);
      positionStatus.className = `callout ${quality.tone} small`;
      positionStatus.textContent = quality.text;
      phoneState.className = "callout small";
      phoneState.textContent = `Phone fix accepted: ±${fmt.num(fix.accuracy_m, 1)} m · ${fmt.ago(fix.timestamp)}. Listener still open — keep the phone page open to send fresh fixes, or tap STOP to close it.`;
      await updateCoordPreview();
      toast("Phone fix saved; listener still open for fresh fixes", "warn");
      // Keep session/polling active; refreshPhoneGps() will manage accept button state.
      if (phoneSessionId && !phonePollTimer) phonePollTimer = setInterval(refreshPhoneGps, 1000);
      phoneStartButton.disabled = true;
      phoneStopButton.disabled = false;
      await refreshPhoneGps();
    } catch (err) {
      phoneAcceptButton.disabled = false;
      toast(err.message || "Could not accept phone GPS fix", "error");
    }
  }

  async function stopPhoneGps() {
    try { await api.post("/api/phone-gps/stop", {}); }
    catch (err) { toast(err.message || "Could not stop phone GPS listener", "error"); }
    phoneSessionId = null;
    if (phonePollTimer) clearInterval(phonePollTimer);
    phonePollTimer = null;
    phoneQrWrap.replaceChildren();
    phoneFix.textContent = "No phone fix received.";
    phoneState.className = "callout small";
    phoneUrl.textContent = "";
    phoneState.textContent = "Phone GPS listener stopped. The QR is no longer valid.";
      phoneStartButton.disabled = !!(store.state.opsec || store.settings?.opsec_mode || !phoneInterface.value);
    phoneStopButton.disabled = true;
    phoneAcceptButton.disabled = true;
  }

  async function lookupAddress() {
    const query = addressQuery.value.trim();
    if (!query) { toast("Enter an address to look up", "warn"); addressQuery.focus(); return; }
    if (store.state.opsec || store.settings?.opsec_mode) {
      toast("Address lookup is disabled in OPSEC mode", "warn");
      return;
    }
    geocodeButton.disabled = true;
    geocodeResults.replaceChildren(loading("LOOKING UP ADDRESS"));
    try {
      const response = await api.post("/api/nav/geocode", { address: query });
      geocodeResults.replaceChildren();
      if (!(response.results || []).length) {
        geocodeResults.appendChild(emptyState("No matching address", "Try adding the town, region and country, or enter coordinates manually.", "search"));
      } else {
        for (const result of response.results) {
          const row = h("div", { class: "list-item" });
          const details = h("div", { class: "li-main" });
          details.appendChild(h("div", { class: "li-title", text: result.label }));
          details.appendChild(h("div", { class: "li-sub", text: `${Number(result.lat).toFixed(6)}, ${Number(result.lon).toFixed(6)} · ${[result.category, result.type].filter(Boolean).join(" / ") || "place"}` }));
          row.append(details, btn("SET HOME", { size: "sm", tone: "primary", onClick: () => applyGeocodedPosition(result) }));
          geocodeResults.appendChild(row);
        }
      }
      geocodeResults.appendChild(h("div", { class: "tiny muted", text: `${response.attribution || "© OpenStreetMap contributors"} · ${response.cached ? "24-hour in-memory cache" : "one-shot public lookup"}. Address queries are not saved to disk.` }));
    } catch (err) {
      geocodeResults.replaceChildren(h("div", { class: "callout danger small", text: err.message || "Address lookup failed. Enter coordinates manually or try again when online." }));
    } finally {
      geocodeButton.disabled = false;
    }
  }

  async function applyGeocodedPosition(result) {
    try {
      await store.saveSettings({
        lat: Number(result.lat), lon: Number(result.lon),
        ...geocodedPositionMetadata(),
      });
      toast("Home reference coordinates saved; verify the map point and elevation", "warn");
      render(root);
    } catch (err) {
      toast(err.message || "Could not save the selected location", "error");
    }
  }

  async function startIndex() {
    try {
      await api.post("/api/library/index", {
        deep: deep.querySelector("input").checked,
        force: force.querySelector("input").checked,
      });
      toast("Library index started in the background");
      refreshLibrary();
      if (!pollTimer) pollTimer = setInterval(refreshLibrary, 2000);
    } catch (err) { toast(err.message || "Could not start index", "error"); }
  }

  async function refreshLibrary() {
    if (disposed) return;
    try {
      libStats = await api.get("/api/library/stats");
      renderLibrary(libBox, libStats);
      if (!libStats.job?.running && pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    } catch {}
  }

  async function loadBundleStatus() {
    if (disposed) return;
    try {
      const st = await api.get("/api/library/bundle/status");
      const rows = [
        ["Local bundle files", fmt.num(st.local_files || 0, 0)],
        ["Local bundle size", fmt.bytes(st.local_bytes || 0)],
        ["Installed bundle", st.bundle_id || "—"],
        ["Installed", st.installed_at ? fmt.ago(st.installed_at) : "never"],
        ["Disk free", st.disk_free != null ? fmt.bytes(st.disk_free) : "—"],
      ];
      const box = h("div", { class: "col gap-4" }, kv(rows));
      if (st.error) box.appendChild(h("div", { class: "callout small amber", text: String(st.error).slice(0, 300) }));
      bundleStatus.replaceChildren(box);
      if (!bundleUrl.value && st.manifest_url) bundleUrl.value = st.manifest_url;
      renderBundleJob(st.job || {});
      if (st.job && st.job.running) pollBundle();
    } catch (err) {
      bundleStatus.textContent = err.message || "Bundle status unavailable";
    }
  }

  function renderBundleJob(job) {
    const running = !!job.running;
    bundleDownloadBtn.disabled = running;
    bundleCancelBtn.disabled = !running;
    const total = Number(job.total_bytes || 0);
    const done = Number(job.downloaded_bytes || 0);
    const pct = total > 0
      ? (done >= total ? 100 : Math.min(99, Math.floor((done / total) * 100)))
      : 0;
    const fill = bundleProgress.querySelector("span");
    if (fill) fill.style.width = `${pct}%`;
    let text = "";
    if (running) {
      const part = job.part_count ? ` · part ${job.part_index}/${job.part_count}` : "";
      text = `${job.message || "Working"}${part}${done ? ` · ${fmt.bytes(done)}${total ? ` / ${fmt.bytes(total)}` : ""}` : ""}`;
    } else if (job.phase === "complete") {
      text = job.message || "Bundle installed";
    } else if (job.phase === "error") {
      text = job.error || job.message || "Bundle download failed";
    } else if (job.phase === "cancelled") {
      text = "Bundle download cancelled";
    }
    bundleJobText.textContent = text;
    if (job.phase === "complete" && lastBundlePhase !== "complete") {
      lastBundlePhase = "complete";
      toast("Document library bundle installed · metadata index started", "ok");
      refreshLibrary();
      loadBundleStatus();
    } else if (job.phase === "error" && lastBundlePhase !== "error") {
      lastBundlePhase = "error";
      toast(text || "Bundle download failed", "error");
    } else if (job.phase === "cancelled" && lastBundlePhase !== "cancelled") {
      lastBundlePhase = "cancelled";
      toast("Bundle download cancelled", "warn");
    }
  }

  async function pollBundle() {
    if (bundlePoll) clearTimeout(bundlePoll);
    if (disposed) return;
    try {
      const job = await api.get("/api/library/bundle/job");
      renderBundleJob(job);
      if (job.running) {
        bundlePoll = setTimeout(pollBundle, 1000);
      } else {
        loadBundleStatus();
      }
    } catch (err) {
      bundleJobText.textContent = err.message || "Could not read bundle progress";
      bundlePoll = setTimeout(pollBundle, 2000);
    }
  }

  async function downloadBundle() {
    const url = bundleUrl.value.trim();
    if (!url) {
      toast("Enter a document bundle manifest URL", "warn");
      bundleUrl.focus();
      return;
    }
    const ok = await confirmDialog({
      title: "Download document library",
      message: "Download and extract this document bundle? It can be several gigabytes. Only install a bundle you are allowed to redistribute. Existing files are kept.",
      confirmText: "DOWNLOAD",
    });
    if (!ok) return;
    try {
      await store.saveSettings({ document_bundle_manifest_url: url });
      const result = await api.post("/api/library/bundle/download", { url });
      if (!result.ok) {
        toast(result.error || "Could not start bundle download", "error");
        return;
      }
      lastBundlePhase = "";
      toast("Document library download started", "warn");
      pollBundle();
    } catch (err) {
      toast(err.message || "Could not start bundle download", "error");
    }
  }

  async function cancelBundle() {
    try {
      await api.post("/api/library/bundle/cancel");
      toast("Cancelling bundle download…", "warn");
      pollBundle();
    } catch (err) {
      toast(err.message || "Could not cancel bundle download", "error");
    }
  }

  function renderLibrary(target, stats) {
    target.replaceChildren();
    target.appendChild(kv([
      ["Documents", fmt.num(stats.documents || 0, 0)],
      ["Full text", fmt.num(stats.text_indexed || 0, 0)],
      ["Text extracted", fmt.bytes(stats.chars || 0)],
      ["Index size", fmt.bytes(stats.db_bytes || 0)],
    ]));
    const ex = stats.extractors || {};
    const tools = [
      ["pdftotext", !!ex.pdftotext],
      ["pypdf", !!ex.pypdf],
      ["OCR", !!ex.ocr],
      ["DjVu", !!ex.djvutxt],
    ];
    const missing = tools.filter(([, ok]) => !ok).map(([name]) => name);
    if (missing.length) {
      target.appendChild(h("div", { class: "callout small amber mt-10", text: `Missing text tools: ${missing.join(", ")}. Run ./install.sh to install poppler, tesseract OCR and DjVu support.` }));
    } else {
      target.appendChild(h("div", { class: "tiny muted mt-10", text: "Text tools: pdftotext · pypdf · OCR · DjVu" }));
    }
    const job = stats.job || {};
    if (job.running) {
      const pct = job.total
        ? (job.done >= job.total ? 100 : Math.min(99, Math.floor((job.done / job.total) * 100)))
        : 0;
      target.appendChild(h("div", { class: "small muted mt-10", text: `${job.message || "Indexing"} — ${job.done}/${job.total} (${pct}%)${job.errors ? ` · ${job.errors} errors` : ""}` }));
      target.appendChild(progressBar(pct));
      if (job.current) target.appendChild(h("div", { class: "tiny dim truncate", text: job.current }));
    } else if (job.finished) {
      target.appendChild(h("div", { class: "small muted mt-10", text: `Last index: ${job.message || "complete"} · ${fmt.date(job.finished)}` }));
    }
  }

  async function loadLayers(target) {
    try {
      const layers = await api.get("/api/map/layers");
      target.replaceChildren();
      const vec = layers.vector || [];
      const ras = layers.raster || [];
      target.appendChild(h("div", { class: "tiny muted", text: `Vector: ${vec.length ? vec.map((v) => v.name).join(", ") : "none"}` }));
      target.appendChild(h("div", { class: "tiny muted", text: `Raster layers: ${ras.length ? ras.map((r) => r.name).join(", ") : "none"}${ras.length ? "" : " — add tiles under maps/tiles or point at an MBTiles archive"}` }));
    } catch (err) {
      target.replaceChildren(h("div", { class: "tiny danger-text", text: err.message }));
    }
  }

  function mbZoom(info) {
    if (info.minzoom == null && info.maxzoom == null) return "zoom unknown";
    return `z${info.minzoom ?? "?"}–${info.maxzoom ?? "?"}`;
  }

  function mbSummary(info) {
    if (info.directory) {
      const archives = info.archives || [];
      const usable = archives.filter((a) => a.usable);
      if (!usable.length) return { text: info.error || "No readable map archives or tile folders in this folder", ok: false };
      const names = usable.slice(0, 4).map((a) => `${a.file} (${(a.format || "?").toUpperCase()} ${mbZoom(a)})`).join(", ");
      const more = usable.length > 4 ? ` +${usable.length - 4} more` : "";
      const vectorNote = usable.some((a) => a.vector) ? " · vector archives render in the 3D GL map" : "";
      return { text: `READY · ${usable.length}/${archives.length} archive(s): ${names}${more}${vectorNote}`, ok: true };
    }
    if (!info.usable) {
      return { text: info.error || "Archive could not be opened", ok: false };
    }
    if (info.vector) {
      const layerNames = (info.vector_layers || []).slice(0, 6).join(", ");
      const layerNote = layerNames ? ` · layers: ${layerNames}${info.vector_layers.length > 6 ? "…" : ""}` : "";
      return {
        text: `READY · VECTOR ${String(info.format || "pbf").toUpperCase()} · ${mbZoom(info)} · ${String(info.scheme || "tms").toUpperCase()} rows${layerNote} · renders in the 3D GL map`,
        ok: true,
      };
    }
    return {
      text: `READY · ${info.name || info.file} · ${fmt.bytes(info.size_bytes)} · ${String(info.format || "?").toUpperCase()} · ${mbZoom(info)} · ${String(info.scheme || "tms").toUpperCase()} rows`,
      ok: true,
    };
  }

  function showMbStatus(info) {
    const summary = mbSummary(info || {});
    mbStatusText.className = `tiny ${summary.ok ? "muted" : "danger-text"}`;
    mbStatusText.textContent = summary.text;
    mbSuggest.replaceChildren();
    const suggestions = (info && info.suggestions) || [];
    if (!suggestions.length) return;
    mbSuggest.appendChild(h("div", { class: "tiny muted", text: "Found on a mounted drive with the same name:" }));
    for (const item of suggestions.slice(0, 4)) {
      const use = btn("USE THIS", {
        size: "sm", tone: item.usable ? "primary" : "",
        icon: item.usable ? "check" : "warning",
        disabled: !item.usable,
        onClick: async () => {
          const ok = await confirmDialog({
            title: "External map pack — experimental",
            message: "Using map packs downloaded separately (MBTiles / USB tile folders) is experimental and still a work in progress. " +
              "Some packs may not render labels, roads, or styles correctly. Raster packs work in 2D and 3D; vector/PBF packs work best in 3D GL. " +
              "Keep the drive mounted while using it, and verify the map before relying on it in the field.",
            confirmText: "USE MAP PACK",
          });
          if (!ok) return;
          mbtiles.value = item.path;
          await saveSimple({ mbtiles_path: item.path }, "MBTiles archive re-linked");
          showMbStatus(item);
        },
      });
      mbSuggest.appendChild(h("div", { class: "row gap-6 wrap" },
        h("div", { class: "grow mono tiny truncate", text: item.path, title: item.path }),
        badge(item.vector ? "VECTOR" : item.usable ? "READY" : "UNUSABLE",
          item.usable ? (item.vector ? "cyan" : "green") : "red"),
        use));
    }
  }

  async function checkMbtiles(pathText) {
    const path = String(pathText ?? mbtiles.value ?? "").trim();
    if (!path) {
      mbStatusText.className = "tiny muted";
      mbStatusText.textContent = "No local archive configured.";
      mbSuggest.replaceChildren();
      return;
    }
    mbStatusText.className = "tiny muted";
    mbStatusText.textContent = "Checking archive…";
    mbSuggest.replaceChildren();
    try {
      const info = await api.get(`/api/map/mbtiles/info?path=${encodeURIComponent(path)}`);
      showMbStatus(info);
    } catch (err) {
      mbStatusText.className = "tiny danger-text";
      mbStatusText.textContent = err.message || "Could not check archive";
    }
  }

  async function diagnoseMbtiles() {
    const typed = String(mbtiles.value || "").trim();
    const body = h("div", { class: "col gap-8" }, loading("READING USB AND ARCHIVE STATE"));
    const m = modal({
      title: "MBTiles diagnosis",
      sub: "Copy this report when asking for help. It contains paths, mounts and permissions only.",
      wide: true,
      body,
      actions: [btn("CLOSE", { tone: "ghost", onClick: () => m.close() })],
    });
    let out;
    try {
      out = await api.get(`/api/map/mbtiles/diagnose${typed ? `?path=${encodeURIComponent(typed)}` : ""}`);
    } catch (err) {
      body.replaceChildren(h("div", { class: "callout danger", text: err.message || "Diagnosis failed" }));
      return;
    }
    const report = out.report || "No report returned.";
    const pre = h("pre", { class: "mono tiny", style: { whiteSpace: "pre-wrap", wordBreak: "break-word", maxHeight: "52vh", overflow: "auto" }, text: report });
    body.replaceChildren(
      h("div", { class: "row gap-6 wrap" },
        btn("COPY REPORT", { size: "sm", icon: "copy", tone: "primary", onClick: () => copyText(report) }),
        btn("FIND ON USB", { size: "sm", icon: "search", onClick: () => { m.close(); scanMbtiles(); } })),
      pre,
    );
  }

  async function scanMbtiles() {
    const body = h("div", { class: "col gap-8" }, loading("SCANNING FOR MBTILES"));
    const m = modal({
      title: "MBTiles archives",
      sub: "Read-only · local folders, USB and mounted drives",
      wide: true,
      body,
      actions: [btn("CLOSE", { tone: "ghost", onClick: () => m.close() })],
    });
    const typed = String(mbtiles.value || "").trim();
    let out;
    try {
      out = await api.get(`/api/map/mbtiles/scan?refresh=true${typed ? `&path=${encodeURIComponent(typed)}` : ""}`);
    } catch (err) {
      body.replaceChildren(h("div", { class: "callout danger", text: err.message || "Scan failed" }));
      return;
    }
    const items = out.items || [];
    body.replaceChildren();
    if (!items.length) {
      let reason = "";
      if (typed) {
        try {
          const info = await api.get(`/api/map/mbtiles/info?path=${encodeURIComponent(typed)}`);
          reason = info.error || "";
        } catch (err) {
          reason = err.message || "";
        }
      }
      body.appendChild(emptyState(
        "No map packs found",
        reason || `Plug in the drive and scan again. Searched: ${(out.roots || []).slice(0, 6).join(", ")}`,
      ));
      return;
    }
    body.appendChild(h("div", { class: "tiny muted", text: `${items.length} map source(s) found. Files are used in place — keep the drive mounted.` }));
    const list = h("div", { class: "list mt-8" });
    for (const it of items) {
      const use = btn("USE", {
        size: "sm", tone: it.usable ? "primary" : "", icon: it.usable ? "check" : "warning",
        disabled: !it.usable,
        onClick: async () => {
          const ok = await confirmDialog({
            title: "External map pack — experimental",
            message: "Using map packs downloaded separately (MBTiles / USB tile folders) is experimental and still a work in progress. " +
              "Some packs may not render labels, roads, or styles correctly. Raster packs work in 2D and 3D; vector/PBF packs work best in 3D GL. " +
              "Keep the drive mounted while using it, and verify the map before relying on it in the field.",
            confirmText: "USE MAP PACK",
          });
          if (!ok) return;
          mbtiles.value = it.path;
          await saveSimple({ mbtiles_path: it.path }, "MBTiles archive selected");
          showMbStatus(it);
          m.close();
        },
      });
      const tone = it.usable ? (it.vector ? "cyan" : "green") : "red";
      const detail = it.vector
        ? `vector PBF · ${(it.vector_layers || []).length || "?"} layer(s)${it.indexed ? "" : " · no tile index"} · renders in the 3D GL map`
        : (it.error || `${(it.format || "?").toUpperCase()} · ${mbZoom(it)} · ${String(it.scheme || "tms").toUpperCase()} rows`);
      list.appendChild(h("div", { class: "list-item" },
        h("div", { class: "li-main" },
          h("div", { class: "li-title truncate", text: `${it.name || it.file} · ${fmt.bytes(it.size_bytes)}` }),
          h("div", { class: "li-sub mono truncate", text: it.path, title: it.path }),
          h("div", { class: "li-sub", text: detail })),
        badge(it.vector ? "VECTOR" : it.usable ? "READY" : "UNUSABLE", tone),
        use));
    }
    body.appendChild(list);
  }

  async function refreshCacheStatus(fetchCount = false) {
    const typed = String(mapCache.value || "").trim();
    try {
      const info = await api.get(`/api/map/cache/check?path=${encodeURIComponent(typed)}`);
      if (!info.ok) {
        cacheStatus.className = "tiny danger-text";
        cacheStatus.textContent = info.error || "Tile cache folder is not usable";
        return;
      }
      const free = info.free_gb != null ? `${info.free_gb} GB free` : "free space unknown";
      const where = info.default ? "App folder" : info.path;
      let extra = "";
      if (fetchCount) {
        try {
          const st = await api.get("/api/map/cache/status?wait=0");
          if (st?.pending) {
            if (cacheStatusPollTimer) clearTimeout(cacheStatusPollTimer);
            cacheStatusPollTimer = setTimeout(() => {
              cacheStatusPollTimer = null;
              if (!disposed) refreshCacheStatus(true);
            }, 1500);
          } else {
            const logicalMb = Number(st.total_mb || 0);
            const diskMb = Number(st.disk_mb || 0);
            const size = diskMb > 0 && Math.abs(diskMb - logicalMb) > Math.max(64, logicalMb * 0.15)
              ? `${logicalMb.toFixed(2)} MB data, ${diskMb.toFixed(2)} MB on disk`
              : `${logicalMb.toFixed(2)} MB`;
            extra = ` · current cache ${Number(st.tile_count || 0).toLocaleString()} tiles (${size})`;
          }
        } catch { /* leave count out */ }
      }
      cacheStatus.className = "tiny muted";
      cacheStatus.textContent = `${where} · ${free}${extra}${info.writable ? "" : " · NOT WRITABLE"}`;
    } catch (err) {
      cacheStatus.className = "tiny danger-text";
      cacheStatus.textContent = err.message || "Could not check tile cache folder";
    }
  }

  async function scanCacheLocations() {
    const body = h("div", { class: "col gap-8" }, loading("SCANNING FOR CACHE LOCATIONS"));
    const m = modal({
      title: "Tile cache locations",
      sub: "USB drives and local folders · writable only",
      wide: true,
      body,
      actions: [btn("CLOSE", { tone: "ghost", onClick: () => m.close() })],
    });
    let out;
    try {
      out = await api.get("/api/map/cache/locations");
    } catch (err) {
      body.replaceChildren(h("div", { class: "callout danger", text: err.message || "Scan failed" }));
      return;
    }
    const items = (out.items || []).filter((i) => i.writable);
    body.replaceChildren();
    body.appendChild(h("div", { class: "tiny muted", text: "Select a folder. SAVE MAP will offer to copy existing tiles before switching." }));
    if (!items.length) {
      body.appendChild(emptyState("No writable USB or local folder found", "Plug in the drive, wait for it to mount, then scan again."));
      return;
    }
    const list = h("div", { class: "list mt-8" });
    for (const it of items) {
      const use = btn("USE", {
        size: "sm", tone: it.default ? "" : "primary", icon: "check",
        onClick: () => {
          mapCache.value = it.path;
          m.close();
          saveMap();
        },
      });
      list.appendChild(h("div", { class: "list-item" },
        h("div", { class: "li-main" },
          h("div", { class: "li-title truncate", text: it.default ? "App folder (default)" : it.path }),
          h("div", { class: "li-sub mono truncate", text: it.path, title: it.path }),
          h("div", { class: "li-sub", text: `${it.free_gb != null ? `${it.free_gb} GB free` : "free space unknown"}${it.exists ? " · existing folder" : " · will be created"}` })),
        badge(it.default ? "DEFAULT" : "USB", it.default ? "muted" : "cyan"),
        use));
    }
    body.appendChild(list);
  }

  async function transferCacheToUsb() {
    let st = null;
    try { st = await api.get("/api/map/cache/status?wait=0"); }
    catch (err) { toast(err.message || "Could not read tile cache", "error"); return; }
    const pending = !!st?.pending;
    if (pending ? !st.has_tiles : !Number(st?.tile_count)) {
      toast("No cached tiles to transfer", "warn");
      return;
    }
    let out = null;
    try { out = await api.get("/api/map/cache/locations"); }
    catch (err) { toast(err.message || "Could not scan USB folders", "error"); return; }
    const current = String(st.path || "");
    const countText = pending ? "Existing cached tiles" : `${Number(st.tile_count).toLocaleString()} tiles · ${st.total_mb || 0} MB`;
    const items = (out.items || []).filter((item) =>
      item.writable && !item.default && String(item.path) !== current);
    const body = h("div", { class: "col gap-8" });
    body.appendChild(h("div", { class: "small", text:
      `Current cache: ${countText} at ${current}. ` +
      "Move it to a USB folder to free the internal drive. Files are copied, size-checked, then removed from the old cache." }));
    const list = h("div", { class: "list" });
    if (!items.length) {
      body.appendChild(emptyState("No writable USB folder found",
        "Plug in the drive, wait for it to mount, then try again. The current cache is unchanged."));
    } else {
      for (const item of items) {
        const free = item.free_gb != null ? `${item.free_gb} GB free` : "free space unknown";
        list.appendChild(h("div", { class: "list-item" },
          h("div", { class: "li-main" },
            h("div", { class: "li-title truncate", text: item.path }),
            h("div", { class: "li-sub", text: `${free}${item.exists ? " · existing folder" : " · will be created"}` })),
          btn("MOVE HERE", { size: "sm", tone: "primary", icon: "upload", onClick: async () => {
            const ok = await confirmDialog({
              title: "Move tile cache to USB",
              message: `Move ${pending ? "existing cached tiles" : `${Number(st.tile_count).toLocaleString()} tiles (${st.total_mb || 0} MB)`} from ${current} to ${item.path}? ` +
                "The active cache switches only after every file copies successfully.",
              confirmText: "MOVE", danger: true,
            });
            if (!ok) return;
            m.close();
            try {
              const result = await copyCacheTo(item.path, true, true);
              await store.loadStatus({ force: true }).catch(() => null);
              settings.map_cache_path = item.path;
              mapCache.value = item.path;
              toast(`Moved ${Number(result?.verified ?? result?.total ?? 0).toLocaleString()} verified tile file(s) to USB`, "success", 9000);
              await refreshCacheStatus(true);
              await loadCacheSummary();
              loadLayers(layersBox);
            } catch (err) {
              toast(err.message || "Transfer failed", "error", 9000);
            }
          } })));
      }
      body.appendChild(list);
    }
    const m = modal({
      title: "Transfer tile cache to USB",
      sub: "Move cached raster tiles off the internal drive",
      wide: true,
      body,
      actions: [btn("CLOSE", { tone: "ghost", onClick: () => m.close() })],
    });
  }

  async function copyCacheToUsb() {
    let st = null;
    try { st = await api.get("/api/map/cache/status?wait=0"); }
    catch (err) { toast(err.message || "Could not read tile cache", "error"); return; }
    const pending = !!st?.pending;
    if (pending ? !st.has_tiles : !Number(st?.tile_count)) {
      toast("No cached tiles to copy", "warn");
      return;
    }
    let out = null;
    try { out = await api.get("/api/map/cache/locations"); }
    catch (err) { toast(err.message || "Could not scan USB folders", "error"); return; }
    const current = String(st.path || "");
    const countText = pending ? "Existing cached tiles" : `${Number(st.tile_count).toLocaleString()} tiles · ${st.total_mb || 0} MB`;
    const items = (out.items || []).filter((item) =>
      item.writable && !item.default && String(item.path) !== current);
    const body = h("div", { class: "col gap-8" });
    body.appendChild(h("div", { class: "small", text:
      `Current cache: ${countText} at ${current}. ` +
      "Copy it to a USB folder as a backup. The current cache stays active and is not changed." }));
    const list = h("div", { class: "list" });
    if (!items.length) {
      body.appendChild(emptyState("No writable USB folder found",
        "Plug in the drive, wait for it to mount, then try again. The current cache is unchanged."));
    } else {
      for (const item of items) {
        const free = item.free_gb != null ? `${item.free_gb} GB free` : "free space unknown";
        list.appendChild(h("div", { class: "list-item" },
          h("div", { class: "li-main" },
            h("div", { class: "li-title truncate", text: item.path }),
            h("div", { class: "li-sub", text: `${free}${item.exists ? " · existing folder" : " · will be created"}` })),
          btn("COPY HERE", { size: "sm", tone: "primary", icon: "copy", onClick: async () => {
            const ok = await confirmDialog({
              title: "Copy tile cache to USB",
              message: `Copy ${pending ? "existing cached tiles" : `${Number(st.tile_count).toLocaleString()} tiles (${st.total_mb || 0} MB)`} from ${current} to ${item.path}? ` +
                "The current cache stays in place. Files already present and the same size are skipped.",
              confirmText: "COPY",
            });
            if (!ok) return;
            m.close();
            try {
              const result = await copyCacheTo(item.path, false, false);
              const verified = Number(result?.verified ?? result?.total ?? 0);
              toast(`Copied ${verified.toLocaleString()} verified tile file(s) to ${item.path}. Select it as the tile cache to use it.`, "success", 9000);
              await refreshCacheStatus(true);
              await loadCacheSummary();
            } catch (err) {
              toast(err.message || "Copy failed", "error", 9000);
            }
          } })));
      }
      body.appendChild(list);
    }
    const m = modal({
      title: "Copy tile cache to USB",
      sub: "Backup cached raster tiles without changing the active cache",
      wide: true,
      body,
      actions: [btn("CLOSE", { tone: "ghost", onClick: () => m.close() })],
    });
  }

  function copyCacheTo(destination, removeSource = false, switchCache = false) {
    return new Promise(async (resolve, reject) => {
      const bar = h("div", { class: "bar", style: { width: "0%" } });
      const verb = removeSource ? "Moving" : "Copying";
      const text = h("div", { class: "tiny muted", text: `Starting ${verb.toLowerCase()}…` });
      let done = false;
      const m = modal({
        title: `${verb} offline tiles`,
        sub: destination,
        body: h("div", { class: "col gap-8" },
          h("div", { class: "progress-track" }, bar),
          text,
          h("div", { class: "tiny muted", text: removeSource
            ? "Keep the USB drive connected. Files are copied and verified, then removed from the current cache. The active cache switches only if every file verifies."
            : "Keep the USB drive connected. Files are copied and verified; the current cache stays active until the copy finishes." })),
        actions: [],
        onClose: () => {
          if (!done) reject(new Error("Dialog closed; the server operation may still be running"));
        },
      });
      try {
        const job = await api.post("/api/map/cache/relocate", {
          destination, remove_source: removeSource, switch_cache: switchCache,
        });
        const tick = async () => {
          let state;
          try { state = await api.get(`/api/map/cache/relocate/${job.id}`); }
          catch (err) { m.close(); reject(err); return; }
          const pct = state.total
            ? (state.completed >= state.total ? 100 : Math.min(99, Math.floor((state.completed / state.total) * 100)))
            : 100;
          bar.style.width = `${pct}%`;
          const verified = Number(state.verified) || 0;
          text.textContent = state.state === "running" && state.total && state.completed >= state.total
            ? `Verifying ${verified}/${state.total} files…`
            : `${pct}% · ${state.completed}/${state.total} files · ${state.copied} copied · ${state.skipped} already there · ${verified} verified · ${state.failed} failed`;
          if (state.state === "done") { done = true; m.close(); resolve(state); return; }
          if (state.state === "partial" || state.state === "error") {
            done = true;
            m.close();
            reject(new Error(state.error || `${state.failed} file(s) could not be copied`));
            return;
          }
          setTimeout(tick, 800);
        };
        tick();
      } catch (err) {
        m.close();
        reject(err);
      }
    });
  }

  function cacheSwitchChoice(oldPath, newPath, tiles, mb, diskMb = 0) {
    const logical = Number(mb) || 0;
    const disk = Number(diskMb) || 0;
    const fmtSize = (n) => n >= 1024 ? `${(n / 1024).toFixed(2)} GB` : `${n.toFixed(2)} MB`;
    const sizeText = disk > 0 && Math.abs(disk - logical) > Math.max(64, logical * 0.15)
      ? `${fmtSize(logical)} data, ${fmtSize(disk)} on disk`
      : `${fmtSize(logical)}`;
    const countText = tiles == null || !Number.isFinite(Number(tiles)) || Number(tiles) <= 0
      ? "existing cached tiles"
      : `${Number(tiles).toLocaleString()} tiles (${sizeText})`;
    return new Promise((resolve) => {
      let settled = false;
      let m = null;
      // Resolve before closing: modal.close() fires onClose synchronously, so
      // closing first would always resolve as "cancel" and never switch.
      const finish = (choice) => {
        if (settled) return;
        settled = true;
        resolve(choice);
        m?.close();
      };
      m = modal({
        title: "Change tile cache location",
        sub: "Existing offline tiles",
        wide: true,
        body: h("div", { class: "col gap-8" },
          h("div", { class: "small", text: `The current cache contains ${countText} at ${oldPath}.` }),
          h("div", { class: "small", text: `Copy them to ${newPath || "the app folder"} before switching? Copying is safer; switching without copying leaves the old tiles unused.` })),
        actions: [
          btn("CANCEL", { tone: "ghost", onClick: () => finish("cancel") }),
          btn("SWITCH ONLY", { onClick: () => finish("switch") }),
          btn("COPY & SWITCH", { tone: "primary", onClick: () => finish("copy") }),
        ],
        onClose: () => { if (!settled) { settled = true; resolve("cancel"); } },
      });
    });
  }

  function cacheSizeLabel(logicalMb, diskMb) {
    const logical = Number(logicalMb) || 0;
    const disk = Number(diskMb) || 0;
    const fmtSize = (mb) => mb >= 1024 ? `${(mb / 1024).toFixed(2)} GB` : `${mb.toFixed(2)} MB`;
    if (disk > 0 && Math.abs(disk - logical) > Math.max(64, logical * 0.15)) {
      return `${fmtSize(logical)} data · ${fmtSize(disk)} on disk`;
    }
    return fmtSize(logical);
  }

  async function loadCacheSummary() {
    if (cachePollTimer) { clearTimeout(cachePollTimer); cachePollTimer = null; }
    try {
      const st = await api.get("/api/map/cache/status?wait=0");
      if (disposed) return;
      if (st?.pending) {
        // The switch and map are already usable; this bar reports the
        // background indexing work with real file/byte/source counters.
        const free = st.free_gb != null ? `${st.free_gb} GB free` : "free space unknown";
        const p = st.progress || {};
        const totalSources = Number(p.sources_total) || 0;
        const doneSources = Number(p.sources_done) || 0;
        const sourceIndex = Number(p.source_index) || 0;
        const filesDone = Number(p.files) || 0;
        const filesTotal = Number(p.files_total) || 0;
        const filesFound = Number(p.files_found) || 0;
        const bytes = Number(p.bytes) || 0;
        const sizing = p.phase === "sizing" && filesTotal > 0;
        const determinate = sizing || totalSources > 1;
        const pct = sizing
          ? Math.min(99, Math.floor((filesDone / filesTotal) * 100))
          : (totalSources > 1 ? Math.min(99, Math.floor((doneSources / totalSources) * 100)) : null);
        const fill = h("div", { class: determinate ? "bar" : "bar indeterminate" });
        if (determinate) fill.style.width = `${pct}%`;
        const sourcePart = p.current_source ? ` · ${p.current_source}` : "";
        const countPart = sourceIndex && totalSources ? ` · source ${sourceIndex}/${totalSources}` : "";
        const info = sizing
          ? `${filesDone.toLocaleString()}/${filesTotal.toLocaleString()} files · ${fmt.bytes(bytes)}${countPart}${sourcePart}`
          : filesFound > 0
            ? `Preparing index · ${filesFound.toLocaleString()} files found${countPart}${sourcePart}`
            : "Starting cache index…";
        cacheSummary.replaceChildren(
          h("div", { class: "tiny muted wrap-any", text: `${free} · ${st.path || "unknown path"}` }),
          h("div", { class: "progress-track" }, fill),
          h("div", { class: "tiny muted", text: `Indexing cached tiles: ${info}` }),
        );
        cachePollTimer = setTimeout(() => {
          cachePollTimer = null;
          if (!disposed) loadCacheSummary();
        }, 700);
        return;
      }
      cacheSummary.replaceChildren();
      const free = st.free_gb != null ? `${st.free_gb} GB free` : "free space unknown";
      const cachePath = String(st.path || "");
      const overheadPct = Number(st.overhead_pct) || 0;
      const overheadText = overheadPct >= 10 ? ` · ${overheadPct.toFixed(0)}% fs overhead` : "";
      const pathRow = h("div", { class: "row gap-6 wrap" },
        h("div", { class: "tiny muted wrap-any grow", text:
          `${Number(st.tile_count || 0).toLocaleString()} tiles · ${cacheSizeLabel(st.total_mb, st.disk_mb)} · ${free}${overheadText} · ${cachePath || "unknown path"}` }));
      if (cachePath) {
        pathRow.appendChild(btn("COPY PATH", { size: "sm", tone: "ghost", icon: "copy",
          onClick: () => copyText(cachePath) }));
        if (window.darksecDesktop?.openPath) {
          pathRow.appendChild(btn("OPEN FOLDER", { size: "sm", tone: "ghost",
            onClick: async () => {
              try {
                const out = await window.darksecDesktop.openPath(cachePath);
                if (!out?.ok) toast(out?.error || "Could not open the cache folder", "error");
              } catch (err) {
                toast(err.message || "Could not open the cache folder", "error");
              }
            } }));
        }
      }
      cacheSummary.appendChild(pathRow);
      refreshCacheStatus(true);
      const cached = (st.sources || []).filter((src) => Number(src.tile_count) > 0);
      if (!cached.length) {
        cacheSummary.appendChild(h("div", { class: "tiny muted", text: "No downloaded raster tiles yet." }));
        return;
      }
      const list = h("div", { class: "list" });
      for (const src of cached) {
        const zoom = Array.isArray(src.zoom_range) && src.zoom_range.length
          ? ` · z${src.zoom_range[0]}–${src.zoom_range[1]}` : "";
        const clear = btn("CLEAR", {
          size: "sm", tone: "ghost", icon: "trash",
          onClick: () => clearCachedSource(src),
        });
        list.appendChild(h("div", { class: "list-item" },
          h("div", { class: "li-main" },
            h("div", { class: "li-title", text: src.name || src.source }),
            h("div", { class: "li-sub", text: `${Number(src.tile_count).toLocaleString()} tiles · ${cacheSizeLabel(src.total_mb, src.disk_mb)}${zoom}` })),
          clear));
      }
      cacheSummary.appendChild(list);
      const zooms = Array.isArray(st.zoom_breakdown) ? st.zoom_breakdown : [];
      if (zooms.length) {
        const zoomRows = zooms.map((z) => h("div", { class: "row gap-8 tiny" },
          h("span", { class: "muted", text: `z${z.z}` }),
          h("span", { class: "grow", text: `${Number(z.tile_count).toLocaleString()} tiles` }),
          h("span", { text: fmt.bytes(z.disk_bytes || z.total_bytes) })));
        cacheSummary.appendChild(h("details", { class: "settings-details" },
          h("summary", {}, h("span", { text: `Storage by zoom · ${zooms.length} level(s)` })),
          h("div", { class: "sd-body" },
            h("div", { class: "col gap-4" }, ...zoomRows),
            overheadPct >= 10 ? h("div", { class: "tiny muted mt-8", text:
              `Filesystem overhead: ${overheadPct.toFixed(1)}% (${fmt.bytes(st.overhead_bytes)}). ` +
              "Tiny files waste cluster space — a filesystem with small clusters, or an MBTiles pack, reclaims it without deleting tiles." }) : null)));
      }
    } catch (err) {
      cacheSummary.replaceChildren(h("div", { class: "tiny danger-text", text: err.message || "Could not read tile cache" }));
    }
  }

  async function clearCachedSource(src) {
    const ok = await confirmDialog({
      title: `Clear ${src.name || src.source} tiles`,
      message: `Delete ${Number(src.tile_count).toLocaleString()} cached tiles (${cacheSizeLabel(src.total_mb, src.disk_mb)}) for ${src.name || src.source}? You will need a connection to download them again.`,
      confirmText: "DELETE", danger: true,
    });
    if (!ok) return;
    try {
      const r = await api.post("/api/map/cache/clear", { source: src.source });
      toast(`Cleared ${r.removed} tiles (${r.freed_mb} MB)`, "success");
      await refreshCacheStatus(true);
      await loadCacheSummary();
      loadLayers(layersBox);
    } catch (err) { toast(err.message || "Clear failed", "error"); }
  }

  async function clearAllTiles() {
    const ok = await confirmDialog({
      title: "Clear every cached map tile",
      message: "Delete all downloaded raster tiles from the current cache folder? MBTiles archives are read-only and are not affected. You will need a connection to download tiles again.",
      confirmText: "DELETE", danger: true,
    });
    if (!ok) return;
    try {
      const r = await api.post("/api/map/cache/clear", {});
      toast(`Cleared ${r.removed} tiles (${r.freed_mb} MB)`, "success");
      await refreshCacheStatus(true);
      await loadCacheSummary();
      loadLayers(layersBox);
    } catch (err) { toast(err.message || "Clear failed", "error"); }
  }

  async function verifyTileCache() {
    try {
      const r = await api.post("/api/map/cache/verify", {});
      toast(r.removed
        ? `Verified ${r.checked} tiles · removed ${r.removed} corrupt file(s) (${r.freed_mb} MB)`
        : `Verified ${r.checked} cached tiles · all valid`, r.removed ? "warn" : "success");
      await refreshCacheStatus(true);
      await loadCacheSummary();
      loadLayers(layersBox);
    } catch (err) { toast(err.message || "Cache verification failed", "error"); }
  }

  async function loadAudit(target) {
    try {
      const out = await api.get("/api/audit?limit=30");
      const list = out.items || [];
      target.replaceChildren();
      if (!list.length) { target.appendChild(h("div", { class: "small muted", text: "No audit events." })); return 0; }
      const wrap = h("div", { class: "list" });
      for (const row of list) {
        const item = h("div", { class: "list-item" });
        item.appendChild(h("span", { class: "badge muted", text: String(row.action || "EVENT").slice(0, 16) }));
        const main = h("div", { class: "li-main" });
        main.appendChild(h("div", { class: "li-title truncate", text: row.detail || row.action }));
        main.appendChild(h("div", { class: "li-sub", text: `${fmt.date(row.ts)}${row.host ? ` · ${row.host}` : ""}` }));
        item.appendChild(main);
        wrap.appendChild(item);
      }
      target.appendChild(wrap);
      return list.length;
    } catch (err) {
      target.replaceChildren(h("div", { class: "small danger-text", text: err.message }));
      return 0;
    }
  }

  async function loadBackups(target) {
    try {
      const out = await api.get("/api/logistics/backups");
      target.replaceChildren();
      if (!(out.items || []).length) { target.appendChild(h("div", { class: "small muted", text: "No local backups yet." })); return; }
      const list = h("div", { class: "list" });
      for (const b of out.items) {
        const item = h("div", { class: "list-item" });
        const main = h("div", { class: "li-main" });
        main.appendChild(h("div", { class: "li-title truncate", text: b.name }));
        main.appendChild(h("div", { class: "li-sub", text: `${fmt.bytes(b.bytes)} · ${fmt.date(b.mtime)}` }));
        item.appendChild(main);
        item.appendChild(btn("DOWNLOAD", { size: "sm", tone: "ghost", onClick: () => download(`/api/logistics/backups/${encodeURIComponent(b.name)}`, b.name) }));
        list.appendChild(item);
      }
      target.appendChild(list);
    } catch (err) {
      target.replaceChildren(h("div", { class: "small danger-text", text: err.message }));
    }
  }

  async function backupNow() {
    try {
      const out = await api.post("/api/logistics/backup", {});
      toast(`Backup written: ${out.file}`);
      loadBackups(backupsBox);
    } catch (err) { toast(err.message || "Backup failed", "error"); }
  }

  async function loadFeedHealth(box) {
    box.replaceChildren(loading("READING FEED STATUS"));
    let out;
    try {
      out = await api.get("/api/feeds");
    } catch (err) {
      box.replaceChildren(h("div", { class: "callout danger small", text: err.message || "Could not read feed status" }));
      return 0;
    }
    const feeds = (out.feeds || []).slice().sort((a, b) => String(a.name).localeCompare(String(b.name)));
    if (!feeds.length) {
      box.replaceChildren(emptyState("No feeds registered", "The built-in feed registry could not be read.", "globe"));
      return 0;
    }
    const list = h("div", { class: "list" });
    for (const f of feeds) {
      const enabled = f.enabled !== false;
      const tone = !enabled ? "muted" : f.status === "OK" ? "green" : f.status === "STALE" ? "amber" : f.status === "ERROR" ? "red" : "muted";
      const row = h("div", { class: "list-item" });
      const main = h("div", { class: "li-main" });
      main.appendChild(h("div", { class: "row between items-center gap-8" },
        h("div", { class: "li-title", text: f.name }),
        badge(f.status || "NEVER", tone)));
      const bits = [String(f.kind || "").toUpperCase(), `${f.count ?? 0} item(s)`,
        enabled ? `fetched ${fmt.ago(f.fetched_at)}` : "disabled by operator"];
      if (f.stale_reason) bits.push(`stale: ${f.stale_reason}`);
      main.appendChild(h("div", { class: "li-sub", text: bits.filter(Boolean).join(" · ") }));
      if (f.error && enabled) main.appendChild(h("div", { class: "li-sub", style: { color: "var(--red)" }, text: String(f.error).slice(0, 200) }));
      row.appendChild(main);
      const tools = h("div", { class: "row gap-6 wrap" });
      const enabledToggle = toggle("ENABLED", enabled, (on) => setFeedEnabled(f, on, box), {
        title: `${enabled ? "Disable" : "Enable"} ${f.name}`,
      });
      enabledToggle.querySelector("input")?.setAttribute("aria-label", `Enable ${f.name}`);
      tools.appendChild(enabledToggle);
      if (enabled) {
        tools.appendChild(btn("TEST", { size: "sm", tone: "ghost", icon: "refresh", onClick: () => testFeed(f, box) }));
      }
      tools.appendChild(btn("EDIT", { size: "sm", tone: "ghost", icon: "edit", onClick: () => editFeed(f, box) }));
      row.appendChild(tools);
      list.appendChild(row);
    }
    box.replaceChildren(list);
    return feeds.length;
  }

  async function setFeedEnabled(feed, enabled, box) {
    try {
      await api.put(`/api/feeds/${encodeURIComponent(feed.id)}`, { enabled });
      toast(`${feed.name}: ${enabled ? "enabled" : "disabled"}`);
    } catch (err) {
      toast(err.message || "Could not change source state", "error");
    }
    loadFeedHealth(box);
  }

  async function testFeed(feed, box) {
    toast(`${feed.name}: testing source`, "warn");
    try {
      const out = await api.post("/api/feeds/refresh", { id: feed.id });
      const result = (out.results || [])[0] || {};
      if (result.status === "OK") toast(`${feed.name}: ${result.count ?? 0} items`);
      else if (result.status === "DISABLED") toast(`${feed.name}: source is disabled`, "warn");
      else toast(`${feed.name}: ${result.error || result.status || "failed"}`, "error");
    } catch (err) {
      toast(err.message || "Feed test failed", "error");
    }
    loadFeedHealth(box);
  }

  function editFeed(feed, box) {
    const name = input({ value: feed.name || "" });
    const url = input({ value: feed.url || "" });
    const kind = input({ value: feed.kind || "" });
    const m = modal({
      title: `Edit feed · ${feed.id}`,
      sub: "Local source configuration",
      body: h("div", { class: "col gap-10" },
        field("Display name", name),
        field("Source URL", url, "Changing the URL clears this feed's cached payload so old items are not presented under the new source."),
        field("Parser kind", kind, "Must match an implemented parser: rss, gdacs, eonet, usgs, celestrak, opensky, swpc_kp, weather, air_quality, who_news…"),
        h("div", { class: "callout small", text: `Feed ID ${feed.id} is fixed. Position-dependent feeds override the URL with the configured latitude/longitude at refresh time.` })),
      actions: [
        btn("CANCEL", { tone: "ghost", onClick: () => m.close() }),
        btn("SAVE", { tone: "primary", icon: "save", onClick: async () => {
          try {
            await api.put(`/api/feeds/${encodeURIComponent(feed.id)}`, {
              name: name.value.trim(), url: url.value.trim(), kind: kind.value.trim(),
            });
            toast("Feed updated");
            m.close();
            loadFeedHealth(box);
          } catch (err) {
            toast(err.message || "Could not update feed", "error");
          }
        } }),
      ],
    });
  }

  async function refreshFeeds() {
    toast("Refreshing public feeds — network required", "warn");
    try {
      const out = await api.post("/api/feeds/refresh", {});
      const ok = (out.results || []).filter((r) => r.status === "OK").length;
      toast(`Feeds refreshed: ${ok}/${(out.results || []).length} OK`);
    } catch (err) { toast(err.message || "Feed refresh failed", "error"); }
  }

  async function loadAlprStatus(box) {
    box.replaceChildren(loading("READING GLOBAL ALPR STATUS"));
    try {
      const st = await api.get("/api/map/alpr/status");
      const counts = st.counts || {};
      const total = Object.values(counts).reduce((sum, n) => sum + Number(n || 0), 0);
      const rows = [
        ["Dataset", st.available ? "AVAILABLE" : "NOT DOWNLOADED"],
        ["Features", total ? fmt.num(total, 0) : "—"],
        ["US / Canada", `${counts.us != null ? fmt.num(counts.us, 0) : "—"} / ${counts.ca != null ? fmt.num(counts.ca, 0) : "—"}`],
        ["Downloaded", st.fetched_at ? fmt.ago(st.fetched_at) : "never"],
        ["Size", fmt.bytes(st.bytes)],
        ["Source", "deflock.org / OpenStreetMap (ODbL)"],
      ];
      const out = h("div", { class: "col gap-6" }, kv(rows));
      if (st.error) out.appendChild(h("div", { class: "callout small amber", text: String(st.error).slice(0, 300) }));
      if (!st.available) out.appendChild(h("div", { class: "callout small amber", text: "No global ALPR dataset cached yet. Use REFRESH GLOBAL ALPR while online." }));
      box.replaceChildren(out);
    } catch (err) {
      box.replaceChildren(h("div", { class: "callout small amber", text: err.message || "Could not read global ALPR status" }));
    }
  }

  async function refreshGlobalAlpr(box) {
    const ok = await confirmDialog({
      title: "Refresh global ALPR dataset",
      message: "Download the US and Canada DeFlock ALPR GeoJSON (~39 MB) into fielddata/maps/alpr? This contacts data.dontgetflocked.com. Existing cached data remains if the download fails.",
      confirmText: "DOWNLOAD",
    });
    if (!ok) return;
    box.replaceChildren(h("div", { class: "callout small", text: "Downloading global ALPR dataset… this can take a minute." }));
    try {
      const result = await api.post("/api/map/alpr/refresh");
      const total = Object.values(result.counts || {}).reduce((sum, n) => sum + Number(n || 0), 0);
      if (result.ok) toast(`Global ALPR refreshed · ${fmt.num(total, 0)} features`, "ok");
      else toast(result.error || "Global ALPR refresh failed", "error");
    } catch (err) {
      toast(err.message || "Global ALPR refresh failed", "error");
    }
    await loadAlprStatus(box);
  }

  async function loadCctvCatalog(box) {
    box.replaceChildren(loading("READING CCTV CATALOG STATUS"));
    try {
      const [out, packsOut] = await Promise.all([
        api.get("/api/cctv/catalog/status").catch(() => ({})),
        api.get("/api/cctv/catalog/packs").catch(() => ({})),
      ]);
      const feed = out.feed || {};
      const tone = feed.status === "OK" ? "green" : feed.status === "ERROR" ? "red" : "muted";
      const rows = h("div", { class: "col gap-6" });
      rows.appendChild(h("div", { class: "row between items-center gap-8" },
        h("div", { class: "li-title", text: feed.name || "CCTV catalog" }),
        badge(feed.status || "NEVER", tone)));
      rows.appendChild(kv([
        ["Cached items", String(out.item_count ?? 0)],
        ["Fetched", fmt.ago(feed.fetched_at)],
      ]));
      const fc = out.frame_cache || {};
      if (fc.entries != null) rows.appendChild(kv([["Frame cache", `${fc.entries} entries · ${Object.entries(fc.status_counts || {}).map(([k,v])=>`${k}:${v}`).join(" · ") || "no fetches"}`]]));
      if (out.catalog_refresh_hours) rows.appendChild(kv([["Refresh policy", `controlled cadence hint: ${out.catalog_refresh_hours}h (operator-managed)`]]));
      if (Array.isArray(fc.recent_errors) && fc.recent_errors.length) {
        const errBox = h("div", { class: "callout warn small mt-4" });
        errBox.appendChild(h("div", { class: "tiny mono", text: `RECENT FRAME/STREAM ERRORS (${fc.recent_errors.length})` }));
        for (const e of fc.recent_errors.slice(0, 5)) errBox.appendChild(h("div", { class: "tiny dim mt-2", style: { overflowWrap: "anywhere" }, text: `${String(e.id || '').slice(0, 48)} · ${String(e.at || '').slice(0, 19)} · ${String(e.message || '').slice(0, 120)}` }));
        rows.appendChild(errBox);
      }
      if (out.source_note) rows.appendChild(h("div", { class: "tiny muted", text: String(out.source_note).slice(0, 240) }));
      if (feed.error) rows.appendChild(h("div", { class: "callout danger small", text: String(feed.error).slice(0, 240) }));

      const packs = Array.isArray(packsOut.packs) ? packsOut.packs : (Array.isArray(out.pack_stats) ? out.pack_stats : []);
      rows.appendChild(h("div", { class: "side-label mt-8", text: `CATALOG PACKS (${packs.length})` }));
      rows.appendChild(h("div", { class: "tiny dim", text: "Enable/disable import sources (by file). Save changes, then Import/Refresh Catalog. Frame snapshots use registered URLs only with throttled transient caching." }));
      if (packs.length) {
        const list = h("div", { class: "col gap-4 mt-4" });
        const inputs = [];
        for (const p of packs.slice(0, 30)) {
          const name = String(p.source || p.path || "pack");
          const enabled = p.enabled !== false;
          const inp = h("input", { type: "checkbox", checked: enabled });
          inputs.push({ inp, name, path: String(p.path || "") });
          const meta = [];
          if (p.count != null) meta.push(`${p.count} items`);
          if (p.error) meta.push(`error: ${String(p.error).slice(0, 80)}`);
          list.appendChild(h("label", { class: "row items-start gap-8", style: { cursor: "pointer" } },
            inp,
            h("div", { class: "col", style: { minWidth: 0 } },
              h("div", { class: "tiny mono", style: { overflowWrap: "anywhere" }, text: name }),
              meta.length ? h("div", { class: "tiny dim", text: meta.join(" · ") }) : null)));
        }
        if (packs.length > 30) list.appendChild(h("div", { class: "tiny dim", text: `…and ${packs.length - 30} more packs` }));
        rows.appendChild(list);
        rows.appendChild(h("div", { class: "row mt-8" }, btn("SAVE PACK SELECTION", { size: "sm", icon: "save", onClick: async () => {
          const disabled = inputs.filter(x => !x.inp.checked).map(x => x.name);
          try {
            await api.put("/api/cctv/catalog/packs", { disabled });
            toast(`Saved ${disabled.length} disabled pack(s). Run Import/Refresh Catalog to apply.`);
          } catch (err) { toast(err.message || "Could not save pack selection", "error"); }
          loadCctvCatalog(box);
        }})));
      } else {
        rows.appendChild(h("div", { class: "tiny dim mt-4", text: "No catalog packs detected yet. Add JSON catalogs under fielddata/maps/cctv_catalogs/ or place a local gods-eye-view checkout, then Import/Refresh Catalog." }));
      }
      box.replaceChildren(rows);
    } catch (err) {
      box.replaceChildren(h("div", { class: "callout danger small", text: err.message || "Could not read CCTV catalog status" }));
    }
  }

  async function importCctvCatalog(box) {
    toast("Importing local CCTV catalogs…", "warn");
    try {
      const out = await api.post("/api/cctv/catalog/import", {});
      const result = (out.results || [])[0] || {};
      if (result.status === "OK") toast(`CCTV catalog imported: ${result.count ?? 0} items`);
      else toast(`CCTV catalog: ${result.error || result.status || "failed"}`, "error");
    } catch (err) {
      toast(err.message || "CCTV catalog import failed", "error");
    }
    loadCctvCatalog(box);
    loadFeedHealth(feedHealthBox);
  }

  async function refreshOsmCctv(box) {
    toast("Refreshing OSM CCTV (Overpass, network required)…", "warn");
    try {
      const out = await api.post("/api/feeds/refresh", { id: "public_cctv" });
      const result = (out.results || [])[0] || {};
      if (result.status === "OK") toast(`OSM CCTV refreshed: ${result.count ?? 0} items`);
      else toast(`OSM CCTV: ${result.error || result.status || "failed"}`, "error");
    } catch (err) {
      toast(err.message || "OSM CCTV refresh failed", "error");
    }
    loadCctvCatalog(box);
    loadFeedHealth(feedHealthBox);
  }

  async function updateCoordPreview() {
    if (opsecActive(store.settings)) {
      coordPreview.replaceChildren(h("div", { class: "coord-line" },
        h("span", { text: "COORDINATES" }), h("b", { text: "OP//MASKED" })));
      return;
    }
    const la = Number(lat.value), lo = Number(lon.value);
    if (!Number.isFinite(la) || !Number.isFinite(lo)) return;
    try {
      const c = await api.get(`/api/nav/coords?lat=${la}&lon=${lo}`);
      coordPreview.replaceChildren();
      for (const [k, v] of [["DD", c.dd], ["UTM", c.utm], ["MGRS", c.mgrs]]) {
        coordPreview.appendChild(h("div", { class: "coord-line" }, h("span", { text: k }), h("b", { text: v })));
      }
    } catch {}
  }

  const debounce = setTimeout(updateCoordPreview, 60);
  const onPos = () => { clearTimeout(debounce); setTimeout(updateCoordPreview, 300); };
  lat.addEventListener("input", onPos);
  lon.addEventListener("input", onPos);
  updateCoordPreview();

  grid.appendChild(panel({
    title: "About",
    icon: "info",
    cls: "span-2",
    body: settingsDetails("NightWatch · credits and build",
      h("div", { class: "col gap-4" },
        h("div", { class: "small", text: `NightWatch ${status.version || ""}`.trim() }),
        h("div", { class: "tiny muted", text: "Created by wickedNull from DarkSec_LabZ" }),
        h("div", { class: "tiny muted", text: "“When the Grid goes Dark, we will be there.”" }),
        h("div", { class: "tiny dim", text: "Local-only build: operator data, maps and local models stay on this device." }))),
  }));

  groupSettingsSections();

  // Deep links such as #/settings?section=intel jump straight to a section
  // instead of dropping the operator at the top of a long settings page.
  const requestedSection = String(params.section || params.tab || "").trim();
  if (requestedSection && sectionsById[requestedSection]) {
    setTimeout(() => { if (!disposed) jumpToSection(requestedSection, { instant: true }); }, 120);
  }

  return () => {
    disposed = true;
    if (pollTimer) clearInterval(pollTimer);
    if (bundlePoll) clearTimeout(bundlePoll);
    if (cachePollTimer) clearTimeout(cachePollTimer);
    if (cacheStatusPollTimer) clearTimeout(cacheStatusPollTimer);
    for (const fn of cleanups) try { fn(); } catch {}
    root.classList.remove("settings-page");
  };
}
