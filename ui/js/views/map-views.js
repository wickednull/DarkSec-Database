/* Saved map views backed by the local database. Screenshots are captured from
   the map canvas and stored as data URLs so the list and detail modal work
   offline without touching the original map. */
import { api } from "../api.js";
import {
  h, panel, btn, iconBtn, input, field, badge, toast, modal, emptyState, loading,
  confirmDialog, fmt,
} from "../components.js";

const PAGE_SIZE = 10;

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

export function mapViewThumbnail(canvas, maxWidth = 480) {
  try {
    const width = Number(canvas?.width) || Number(canvas?.clientWidth) || 0;
    const height = Number(canvas?.height) || Number(canvas?.clientHeight) || 0;
    if (!width || !height) return "";
    const scale = Math.min(1, maxWidth / width);
    const thumb = document.createElement("canvas");
    thumb.width = Math.max(1, Math.round(width * scale));
    thumb.height = Math.max(1, Math.round(height * scale));
    const ctx = thumb.getContext("2d");
    ctx.drawImage(canvas, 0, 0, thumb.width, thumb.height);
    return thumb.toDataURL("image/jpeg", 0.72);
  } catch {
    return "";
  }
}

function viewMeta(view) {
  const bits = [
    view.renderer === "gl" ? "3D GL" : "2D",
    `${Number(view.lat).toFixed(3)}, ${Number(view.lon).toFixed(3)}`,
    `z${Number(view.zoom).toFixed(1)}`,
  ];
  if (view.renderer === "gl" && Number(view.pitch)) bits.push(`pitch ${Math.round(view.pitch)}°`);
  return bits.join(" · ");
}

export function mapViewsPanel({ getView, getThumbnail, onRestore } = {}) {
  const nameInput = input({ placeholder: "Name this view…", maxLength: 80, autocomplete: "off" });
  nameInput.style.flex = "1 1 auto";
  const listBox = h("div", { class: "col gap-6" });
  const pager = h("div", { class: "row between items-center gap-6 mt-8" });
  const clearBox = h("div", { class: "row gap-6 mt-10" });
  let offset = 0;
  let total = 0;
  let maxViews = 100;
  let items = [];
  let busy = false;
  let panelNode = null;

  function updateSub() {
    const sub = panelNode?.querySelector(".panel-head .sub");
    if (!sub) return;
    sub.textContent = `${total} / ${maxViews} saved`;
  }

  async function load() {
    if (busy) return;
    busy = true;
    listBox.replaceChildren(loading("READING SAVED VIEWS"));
    try {
      const out = await api.get(`/api/map/views?limit=${PAGE_SIZE}&offset=${offset}`);
      items = out.items || [];
      total = Number(out.total) || 0;
      maxViews = Number(out.max) || 100;
      if (!items.length && total > 0 && offset > 0) {
        offset = Math.max(0, Math.floor((total - 1) / PAGE_SIZE) * PAGE_SIZE);
        busy = false;
        return load();
      }
      render();
    } catch (err) {
      listBox.replaceChildren(h("div", { class: "callout danger small",
        text: err.message || "Could not read saved map views" }));
      pager.replaceChildren();
      clearBox.replaceChildren();
    } finally {
      busy = false;
    }
  }

  function render() {
    updateSub();
    listBox.replaceChildren();
    if (!items.length) {
      listBox.appendChild(emptyState("No saved views",
        "Centre the map on an area, name it, then save. Up to 100 views are stored locally.", "pin"));
      pager.replaceChildren();
      clearBox.replaceChildren();
      return;
    }
    for (const view of items) listBox.appendChild(renderRow(view));

    const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
    const page = Math.min(pages, Math.floor(offset / PAGE_SIZE) + 1);
    pager.replaceChildren(
      btn("PREV", { size: "sm", tone: "ghost", disabled: offset <= 0, onClick: () => {
        offset = Math.max(0, offset - PAGE_SIZE); load();
      } }),
      h("span", { class: "tiny muted", text: `Page ${page} of ${pages}` }),
      btn("NEXT", { size: "sm", tone: "ghost", disabled: offset + PAGE_SIZE >= total, onClick: () => {
        offset += PAGE_SIZE; load();
      } }),
    );
    clearBox.replaceChildren(
      btn("CLEAR ALL SAVED VIEWS", { size: "sm", tone: "danger", icon: "trash", onClick: clearAll }),
    );
  }

  function renderRow(view) {
    const thumb = view.thumbnail
      ? h("img", { class: "map-view-thumb", src: view.thumbnail, alt: "", loading: "lazy" })
      : h("div", { class: "map-view-thumb empty", text: "NO IMG" });
    const main = h("div", { class: "li-main" });
    main.appendChild(h("div", { class: "li-title", text: view.name }));
    main.appendChild(h("div", { class: "li-sub", text: viewMeta(view) }));
    const del = iconBtn("trash", `Delete ${view.name}`, (e) => {
      e?.stopPropagation?.();
      deleteView(view);
    });
    const row = h("div", {
      class: "list-item map-view-row",
      role: "button",
      tabindex: "0",
      title: "Open saved view",
      onClick: () => openView(view),
      onKeydown: (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openView(view); } },
    }, thumb, main, del);
    del.addEventListener("click", (e) => e.stopPropagation());
    return row;
  }

  function openView(view) {
    let m = null;
    const image = view.thumbnail
      ? h("img", {
        src: view.thumbnail,
        alt: `Saved map view: ${view.name}`,
        style: {
          width: "100%", maxHeight: "46vh", objectFit: "contain",
          background: "#020604", border: "1px solid var(--line)",
        },
      })
      : h("div", { class: "callout small amber", text: "No screenshot was stored for this view." });
    const rows = [
      ["RENDERER", view.renderer === "gl" ? "3D GL" : "2D canvas"],
      ["CENTRE", `${Number(view.lat).toFixed(5)}, ${Number(view.lon).toFixed(5)}`],
      ["ZOOM", Number(view.zoom).toFixed(2)],
      ["PITCH", `${Number(view.pitch || 0).toFixed(1)}°`],
      ["BEARING", `${Number(view.bearing || 0).toFixed(1)}°`],
      ["CREATED", view.created ? fmt.date(view.created) : "—"],
      ["UPDATED", view.updated ? fmt.date(view.updated) : "—"],
      ["VIEW ID", String(view.id)],
    ];
    const details = h("div", { class: "kv compact" },
      ...rows.flatMap(([k, v]) => [h("span", { class: "k", text: k }), h("span", { class: "v", text: v })]));
    const go = btn("GO TO VIEW", { icon: "map", tone: "primary", onClick: () => {
      m?.close();
      onRestore?.(view);
    } });
    const remove = btn("DELETE", { icon: "trash", tone: "danger", onClick: async () => {
      const ok = await confirmDialog({
        title: "Delete saved view?",
        message: `“${view.name}” and its screenshot will be removed from the local database.`,
        confirmText: "DELETE", danger: true,
      });
      if (!ok) return;
      const removed = await deleteView(view, { confirm: false });
      if (removed) m?.close();
    } });
    m = modal({
      title: view.name,
      sub: `SAVED MAP VIEW · ${view.renderer === "gl" ? "3D GL" : "2D"}`,
      wide: true,
      body: h("div", { class: "col gap-10" }, image, details),
      actions: [go, remove, btn("CLOSE", { tone: "ghost", onClick: () => m?.close() })],
    });
  }

  async function save(overwrite = false) {
    const view = getView?.();
    if (!view) { toast("The map is not ready to save a view", "error"); return; }
    const name = nameInput.value.trim();
    if (!name) { toast("Give this view a name first", "warn"); return; }
    const thumbnail = getThumbnail?.() || "";
    if (!thumbnail) { toast("Could not capture a map screenshot", "error"); return; }
    try {
      await api.post("/api/map/views", {
        name,
        lat: view.lat, lon: view.lon, zoom: view.zoom,
        pitch: view.pitch || 0, bearing: view.bearing || 0,
        renderer: view.renderer || "2d", thumbnail, overwrite,
      });
      nameInput.value = "";
      offset = 0;
      toast(overwrite ? "Map view updated" : "Map view saved");
      await load();
    } catch (err) {
      if (!overwrite && err.status === 409 && /already exists/i.test(err.message || "")) {
        const ok = await confirmDialog({
          title: "Overwrite saved view?",
          message: `A saved view named “${name}” already exists. Replace its camera and screenshot?`,
          confirmText: "OVERWRITE", danger: true,
        });
        if (ok) await save(true);
        return;
      }
      toast(err.message || "Could not save map view", "error");
    }
  }

  async function deleteView(view, { confirm = true } = {}) {
    if (confirm) {
      const ok = await confirmDialog({
        title: "Delete saved view?",
        message: `“${view.name}” and its screenshot will be removed from the local database.`,
        confirmText: "DELETE", danger: true,
      });
      if (!ok) return false;
    }
    try {
      await api.del(`/api/map/views/${encodeURIComponent(view.id)}`);
      if (items.length === 1 && offset > 0) offset = Math.max(0, offset - PAGE_SIZE);
      toast("Saved view deleted");
      await load();
      return true;
    } catch (err) {
      toast(err.message || "Could not delete saved view", "error");
      return false;
    }
  }

  async function clearAll() {
    const ok = await confirmDialog({
      title: "Clear all saved views?",
      message: `Delete all ${total} saved map view(s) and their screenshots from the local database. This cannot be undone.`,
      confirmText: "CLEAR ALL", danger: true,
    });
    if (!ok) return;
    try {
      const out = await api.del("/api/map/views");
      toast(out.removed ? `Cleared ${out.removed} saved view(s)` : "No saved views to clear");
      offset = 0;
      await load();
    } catch (err) {
      toast(err.message || "Could not clear saved views", "error");
    }
  }

  const saveBtn = btn("SAVE VIEW", { size: "sm", icon: "plus", tone: "primary", onClick: () => save() });
  nameInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); save(); }
  });

  function askName(defaultName = "") {
    return new Promise((resolve) => {
      let settled = false;
      let m = null;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        resolve(value);
        try { m?.close(); } catch {}
      };
      const name = input({
        value: defaultName, maxLength: 80, placeholder: "Name this view…",
        autocomplete: "off",
      });
      const confirm = btn("SAVE VIEW", { tone: "primary", icon: "save", onClick: () => {
        const clean = name.value.trim().slice(0, 80);
        if (!clean) { toast("Give this view a name", "warn"); return; }
        finish(clean);
      } });
      m = modal({
        title: "Save map view",
        sub: "Stores the current camera and a screenshot locally",
        body: h("div", { class: "col gap-8" },
          field("NAME", name, "If this name already exists you will be asked before it is replaced."),
          h("div", { class: "tiny muted", text: viewMeta(getView?.() || {
            lat: 0, lon: 0, zoom: 5, renderer: "2d",
          }) })),
        actions: [
          btn("CANCEL", { tone: "ghost", onClick: () => finish(null) }),
          confirm,
        ],
        onClose: () => finish(null),
      });
      name.addEventListener("keydown", (e) => {
        if (e.key === "Enter") { e.preventDefault(); confirm.click(); }
      });
    });
  }

  async function savePrompt() {
    const name = await askName(nameInput.value.trim());
    if (!name) return;
    nameInput.value = name;
    await save(false);
  }

  panelNode = panel({
    title: "Saved Views",
    sub: "0 / 100 saved",
    icon: "pin",
    body: h("div", { class: "col gap-8" },
      h("div", { class: "row gap-6 items-center" }, nameInput, saveBtn),
      listBox,
      pager,
      clearBox,
      h("div", { class: "tiny dim", text: "Views and screenshots are stored in the local database. Click a view to inspect it, or GO to restore its camera." })),
  });
  panelNode.savePrompt = savePrompt;
  load();
  return panelNode;
}
