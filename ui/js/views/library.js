/* Offline document library: metadata, FTS5 search and a bundled PDF.js reader. */
import { api } from "../api.js";
import {
  h, panel, pageHead, btn, input, select, loading, emptyState, toast, fmt, badge, field,
  modal, confirmDialog, icon, iconBtn,
} from "../components.js";
import { errorBox, progressBar, downloadText } from "./shared.js?v=opsec-1";

let pdfjsPromise = null;

function loadPdfJs() {
  if (!pdfjsPromise) {
    pdfjsPromise = import("/ui/vendor/pdfjs/pdf.min.mjs").then((lib) => {
      lib.GlobalWorkerOptions.workerSrc = "/ui/vendor/pdfjs/pdf.worker.min.mjs";
      return lib;
    }).catch((err) => {
      pdfjsPromise = null;
      throw new Error(`PDF engine unavailable: ${err.message}`);
    });
  }
  return pdfjsPromise;
}

function docIcon(name, ext) {
  return /\.pdf$/i.test(name || ext || "") ? "file" : "book";
}

function sizeLabel(n) {
  return fmt.bytes(n || 0);
}

export async function render(root, params) {
  if (params.doc) return renderDocument(root, params);
  root.replaceChildren(loading("READING LIBRARY INDEX"));
  let stats;
  try {
    stats = await api.get("/api/library/stats");
  } catch (err) {
    root.replaceChildren(pageHead({ kicker: "COMMAND // LIBRARY", title: "Document Library" }), errorBox(err));
    return;
  }
  root.replaceChildren();

  let disposed = false;
  const state = { q: params.q || "", category: params.category || "", items: [], searching: false, page: 1, pageSize: 25 };
  const searchOut = h("div", { class: "col" });
  const resultMeta = h("span", { class: "panel-head sub" });

  const searchInput = input({
    type: "search", placeholder: "Search titles, filenames and full text…", value: state.q,
    autocomplete: "off", spellcheck: false,
  });
  const categorySelect = select(
    [{ value: "", label: "All categories" },
      ...(stats.categories || []).map((c) => ({ value: c.category, label: `${c.category} (${c.count})` }))],
    state.category,
  );

  const searchForm = h("div", { class: "library-search" },
    h("div", { class: "search-box" }, icon("search"), searchInput),
    h("div", { class: "library-filter" }, categorySelect),
    btn("SEARCH", { icon: "search", tone: "primary", onClick: () => runSearch() }),
  );

  async function runSearch() {
    state.q = searchInput.value.trim();
    state.category = categorySelect.value;
    state.page = 1;
    state.searching = true;
    resultMeta.textContent = "SEARCHING…";
    searchOut.replaceChildren(loading("SEARCHING LIBRARY"));
    try {
      const res = await api.get(`/api/library/search?q=${encodeURIComponent(state.q)}&category=${encodeURIComponent(state.category)}&limit=2000`);
      if (disposed) return;
      state.items = res.items || [];
      if (!state.q) {
        state.items.sort((a, b) => String(a.name || "").localeCompare(
          String(b.name || ""), undefined, { numeric: true, sensitivity: "base" }));
      }
      renderResults();
    } catch (err) {
      if (!disposed) searchOut.replaceChildren(errorBox(err));
    } finally {
      state.searching = false;
    }
  }

  function gotoPage(page) {
    state.page = page;
    renderResults();
    searchPanel.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  function renderResults() {
    searchOut.replaceChildren();
    const items = state.items;
    const pages = Math.max(1, Math.ceil(items.length / state.pageSize));
    state.page = Math.min(Math.max(1, state.page), pages);
    const start = (state.page - 1) * state.pageSize;
    const visible = items.slice(start, start + state.pageSize);
    const known = state.q ? items.length
      : state.category
        ? ((stats.categories || []).find((c) => c.category === state.category)?.count ?? items.length)
        : (stats.documents || items.length);
    const capped = items.length >= 2000;
    resultMeta.textContent = state.q
      ? `${fmt.num(items.length, 0)}${capped ? "+" : ""} MATCH${items.length === 1 ? "" : "ES"} // “${state.q}”`
      : state.category
        ? `${fmt.num(known, 0)} IN ${state.category}`
        : `${fmt.num(known, 0)} DOCUMENT${known === 1 ? "" : "S"}`;
    if (!items.length) {
      searchOut.appendChild(emptyState(
        state.q ? "No matching documents" : "Library index is empty",
        state.q ? "Try fewer words, or index the library for full-text search." : "Run METADATA or DEEP INDEX to populate the catalogue.",
        "library"));
      return;
    }
    const list = h("div", { class: "doc-list" });
    for (const item of visible) {
      const row = h("div", { class: "doc-row" });
      row.appendChild(h("span", { class: "doc-icon" }, icon(docIcon(item.name))));
      const main = h("div", { class: "doc-main" });
      main.appendChild(h("a", {
        href: `#/library?doc=${item.id}`, class: "doc-title", text: item.name || "Document",
        title: `Open ${item.name || "document"}`,
      }));
      const meta = h("div", { class: "doc-meta" },
        badge(item.category || "UNFILED", "muted"),
        h("span", { text: sizeLabel(item.size) }),
        h("span", { text: item.chars ? `${fmt.num(item.chars, 0)} chars indexed` : "metadata only" }),
        item.text_ts ? h("span", { text: `text ${fmt.ago(item.text_ts)}` }) : null);
      main.appendChild(meta);
      if (item.snippet) {
        const snippet = h("div", { class: "doc-snippet" });
        const text = String(item.snippet).replace(/\[\[\[/g, "⟦").replace(/\]\]\]/g, "⟧").replace(/\s+/g, " ");
        snippet.textContent = text.slice(0, 340);
        main.appendChild(snippet);
      }
      row.appendChild(main);
      row.appendChild(btn("OPEN", { size: "sm", tone: "ghost", onClick: () => { location.hash = `#/library?doc=${item.id}`; } }));
      list.appendChild(row);
    }
    searchOut.appendChild(list);
    if (items.length > state.pageSize) {
      const pager = h("div", { class: "doc-pager" },
        h("span", { class: "tiny muted",
          text: `${fmt.num(start + 1, 0)}–${fmt.num(start + visible.length, 0)} of ${fmt.num(items.length, 0)}${capped ? "+" : ""} · page ${state.page} / ${pages}` }),
        h("div", { class: "row gap-6" },
          btn("PREV", { size: "sm", tone: "ghost", disabled: state.page <= 1, onClick: () => gotoPage(state.page - 1) }),
          btn("NEXT", { size: "sm", tone: "ghost", disabled: state.page >= pages, onClick: () => gotoPage(state.page + 1) })));
      searchOut.appendChild(pager);
    }
  }

  let timer;
  searchInput.addEventListener("input", () => {
    clearTimeout(timer);
    timer = setTimeout(runSearch, 260);
  });
  searchInput.addEventListener("keydown", (e) => { if (e.key === "Enter") runSearch(); });
  categorySelect.addEventListener("change", runSearch);

  /* --------------------------------------------------------------- header */
  root.appendChild(pageHead({
    kicker: "COMMAND // OFFLINE ARCHIVE",
    title: "Document Library",
    desc: "Local PDF, EPUB and text archive. Full-text extraction runs on this machine; nothing is uploaded.",
    actions: [
      btn("RELOAD", { icon: "refresh", onClick: () => render(root, params) }),
      btn("ADD FILES", { icon: "upload", tone: "primary", onClick: () => chooseFiles() }),
    ],
  }));

  /* ---------------------------------------------------------------- stats */
  const statsRow = h("div", { class: "grid grid-4 library-stats" });
  const job = stats.job || {};
  statsRow.append(
    statBox("Documents", fmt.num(stats.documents || 0, 0), `${stats.categories?.length || 0} categories`),
    statBox("Full-text indexed", fmt.num(stats.text_indexed || 0, 0), `${fmt.num(stats.chars || 0, 0)} characters`),
    statBox("Index size", fmt.bytes(stats.db_bytes || 0), "SQLite FTS5"),
    statBox("Indexer", job.running ? "RUNNING" : "IDLE", job.message || "ready", job.running ? "acc" : ""),
  );
  root.appendChild(statsRow);

  const layout = h("div", { class: "library-layout" });
  const mainCol = h("div", { class: "library-main" });
  const sideCol = h("div", { class: "library-side" });
  layout.append(mainCol, sideCol);
  root.appendChild(layout);

  /* ------------------------------------------------------- library sources */
  const sourcesPanel = panel({
    title: "Library sources", icon: "library",
    tools: [iconBtn("refresh", "Refresh sources", () => render(root, params))],
    body: h("div", { class: "col gap-10" }),
  });
  const sourcesBody = sourcesPanel.querySelector(".panel-body");
  let locations = [];
  let uploadRoot = "";

  const storedCollection = (() => {
    try { return localStorage.getItem("nightwatch.library.collection") || "My Library"; }
    catch { return "My Library"; }
  })();
  const collectionInput = input({
    type: "text", value: storedCollection, maxlength: "60", placeholder: "Collection name",
    autocomplete: "off", spellcheck: false,
  });
  const uploadStatus = h("div", { class: "library-upload-status" });
  const addZone = h("div", { class: "library-add" },
    h("div", { class: "drop-head" },
      h("span", { class: "drop-glyph" }, icon("upload")),
      h("div", { class: "grow" },
        h("div", { class: "strong", text: "Drop documents here" }),
        h("div", { class: "tiny muted", text: "PDF · EPUB · DjVu · CBZ · TXT · Markdown" }))),
    h("div", { class: "library-collection-field" }, field("COLLECTION", collectionInput,
      "Saved under My Library / this folder.")),
    h("div", { class: "drop-actions" },
      btn("ADD FILES", { icon: "upload", tone: "primary", onClick: () => chooseFiles() }),
      btn("ADD FOLDER OR FILE", { icon: "plus", tone: "ghost", onClick: () => openAddPath() })),
    h("div", { class: "tiny muted drop-note",
      text: "Uploads are copied here. Folders are indexed in place; the original archive is never modified." }),
    uploadStatus);
  const addPanel = panel({
    title: "Add to library", icon: "upload",
    sub: "FILES OR A FOLDER",
    body: addZone,
  });

  for (const evt of ["dragenter", "dragover"]) {
    addZone.addEventListener(evt, (e) => { e.preventDefault(); addZone.classList.add("drop"); });
  }
  for (const evt of ["dragleave", "dragend"]) {
    addZone.addEventListener(evt, () => addZone.classList.remove("drop"));
  }
  addZone.addEventListener("drop", (e) => {
    e.preventDefault();
    addZone.classList.remove("drop");
    const files = [...(e.dataTransfer?.files || [])];
    if (files.length) uploadFiles(files);
  });

  const sourceGlyphs = {
    original: "library",
    env: "library",
    custom: "book",
    upload: "upload",
    bundle: "download",
  };

  function collectionLabel() {
    const label = collectionInput.value.trim() || "My Library";
    try { localStorage.setItem("nightwatch.library.collection", label); } catch {}
    return label;
  }

  async function loadSources() {
    try {
      const res = await api.get("/api/library/locations");
      locations = res.locations || [];
      uploadRoot = res.upload_root || "";
      renderSources();
    } catch (err) {
      sourcesBody.replaceChildren(errorBox(err));
    }
  }

  function sourceRow(loc) {
    const row = h("div", { class: `source-row ${loc.exists ? "" : "missing"}`.trim() });
    row.appendChild(h("span", { class: `source-glyph ${loc.kind}` }, icon(sourceGlyphs[loc.kind] || "library")));
    const main = h("div", { class: "source-main" });
    const name = h("div", { class: "source-name" },
      h("span", { class: "truncate", text: loc.label || loc.path }),
      loc.exists ? null : badge("MISSING", "amber"));
    main.appendChild(name);
    main.appendChild(h("div", { class: "source-path", title: loc.path, text: loc.path }));
    row.appendChild(main);
    row.appendChild(h("span", { class: "source-count", title: `${fmt.num(loc.documents || 0, 0)} indexed`,
      text: fmt.num(loc.documents || 0, 0) }));
    if (loc.removable) {
      row.appendChild(iconBtn("trash", "Remove from index (files stay on disk)", () => removeLocation(loc), "danger"));
    }
    return row;
  }

  function renderSources() {
    const mine = locations.filter((loc) => loc.kind !== "original" && loc.kind !== "bundle");
    const builtins = locations.filter((loc) => loc.kind === "original" || loc.kind === "bundle");
    const list = h("div", { class: "source-list" });
    for (const loc of mine) list.appendChild(sourceRow(loc));
    if (builtins.length) {
      const total = builtins.reduce((sum, loc) => sum + (loc.documents || 0), 0);
      const details = h("details", { class: "library-originals" },
        h("summary", { class: "source-summary" },
          h("span", { class: "source-glyph original" }, icon("shield")),
          h("span", { class: "source-main" },
            h("div", { class: "source-name", text: "Built-in library" }),
            h("div", { class: "source-path", text: `${builtins.length} folders · ${fmt.num(total, 0)} indexed · read-only` })),
          h("span", { class: "source-count", text: fmt.num(total, 0) }),
          h("span", { class: "source-chevron" }, icon("chevron"))));
      const inner = h("div", { class: "source-sublist" });
      for (const loc of builtins) inner.appendChild(sourceRow(loc));
      details.appendChild(inner);
      list.appendChild(details);
    }
    sourcesBody.replaceChildren(list);
  }

  async function removeLocation(loc) {
    const ok = await confirmDialog({
      title: "Remove this library folder?",
      message: `Remove “${loc.label}” from the index? ${loc.documents || 0} document(s) will be forgotten, but the files on disk are not deleted.`,
      confirmText: "REMOVE",
      danger: true,
    });
    if (!ok) return;
    try {
      const out = await api.del(`/api/library/locations?path=${encodeURIComponent(loc.path)}`);
      toast(`Removed ${out.removed || 0} indexed document(s); files untouched`);
      render(root, params);
    } catch (err) {
      toast(err.message || "Could not remove the folder", "error");
    }
  }

  async function chooseFiles() {
    if (window.darksecDesktop?.pickPath) {
      try {
        const res = await window.darksecDesktop.pickPath("files");
        if (!res.canceled && (res.paths || []).length) importPaths(res.paths);
      } catch (err) {
        toast(err.message || "Could not open the file picker", "error");
      }
      return;
    }
    const picker = document.createElement("input");
    picker.type = "file";
    picker.multiple = true;
    picker.accept = ".pdf,.epub,.djvu,.cbz,.txt,.md,.html,.htm";
    picker.style.display = "none";
    picker.addEventListener("change", () => {
      const files = [...(picker.files || [])];
      picker.remove();
      if (files.length) uploadFiles(files);
    }, { once: true });
    picker.addEventListener("cancel", () => picker.remove(), { once: true });
    document.body.appendChild(picker);
    picker.click();
  }

  async function importPaths(paths) {
    const collection = collectionLabel();
    uploadStatus.replaceChildren();
    let ok = 0;
    let failed = 0;
    for (const raw of paths) {
      const name = String(raw).split(/[\\/]/).filter(Boolean).pop() || String(raw);
      const state = h("span", { class: "state", text: "importing…" });
      const line = h("div", { class: "upload-line" },
        h("span", { class: "name truncate", title: String(raw), text: name }), state);
      uploadStatus.appendChild(line);
      try {
        const out = await api.post("/api/library/add-path", {
          path: String(raw), collection,
        });
        const label = out.kind === "folder" ? "folder added" : `saved as ${out.name}`;
        state.textContent = label;
        line.classList.add("ok");
        ok += 1;
      } catch (err) {
        state.textContent = err.message || "import failed";
        line.classList.add("failed");
        failed += 1;
      }
    }
    toast(`Added ${ok} item(s)${failed ? `, ${failed} failed` : ""}`, failed ? "warn" : "ok");
    if (ok) {
      await loadSources();
      startIndex(false);
    }
  }

  async function uploadFiles(files) {
    const collection = collectionLabel();
    uploadStatus.replaceChildren();
    let ok = 0;
    let failed = 0;
    for (const file of files) {
      const state = h("span", { class: "state", text: "uploading…" });
      const line = h("div", { class: "upload-line" },
        h("span", { class: "name truncate", title: file.name, text: file.name }), state);
      uploadStatus.appendChild(line);
      try {
        const out = await api.upload(
          `/api/library/upload?name=${encodeURIComponent(file.name)}&collection=${encodeURIComponent(collection)}`,
          file,
        );
        state.textContent = `saved as ${out.name}`;
        line.classList.add("ok");
        ok += 1;
      } catch (err) {
        state.textContent = err.message || "upload failed";
        line.classList.add("failed");
        failed += 1;
      }
    }
    toast(`Uploaded ${ok} file(s)${failed ? `, ${failed} failed` : ""}`, failed ? "warn" : "ok");
    if (ok) {
      await loadSources();
      startIndex(false);
    }
  }

  function openAddPath() {
    const pathInput = input({
      type: "text", placeholder: "/home/you/books or /home/you/manual.pdf",
      autocomplete: "off", spellcheck: false,
    });
    const nameInput = input({ type: "text", placeholder: "Optional label for a folder", maxlength: "60" });
    const dialog = modal({
      title: "Add a folder or file",
      sub: "LOCAL PATHS ONLY · NOTHING IS UPLOADED",
      body: h("div", { class: "col gap-10" },
        field("FOLDER OR FILE PATH", pathInput,
          "Folders are indexed in place. A single file is copied into the managed library."),
        window.darksecDesktop?.pickPath ? h("div", { class: "row wrap gap-6" },
          btn("BROWSE FOLDER", { size: "sm", icon: "library", onClick: async () => {
            const res = await window.darksecDesktop.pickPath("folder");
            if (!res.canceled && (res.paths || []).length) pathInput.value = res.paths[0];
          } }),
          btn("BROWSE FILES", { size: "sm", icon: "upload", onClick: async () => {
            const res = await window.darksecDesktop.pickPath("files");
            if (!res.canceled && (res.paths || []).length) {
              dialog.close();
              importPaths(res.paths);
            }
          } })) : null,
        field("LABEL (FOLDER ONLY)", nameInput, "Optional; defaults to the folder name."),
        h("div", { class: "tiny muted",
          text: `Files are copied into ${uploadRoot || "the managed library"}. Folders are never modified.` })),
      actions: [
        btn("CANCEL", { tone: "ghost", onClick: () => dialog.close() }),
        btn("ADD", { tone: "primary", icon: "plus", onClick: submit }),
      ],
    });

    async function submit() {
      const raw = pathInput.value.trim();
      if (!raw) {
        toast("Enter a folder or file path", "warn");
        pathInput.focus();
        return;
      }
      try {
        const out = await api.post("/api/library/add-path", {
          path: raw,
          name: nameInput.value.trim(),
          collection: collectionLabel(),
        });
        dialog.close();
        toast(out.kind === "folder"
          ? "Folder added; index it to make it searchable"
          : "File imported into the managed library");
        await loadSources();
        startIndex(false);
      } catch (err) {
        toast(err.message || "Could not add that path", "error");
      }
    }
  }

  async function checkMissing() {
    try {
      const res = await api.get("/api/library/missing");
      if (!res.count) {
        toast("No missing files in the index");
        return;
      }
      const ok = await confirmDialog({
        title: "Remove missing index entries?",
        message: `${res.count} indexed document(s) no longer exist at their recorded paths. Remove them from the search index? No files are deleted. If a removable drive is unplugged, reconnect it first.`,
        confirmText: "REMOVE ENTRIES",
        danger: true,
      });
      if (!ok) return;
      const out = await api.post("/api/library/prune-missing", {});
      toast(`Removed ${out.removed || 0} stale index entr${out.removed === 1 ? "y" : "ies"}`);
      render(root, params);
    } catch (err) {
      toast(err.message || "Could not check the index", "error");
    }
  }

  await loadSources();

  /* -------------------------------------------------------------- indexer */
  const jobBadge = badge(job.running ? "RUNNING" : "IDLE", job.running ? "green" : "");
  const jobHead = h("div", { class: "index-head" },
    jobBadge,
    h("span", { class: "tiny muted", text: job.running ? "text extraction in progress" : "ready" }));
  const jobBox = h("div", { class: "col gap-8" });
  const jobPanel = panel({
    title: "Indexer", icon: "database",
    sub: "LOCAL TEXT EXTRACTION",
    body: jobBox,
  });

  const bar = progressBar(job.running
    ? (job.done >= job.total ? 100 : Math.min(99, Math.floor((job.done / Math.max(1, job.total)) * 100)))
    : (stats.text_indexed ? 100 : 0));
  const jobLine = h("div", { class: "tiny muted", text: job.running
    ? `${job.message || "working"} · ${fmt.num(job.done, 0)} / ${fmt.num(job.total, 0)}`
    : `${fmt.num(stats.documents || 0, 0)} catalogued · ${fmt.num(stats.text_indexed || 0, 0)} with text` });
  const indexActions = h("div", { class: "index-actions" },
    btn("METADATA", { size: "sm", tone: "ghost", onClick: () => startIndex(false) }),
    btn("FULL TEXT", { size: "sm", tone: "primary", onClick: () => startIndex(true) }),
    btn("RE-EXTRACT", { size: "sm", tone: "amber", onClick: () => startIndex(true, true) }),
    btn("CHECK MISSING", { size: "sm", tone: "ghost", onClick: checkMissing }));
  jobBox.append(jobHead, bar, jobLine, indexActions,
    h("div", { class: "tiny muted",
      text: "Deep text extraction runs locally; large archives take time." }));

  async function startIndex(deep, force = false) {
    try {
      const stateOut = await api.post("/api/library/index", { deep, force });
      toast(`${deep ? "Full-text" : "Metadata"} index started`);
      updateJob(stateOut);
      pollJob();
    } catch (err) {
      toast(err.message || "Could not start index", "error");
    }
  }

  function updateJob(j) {
    if (!j) return;
    const pct = j.total
      ? (j.done >= j.total ? 100 : Math.min(99, Math.floor((j.done / j.total) * 100)))
      : 0;
    bar.replaceChildren();
    const fill = h("span");
    fill.style.width = `${j.running ? pct : (j.finished ? 100 : 0)}%`;
    bar.appendChild(fill);
    jobBadge.textContent = j.running ? "RUNNING" : "IDLE";
    jobBadge.className = `badge ${j.running ? "green" : ""}`.trim();
    jobLine.textContent = j.running
      ? `${j.message || "working"} · ${fmt.num(j.done, 0)} / ${fmt.num(j.total, 0)} · ${j.current || ""} · ${j.errors || 0} errors`
      : `Indexer ${j.message || "idle"}${j.finished ? ` · finished ${fmt.ago(j.finished)}` : ""}`;
  }

  let pollTimer = null;
  async function pollJob() {
    clearTimeout(pollTimer);
    if (disposed) return;
    try {
      const s = await api.get("/api/library/stats");
      if (disposed) return;
      updateJob(s.job);
      if (s.job?.running) pollTimer = setTimeout(pollJob, 2500);
      else if (s.documents !== stats.documents || s.text_indexed !== stats.text_indexed) {
        toast("Library index updated");
        render(root, params);
      }
    } catch {
      pollTimer = setTimeout(pollJob, 5000);
    }
  }
  if (job.running) pollJob();

  /* --------------------------------------------------------------- search */
  const searchPanel = panel({
    title: "Archive search", icon: "search",
    sub: "TITLES · FILENAMES · FULL TEXT",
    tools: [resultMeta],
    body: h("div", { class: "col gap-10" }, searchForm, searchOut),
    cls: "library-search-panel",
  });
  mainCol.appendChild(searchPanel);
  sideCol.append(addPanel, sourcesPanel, jobPanel);

  await runSearch();

  return () => {
    disposed = true;
    clearTimeout(timer);
    clearTimeout(pollTimer);
  };
}

function statBox(label, value, foot, tone = "") {
  const box = h("div", { class: `stat ${tone}`.trim() },
    h("div", { class: "stat-label", text: label }),
    h("div", { class: "stat-value", text: value }),
    h("div", { class: "stat-foot", text: foot }));
  return box;
}

/* ------------------------------------------------------------------ reader */

async function renderDocument(root, params) {
  const docId = Number(params.doc);
  const startPage = Math.max(1, parseInt(params.page || "1", 10) || 1);
  if (!Number.isFinite(docId) || docId <= 0) {
    root.replaceChildren(pageHead({ kicker: "COMMAND // LIBRARY", title: "Document" }),
      h("div", { class: "callout danger", text: "Invalid document id." }));
    return;
  }
  root.replaceChildren(loading("LOADING DOCUMENT RECORD"));
  let doc;
  try {
    doc = await api.get(`/api/library/doc/${docId}`);
  } catch (err) {
    root.replaceChildren(pageHead({ kicker: "COMMAND // LIBRARY", title: "Document" }),
      h("div", { class: "panel" }, h("div", { class: "panel-body" },
        errorBox(err), h("div", { class: "row mt-10" }, btn("BACK TO LIBRARY", { onClick: () => { location.hash = "#/library"; } })))));
    return;
  }

  root.replaceChildren();
  const deleteFileBtn = doc.managed ? btn("DELETE FILE", {
    icon: "trash", tone: "danger", onClick: async () => {
      const ok = await confirmDialog({
        title: "Delete managed file?",
        message: `Delete “${doc.name}” from the managed library? The file is removed from disk; this cannot be undone.`,
        confirmText: "DELETE",
        danger: true,
      });
      if (!ok) return;
      try {
        await api.del(`/api/library/doc/${docId}/file`);
        toast("Managed file deleted");
        location.hash = "#/library";
      } catch (err) {
        toast(err.message || "Could not delete the file", "error");
      }
    },
  }) : null;
  root.appendChild(pageHead({
    kicker: `COMMAND // LIBRARY // ${doc.category || "UNFILED"}`,
    title: doc.name,
    desc: `${doc.rel_path || doc.path} · ${fmt.bytes(doc.size)} · ${doc.chars ? `${fmt.num(doc.chars, 0)} characters indexed` : "no extracted text"}`,
    actions: [
      btn("BACK", { icon: "chevron-left", onClick: () => { location.hash = "#/library"; } }),
      btn("DOWNLOAD", { icon: "download", onClick: () => { location.href = `/api/library/doc/${docId}/file?download=true`; } }),
      btn("OPEN RAW", { icon: "link", onClick: () => window.open(`/api/library/doc/${docId}/file`, "_blank", "noopener") }),
      ...(deleteFileBtn ? [deleteFileBtn] : []),
    ],
  }));

  const meta = panel({
    title: "Document metadata", icon: "info",
    body: h("div", { class: "grid grid-2" },
      kvLine("File", doc.name),
      kvLine("Category", doc.category || "—"),
      kvLine("Size", fmt.bytes(doc.size)),
      kvLine("Text indexed", doc.text_available ? "YES" : "NO"),
      kvLine("Source", doc.managed ? "Managed upload · deletable" : "Indexed in place · files untouched"),
      kvLine("Relative path", doc.rel_path || "—"),
      kvLine("Modified", doc.mtime ? new Date(doc.mtime * 1000).toLocaleString() : "—"),
    ),
  });

  const isPdf = /\.pdf$/i.test(doc.name || doc.path || "");
  const isTexty = /\.(txt|md|html|htm)$/i.test(doc.name || doc.path || "");

  if (isPdf) {
    const frame = h("iframe", {
      src: `/api/library/doc/${docId}/file${startPage > 1 ? `#page=${startPage}` : ""}`,
      title: doc.name || "PDF document",
      style: { width: "100%", height: "78vh", border: "1px solid var(--border)", borderRadius: "8px", background: "#fff" },
    });
    const viewerPanel = panel({
      title: "PDF viewer (browser native — search, zoom, print built in)",
      icon: "file", flush: true,
      body: frame,
    });
    const fallback = panel({
      title: "Fallback / extracted text", icon: "file",
      body: h("div", { class: "col gap-6 small" },
        h("div", { class: "muted", text: "If the embedded viewer does not load, use the buttons below." }),
        h("div", { class: "row wrap gap-6" },
          btn("OPEN IN NEW TAB", { size: "sm", icon: "link", onClick: () => window.open(`/api/library/doc/${docId}/file`, "_blank", "noopener") }),
          btn("DOWNLOAD", { size: "sm", icon: "download", onClick: () => { location.href = `/api/library/doc/${docId}/file?download=true`; } }),
          btn("CONSOLE VIEWER", { size: "sm", tone: "ghost", onClick: async () => {
            const v = await pdfViewer(docId, doc, startPage);
            viewerPanel.replaceWith(v.node);
          } }),
        ),
        doc.text_available ? h("details", { class: "small", style: { marginTop: "8px" } },
          h("summary", { style: { cursor: "pointer", color: "var(--muted)" }, text: "Show extracted text" }),
          h("pre", { style: { whiteSpace: "pre-wrap", maxHeight: "40vh", overflow: "auto", marginTop: "6px" }, text: "Loading…" })
        ) : null,
      ),
    });
    if (doc.text_available) {
      const pre = fallback.querySelector("pre");
      api.text(`/api/library/doc/${docId}/text`).then((t) => { if (pre) pre.textContent = String(t || "(empty)"); }).catch((e) => { if (pre) pre.textContent = `Could not load text: ${e.message}`; });
    }
    root.appendChild(viewerPanel);
    root.appendChild(fallback);
    root.appendChild(meta);
    return () => {};
  }

  root.appendChild(meta);
  if (isTexty && doc.text_available) {
    const pre = h("pre", { class: "markdown", style: { whiteSpace: "pre-wrap", maxHeight: "72vh", overflow: "auto" } });
    const body = panel({ title: "Document text", icon: "file", body: pre, flush: false });
    root.appendChild(body);
    try {
      const text = await api.text(`/api/library/doc/${docId}/text`);
      pre.textContent = String(text || "(empty)");
    } catch (err) {
      pre.textContent = `Could not load text: ${err.message}`;
    }
    return;
  }

  const body = panel({ title: "Preview not available", icon: "file", body: h("div", { class: "col" },
    h("div", { class: "small muted", text: "This format is not rendered in the console. The original file is still available offline." }),
    h("div", { class: "row wrap mt-10" },
      btn("DOWNLOAD ORIGINAL", { icon: "download", tone: "primary", onClick: () => { location.href = `/api/library/doc/${docId}/file?download=true`; } }),
      btn("OPEN IN BROWSER", { icon: "link", onClick: () => window.open(`/api/library/doc/${docId}/file`, "_blank", "noopener") }),
    ),
    doc.text_available ? h("div", { class: "callout mt-10 small", text: "Extracted text is available. Use the archive search to read excerpts, or download the original." }) : null,
  ) });
  root.appendChild(body);
  return null;
}

function kvLine(k, v) {
  return h("div", { class: "coord-line" }, h("span", { text: k }), h("b", { text: v }));
}

async function pdfViewer(docId, doc, startPage = 1) {
  const canvas = h("canvas");
  const stage = h("div", { class: "pdf-stage" }, h("div", { class: "pdf-loading" }, h("span", { class: "spinner" }), " LOADING PDF"));
  const pageInfo = h("span", { class: "pdf-page-info", text: "— / —" });
  const title = h("span", { class: "small truncate grow", text: doc.name || "Document" });

  const prev = btn("PREV", { size: "sm", icon: "chevron-left" });
  const next = btn("NEXT", { size: "sm", icon: "chevron-right" });
  const pageInput = input({ type: "number", min: "1", value: "1", style: { width: "58px" } });
  const zoomOut = btn("−", { size: "sm", title: "Zoom out" });
  const zoomIn = btn("+", { size: "sm", title: "Zoom in" });
  const rotLeft = btn("↺", { size: "sm", title: "Rotate left" });
  const rotRight = btn("↻", { size: "sm", title: "Rotate right" });
  const fit = btn("FIT WIDTH", { size: "sm", tone: "ghost" });
  const fitPage = btn("FIT PAGE", { size: "sm", tone: "ghost" });
  const zoomSelect = select([
    { value: "fit", label: "Fit width" },
    { value: "page", label: "Fit page" },
    { value: "75", label: "75%" },
    { value: "100", label: "100%" },
    { value: "125", label: "125%" },
    { value: "150", label: "150%" },
    { value: "200", label: "200%" },
  ], "fit");

  const fsBtn = btn("FULL SCREEN", { size: "sm", icon: "maximize", onClick: async () => { shell.classList.toggle("pdf-fs", !shell.classList.contains("pdf-fs")); } });
  const toolbar = h("div", { class: "pdf-toolbar" },
    prev, next, pageInput, pageInfo, h("span", { class: "grow" }), title,
    rotLeft, rotRight, zoomOut, zoomIn, fit, fitPage, zoomSelect,
    fsBtn,
    btn("DOWNLOAD", { size: "sm", icon: "download", onClick: () => { location.href = `/api/library/doc/${docId}/file?download=true`; } }),
  );
  const shell = h("div", { class: "pdf-viewer" }, toolbar, stage);
  const wrap = h("div", { class: "panel mt-14" }, shell);

  let pdf = null;
  let pageNum = Math.max(1, Number(startPage) || 1);
  let zoom = 1.2;
  let fitMode = true;
  let fitType = "width";
  let rotation = 0;
  let renderTask = null;
  let disposed = false;

  try {
    const lib = await loadPdfJs();
    if (disposed) return { node: wrap, cleanup: () => {} };
    const task = lib.getDocument({
      url: `/api/library/doc/${docId}/file`,
      withCredentials: true,
      disableRange: true,
      disableAutoFetch: false,
      cMapUrl: "/ui/vendor/pdfjs/cmaps/",
      cMapPacked: true,
      standardFontDataUrl: "/ui/vendor/pdfjs/standard_fonts/",
    });
    pdf = await task.promise;
    pageNum = Math.min(Math.max(1, pageNum), pdf.numPages);
    stage.replaceChildren(canvas);
    updateControls();
    await draw();
  } catch (err) {
    const msg = err?.message || String(err || "unknown error");
    const box = h("div", { class: "col gap-8" },
      h("div", { class: "callout danger", text: `Could not render PDF in the console viewer: ${msg}` }),
      h("div", { class: "small muted", text: "The file may be scanned, encrypted, or use a PDF feature this viewer cannot handle. Try opening it in a new tab or downloading it." }),
      h("div", { class: "row wrap gap-6" },
        btn("OPEN IN NEW TAB", { size: "sm", icon: "link", onClick: () => window.open(`/api/library/doc/${docId}/file`, "_blank", "noopener") }),
        btn("DOWNLOAD", { size: "sm", icon: "download", onClick: () => { location.href = `/api/library/doc/${docId}/file?download=true`; } }),
      ),
    );
    if (doc.text_available) {
      const pre = h("pre", { style: { whiteSpace: "pre-wrap", maxHeight: "50vh", overflow: "auto", marginTop: "8px" }, text: "Loading extracted text…" });
      box.appendChild(h("details", { class: "small", open: true, style: { marginTop: "8px" } },
        h("summary", { style: { cursor: "pointer", color: "var(--muted)" }, text: "Extracted text (if available)" }),
        pre,
      ));
      api.text(`/api/library/doc/${docId}/text`).then((t) => { pre.textContent = String(t || "(empty)"); }).catch((e) => { pre.textContent = `Could not load text: ${e.message}`; });
    }
    stage.replaceChildren(box);
    return { node: wrap, cleanup: () => { disposed = true; try { pdf?.destroy(); } catch {} } };
  }

  function updateControls() {
    if (!pdf) return;
    prev.disabled = pageNum <= 1;
    next.disabled = pageNum >= pdf.numPages;
    pageInput.max = String(pdf.numPages);
    pageInput.value = String(pageNum);
  }

  async function draw() {
    if (!pdf || disposed) return;
    try {
      if (renderTask) { try { renderTask.cancel(); } catch {} renderTask = null; }
      const page = await pdf.getPage(pageNum);
      const base = page.getViewport({ scale: 1, rotation });
      let scale = zoom;
      if (fitMode) {
        const width = Math.max(200, stage.clientWidth - 26);
        const height = Math.max(200, stage.clientHeight - 26);
        if (fitType === "page") scale = Math.max(0.2, Math.min(4, Math.min(width / base.width, height / base.height)));
        else scale = Math.max(0.2, Math.min(4, width / base.width));
      }
      const viewport = page.getViewport({ scale, rotation });
      const dpr = window.devicePixelRatio || 1;
      canvas.width = Math.max(1, Math.floor(viewport.width * dpr));
      canvas.height = Math.max(1, Math.floor(viewport.height * dpr));
      canvas.style.width = `${viewport.width}px`;
      canvas.style.height = `${viewport.height}px`;
      const ctx = canvas.getContext("2d");
      ctx.save();
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      renderTask = page.render({
        canvasContext: ctx,
        viewport,
        transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : null,
      });
      await renderTask.promise;
      renderTask = null;
      pageInfo.textContent = `${pageNum} / ${pdf.numPages} · ${Math.round(scale * 100)}%`;
      updateControls();
    } catch (err) {
      if (err?.name !== "RenderingCancelledException" && !disposed) {
        pageInfo.textContent = "RENDER ERROR";
        toast(err.message || "PDF render failed", "error");
      }
    }
  }

  prev.addEventListener("click", () => { if (pageNum > 1) { pageNum--; draw(); } });
  next.addEventListener("click", () => { if (pdf && pageNum < pdf.numPages) { pageNum++; draw(); } });
  pageInput.addEventListener("change", () => {
    const n = parseInt(pageInput.value, 10);
    if (pdf && Number.isFinite(n) && n >= 1 && n <= pdf.numPages) { pageNum = n; draw(); }
    else pageInput.value = String(pageNum);
  });
  zoomOut.addEventListener("click", () => { fitMode = false; zoom = Math.max(0.25, zoom * 0.82); zoomSelect.value = "custom"; draw(); });
  zoomIn.addEventListener("click", () => { fitMode = false; zoom = Math.min(5, zoom * 1.22); zoomSelect.value = "custom"; draw(); });
  rotLeft.addEventListener("click", () => { rotation = (rotation + 270) % 360; fitMode = false; draw(); });
  rotRight.addEventListener("click", () => { rotation = (rotation + 90) % 360; fitMode = false; draw(); });
  fit.addEventListener("click", () => { fitMode = true; fitType = "width"; zoomSelect.value = "fit"; draw(); });
  fitPage.addEventListener("click", () => { fitMode = true; fitType = "page"; zoomSelect.value = "page"; draw(); });
  zoomSelect.addEventListener("change", () => {
    const v = zoomSelect.value;
    if (v === "fit") { fitMode = true; fitType = "width"; draw(); return; }
    if (v === "page") { fitMode = true; fitType = "page"; draw(); return; }
    fitMode = false; zoom = (parseInt(v, 10) || 100) / 100; draw();
  });

  const keyHandler = (e) => {
    if (["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement?.tagName)) return;
    if (e.key === "ArrowLeft" || e.key === "PageUp") { if (pageNum > 1) { e.preventDefault(); pageNum--; draw(); } }
    else if (e.key === "ArrowRight" || e.key === "PageDown") { if (pdf && pageNum < pdf.numPages) { e.preventDefault(); pageNum++; draw(); } }
  };
  document.addEventListener("keydown", keyHandler);
  const onResize = () => { if (fitMode) draw(); };
  window.addEventListener("resize", onResize);

  return {
    node: wrap,
    cleanup() {
      disposed = true;
      shell.classList.remove("pdf-fs");
      document.removeEventListener("keydown", keyHandler);
      window.removeEventListener("resize", onResize);
      try { renderTask?.cancel(); } catch {}
      try { pdf?.destroy(); } catch {}
    },
  };
}
