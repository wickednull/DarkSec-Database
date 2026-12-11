/* Shared tile-download progress widget. Used by Settings and the global
   Downloads popup so a pack can be watched without keeping the map open. */
import { api } from "../api.js";
import {
  h, panel, btn, badge, toast, modal, emptyState, loading, fmt, copyText,
} from "../components.js";

const SOURCE_NAMES = {
  esri_imagery: "Satellite imagery",
  esri_street: "Street map",
  carto_dark: "Dark tactical",
  usgs_topo: "USGS topo",
  usgs_imagery: "USGS imagery",
  opentopomap: "OpenTopoMap",
  osm: "OpenStreetMap",
  esri_labels_places: "Place labels",
  esri_labels_roads: "Road labels",
};

function sourceName(id) {
  return SOURCE_NAMES[id] || String(id || "tiles").replace(/_/g, " ");
}

function formatEta(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return "";
  if (seconds < 60) return `${Math.round(seconds)}s`;
  if (seconds < 3600) return `${Math.round(seconds / 60)}m`;
  const hours = Math.floor(seconds / 3600);
  const mins = Math.round((seconds % 3600) / 60);
  return `${hours}h ${mins}m`;
}

function jobTone(job) {
  if (job.state === "done") return "green";
  if (job.state === "running") return job.paused ? "amber" : "cyan";
  if (job.state === "paused" || job.state === "cancelled") return "amber";
  return "red";
}

function jobStateLabel(job) {
  if (job.state === "running") return job.paused ? "WAITING" : "DOWNLOADING";
  return String(job.state || "done").toUpperCase();
}

export function downloadsWidget({
  bare = false, title = "Active downloads", sub = "Background tile cache",
  cls = "", pollMs = 2000, limit = 8,
} = {}) {
  const summary = h("div", { class: "row wrap gap-6 items-center", "aria-live": "polite" });
  const list = h("div", { class: "list" });
  const content = h("div", { class: "col gap-8" }, summary, list);
  const rates = new Map();
  const openLogs = new Set();
  let pointerDown = false;
  let timer = null;
  let disposed = false;
  let lastError = "";

  const onPointerDown = () => { pointerDown = true; };
  const onPointerUp = () => { pointerDown = false; };
  list.addEventListener("pointerdown", onPointerDown);
  document.addEventListener("pointerup", onPointerUp, true);

  const tools = [
    btn("REFRESH", { size: "sm", tone: "ghost", icon: "refresh", onClick: () => refresh() }),
    btn("CLEAR HISTORY", { size: "sm", tone: "ghost", onClick: clearHistory }),
  ];
  const node = bare ? content : panel({
    title, sub, icon: "download", cls, tools, body: content,
  });

  async function refresh({ silent = false } = {}) {
    if (disposed || document.hidden || pointerDown) return;
    let out;
    try {
      out = await api.get("/api/map/cache/jobs");
    } catch (err) {
      if (!silent) {
        lastError = err.message || "Could not read download status";
        summary.replaceChildren(badge("STATUS UNAVAILABLE", "red"));
        list.replaceChildren(h("div", { class: "callout small danger", text: lastError }));
      }
      return;
    }
    if (disposed) return;
    render(out.jobs || []);
  }

  function render(jobs) {
    const now = Date.now();
    const active = jobs.filter((j) => j.state === "running" && !j.paused);
    const waiting = jobs.filter((j) => j.state === "running" && j.paused);
    const parked = jobs.filter((j) => j.state === "paused");
    summary.replaceChildren(
      badge(`ACTIVE ${active.length}`, active.length ? "green" : "muted"),
      badge(`WAITING ${waiting.length + parked.length}`, waiting.length + parked.length ? "amber" : "muted"),
      badge(`${jobs.length} JOB${jobs.length === 1 ? "" : "S"}`, "muted"),
    );
    list.replaceChildren();
    if (!jobs.length) {
      list.appendChild(emptyState("No active or recent downloads",
        "Start an offline pack from Map → Download this area. Progress also appears here while you work elsewhere.", "download"));
      return;
    }
    const ordered = [
      ...jobs.filter((j) => j.state === "running"),
      ...jobs.filter((j) => j.state === "paused"),
      ...jobs.filter((j) => !["running", "paused"].includes(j.state))
        .sort((a, b) => (Number(b.finished) || 0) - (Number(a.finished) || 0)),
    ];
    for (const job of ordered.slice(0, limit)) list.appendChild(renderJob(job, now));
    if (ordered.length > limit) {
      list.appendChild(h("div", { class: "tiny muted mt-4", text: `${ordered.length - limit} more download(s) are listed in Map → Downloads.` }));
    }
  }

  function renderJob(job, now) {
    const total = Number(job.total) || 0;
    const done = Number(job.completed) || 0;
    const pct = total
      ? (done >= total ? 100 : Math.min(99, Math.floor((done / total) * 100)))
      : (job.state === "running" ? 0 : 100);
    let speedText = "";
    let etaText = "";
    const rate = rates.get(job.id);
    if (job.state === "running" && !job.paused) {
      if (!rate) {
        rates.set(job.id, { done, ts: now });
      } else if (done > rate.done && now > rate.ts) {
        const perSec = (done - rate.done) / ((now - rate.ts) / 1000);
        if (perSec > 0.01) {
          speedText = ` · ${perSec >= 10 ? Math.round(perSec) : perSec.toFixed(1)}/s`;
          if (total > done) etaText = ` · ETA ${formatEta((total - done) / perSec)}`;
        }
        rates.set(job.id, { done, ts: now });
      }
    } else {
      rates.delete(job.id);
    }
    const startedAt = Number(job.started) || 0;
    const endedAt = Number(job.finished) || (job.state === "running" ? now / 1000 : 0);
    const elapsedText = startedAt && endedAt > startedAt
      ? ` · ${formatEta(endedAt - startedAt)} elapsed` : "";
    const note = job.state === "blocked" ? job.blocked
      : job.state === "error" ? job.error
      : job.pause_reason || "";
    const tone = jobTone(job);
    const title = `${job.label === "auto" ? "Auto-cache" : "Offline pack"} · ${sourceName(job.source)}`;
    const attempt = Number(job.attempts) > 1 ? ` · attempt ${Number(job.attempts)}` : "";
    const bytesNow = Number(job.bytes_added) || 0;
    const bytesTotal = Number(job.est_bytes) || 0;
    const bytesText = bytesNow
      ? ` · ${fmt.bytes(bytesNow)}${bytesTotal > bytesNow ? ` / ${fmt.bytes(bytesTotal)}` : ""}` : "";
    const meta = `${pct}% · z${job.zoom_range?.[0]}–${job.zoom_range?.[1]} · ` +
      `${done}/${total || "?"} · ${job.downloaded || 0} new · ` +
      `${job.already_cached || 0} cached · ${job.failed || 0} failed` +
      `${bytesText}${speedText}${etaText}${elapsedText}`;
    const progress = h("div", { class: "progress-track" },
      h("div", { class: `bar ${tone === "amber" ? "amber" : tone === "red" ? "red" : ""}`.trim(),
        style: { width: `${pct}%` } }));
    const actions = h("div", { class: "row gap-6 wrap" });
    if (job.state === "running") {
      if (job.paused && job.pause_kind === "operator") {
        actions.appendChild(btn("RESUME", { size: "sm", tone: "primary", onClick: () => runAction(job, "resume", "Resuming download") }));
      } else if (!job.paused) {
        actions.appendChild(btn("PAUSE", { size: "sm", tone: "ghost", onClick: () => runAction(job, "pause", "Pause requested — holding after the current tile") }));
      }
      actions.appendChild(btn("CANCEL", { size: "sm", tone: "danger", onClick: () => runAction(job, "cancel", "Cancel requested — stopping after the current tile") }));
    } else if (job.state === "paused") {
      actions.appendChild(btn("RESUME", { size: "sm", tone: "primary", onClick: () => runAction(job, "resume", "Resuming download") }));
      actions.appendChild(btn("RETRY", { size: "sm", tone: "ghost", onClick: () => runAction(job, "retry", "Retrying download") }));
      actions.appendChild(btn("REMOVE", { size: "sm", tone: "ghost", onClick: () => dismiss(job) }));
    } else {
      if (job.state !== "done" || Number(job.failed) > 0) {
        actions.appendChild(btn("RETRY", { size: "sm", tone: "primary", onClick: () => runAction(job, "retry", "Retrying download") }));
      }
      actions.appendChild(btn("REMOVE", { size: "sm", tone: "ghost", onClick: () => dismiss(job) }));
    }

    const logLines = [...(job.log || [])].reverse();
    const logText = logLines.map((line) =>
      `${new Date(Number(line.ts) * 1000).toLocaleTimeString()}  ${line.message}`).join("\n");
    const logPre = h("pre", {
      class: "update-log",
      style: { margin: "6px 0 0", whiteSpace: "pre-wrap", maxHeight: "150px" },
      text: logText || "No log entries.",
    });
    const details = h("details", {
      open: openLogs.has(job.id),
      ontoggle: (e) => {
        if (e.currentTarget.open) openLogs.add(job.id);
        else openLogs.delete(job.id);
      },
    },
      h("summary", { class: "row gap-6" },
        h("span", { class: "tiny muted grow", text: `DOWNLOAD LOG · ${logLines.length}` }),
        btn("COPY", { size: "sm", tone: "ghost", onClick: (e) => {
          e.preventDefault();
          e.stopPropagation();
          copyText(logText || "No log entries.");
        } })),
      logPre);

    return h("div", { class: "col gap-4", style: { borderTop: "1px solid var(--line)", paddingTop: "8px" } },
      h("div", { class: "row gap-6 wrap" },
        h("div", { class: "grow" },
          h("div", { class: "small", text: title + attempt }),
          h("div", { class: "tiny muted wrap-any", text: meta })),
        badge(jobStateLabel(job), tone)),
      progress,
      note ? h("div", { class: "tiny", style: { color: tone === "red" ? "var(--red)" : "var(--amber)" }, text: note }) : null,
      actions,
      details);
  }

  async function runAction(job, action, message) {
    try {
      await api.post(`/api/map/cache/job/${encodeURIComponent(job.id)}/${action}`);
      toast(message || `${action} requested`, "warn");
    } catch (err) {
      toast(err.message || `Could not ${action} download`, "error");
    }
    await refresh({ silent: true });
  }

  async function dismiss(job) {
    try {
      await api.del(`/api/map/cache/job/${encodeURIComponent(job.id)}`);
      toast("Removed from download history");
    } catch (err) {
      toast(err.message || "Could not remove download", "error");
    }
    await refresh({ silent: true });
  }

  async function clearHistory() {
    try {
      const out = await api.post("/api/map/cache/jobs/clear");
      toast(out.removed ? `Cleared ${out.removed} finished download(s)` : "No finished downloads to clear");
    } catch (err) {
      toast(err.message || "Could not clear download history", "error");
    }
    await refresh({ silent: true });
  }

  refresh();
  timer = setInterval(() => refresh({ silent: true }), Math.max(750, Number(pollMs) || 2000));
  node.destroy = () => {
    disposed = true;
    if (timer) clearInterval(timer);
    timer = null;
    list.removeEventListener("pointerdown", onPointerDown);
    document.removeEventListener("pointerup", onPointerUp, true);
  };
  return node;
}

export async function openDownloadsPopup() {
  if (document.getElementById("downloadsModal")) return null;
  let widget = null;
  let m = null;
  const body = h("div", { class: "col" });
  m = modal({
    id: "downloadsModal",
    title: "Active downloads",
    sub: "Background tile cache · Ctrl/⌘ + Shift + D",
    wide: true,
    body,
    actions: [
      btn("OPEN MAP", { icon: "map", tone: "primary", onClick: () => {
        m?.close();
        location.hash = "#/map";
      } }),
      btn("CLOSE", { tone: "ghost", onClick: () => m?.close() }),
    ],
    onClose: () => widget?.destroy?.(),
  });
  widget = downloadsWidget({ bare: true, limit: 12, pollMs: 1500 });
  body.appendChild(widget);
  return m;
}
