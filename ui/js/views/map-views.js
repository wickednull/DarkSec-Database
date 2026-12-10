/* Saved map views. Local-only: names, camera and optional 3D orientation are
   stored in this browser's localStorage, not in the operator database. */
import {
  h, panel, btn, iconBtn, input, badge, toast, emptyState, confirmDialog, copyText,
} from "../components.js";

const KEY = "darksec.map.views.v1";
const MAX_VIEWS = 20;

function readViews() {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) || "[]");
    if (!Array.isArray(raw)) return [];
    return raw.filter((v) => v && Number.isFinite(Number(v.lat)) && Number.isFinite(Number(v.lon)));
  } catch {
    return [];
  }
}

function writeViews(list) {
  try { localStorage.setItem(KEY, JSON.stringify(list.slice(0, MAX_VIEWS))); }
  catch { /* private mode or a full quota: saving is best-effort */ }
}

export function listMapViews() {
  return readViews();
}

export function deleteMapView(id) {
  writeViews(readViews().filter((v) => String(v.id) !== String(id)));
}

export function saveMapView(view, name) {
  const lat = Number(view?.lat), lon = Number(view?.lon), zoom = Number(view?.zoom);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 85 || Math.abs(lon) > 180) {
    throw new Error("The map does not have a valid centre to save.");
  }
  const list = readViews();
  const cleanName = String(name || "").trim().slice(0, 60) || `View ${list.length + 1}`;
  const item = {
    id: (globalThis.crypto?.randomUUID?.() || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`),
    name: cleanName,
    lat: Number(lat.toFixed(5)),
    lon: Number(lon.toFixed(5)),
    zoom: Math.max(1, Math.min(22, Number.isFinite(zoom) ? zoom : 5)),
    pitch: Math.max(0, Math.min(85, Number(view?.pitch) || 0)),
    bearing: Number(view?.bearing) || 0,
    renderer: view?.renderer === "gl" ? "gl" : "2d",
    saved_at: new Date().toISOString(),
  };
  // Re-saving the same name updates that view instead of collecting duplicates.
  const next = [item, ...list.filter((v) => String(v.name).toLowerCase() !== cleanName.toLowerCase())];
  writeViews(next);
  return item;
}

export function mapViewHash(view) {
  const params = new URLSearchParams({
    lat: Number(view.lat).toFixed(5),
    lon: Number(view.lon).toFixed(5),
    z: String(Number(view.zoom) || 5),
    renderer: view.renderer === "gl" ? "gl" : "2d",
  });
  if (view.renderer === "gl") {
    if (view.pitch) params.set("pitch", String(Number(view.pitch).toFixed(1)));
    if (view.bearing) params.set("bearing", String(Number(view.bearing).toFixed(1)));
  }
  return `#/map?${params.toString()}`;
}

export function mapViewsPanel({ getView, onRestore } = {}) {
  const nameInput = input({ placeholder: "Name this view…", maxLength: 60, autocomplete: "off" });
  nameInput.style.flex = "1 1 auto";
  const listBox = h("div", { class: "col gap-6" });
  let panelNode = null;

  function refresh() {
    const views = listMapViews();
    const sub = panelNode?.querySelector(".panel-head .sub");
    if (sub) sub.textContent = `${views.length} local bookmark(s)`;
    listBox.replaceChildren();
    if (!views.length) {
      listBox.appendChild(emptyState("No saved views",
        "Centre the map on an area, name it, then save. Views stay in this browser only.", "pin"));
      return;
    }
    for (const v of views) {
      const row = h("div", { class: "list-item" });
      const main = h("div", { class: "li-main" });
      main.appendChild(h("div", { class: "li-title", text: v.name }));
      const bits = [
        `${Number(v.lat).toFixed(3)}, ${Number(v.lon).toFixed(3)}`,
        `z${Number(v.zoom).toFixed(1)}`,
        v.renderer === "gl" ? "3D" : "2D",
      ];
      if (v.renderer === "gl" && Number(v.pitch)) bits.push(`pitch ${Math.round(v.pitch)}°`);
      main.appendChild(h("div", { class: "li-sub", text: bits.join(" · ") }));
      row.appendChild(main);
      const tools = h("div", { class: "row gap-4 wrap" });
      tools.appendChild(btn("GO", { size: "sm", tone: "primary", onClick: () => onRestore?.(v) }));
      tools.appendChild(btn("LINK", {
        size: "sm", tone: "ghost", onClick: () => {
          const url = `${location.origin}${location.pathname}${mapViewHash(v)}`;
          copyText(url);
        },
      }));
      tools.appendChild(iconBtn("trash", `Delete ${v.name}`, async () => {
        const ok = await confirmDialog({
          title: "Delete saved view?",
          message: `“${v.name}” will be removed from this browser. The map itself is unchanged.`,
          confirmText: "DELETE", danger: true,
        });
        if (!ok) return;
        deleteMapView(v.id);
        refresh();
        toast("Saved view deleted");
      }));
      row.appendChild(tools);
      listBox.appendChild(row);
    }
  }

  const save = btn("SAVE VIEW", {
    size: "sm", icon: "plus", tone: "primary",
    onClick: () => {
      try {
        const item = saveMapView(getView?.() || {}, nameInput.value);
        nameInput.value = "";
        refresh();
        toast(`Saved “${item.name}”`);
      } catch (err) {
        toast(err.message || "Could not save this view", "error");
      }
    },
  });
  nameInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); save.click(); }
  });

  refresh();
  panelNode = panel({
    title: "Saved Views",
    sub: `${listMapViews().length} local bookmark(s)`,
    icon: "pin",
    body: h("div", { class: "col gap-8" },
      h("div", { class: "row gap-6 items-center" }, nameInput, save),
      listBox,
      h("div", { class: "tiny dim", text: "Saved views store the centre, zoom and 3D orientation in this browser. LINK copies a deep link that works on this device." })),
  });
  return panelNode;
}
