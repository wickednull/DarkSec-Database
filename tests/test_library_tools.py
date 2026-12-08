"""Document-library extraction and OCR fallbacks."""
from __future__ import annotations

import threading
import time
from pathlib import Path

from darksec import assistant, library, server
from darksec.db import Database


def _make_doc(db: Database, path: Path, name: str = "SCAN.pdf") -> int:
    return db.insert("library_docs", {
        "path": str(path), "name": name, "category": "MANUALS",
        "rel_path": str(path), "size": path.stat().st_size, "mtime": path.stat().st_mtime,
        "pages": None, "chars": 0, "text": "", "text_ts": None,
    })


def test_scan_files_prunes_tile_and_cache_trees(tmp_path, monkeypatch):
    """Tile caches are not documents and must never be walked for indexing.

    The maps root contains the bulk of the install's files; walking it used to
    delay the HTTP listener by minutes on an SD card.
    """
    root = tmp_path / "library"
    (root / "keep").mkdir(parents=True)
    (root / "keep" / "manual.pdf").write_bytes(b"%PDF-1.4 placeholder")
    (root / "notes.txt").write_text("field notes")
    for heavy in ("tiles/1/2/3.png", "cache/x/y.png", "vector/world.pmtiles"):
        path = root / heavy
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"x")
    # Even a document-looking file inside a tile tree is not a library doc.
    (root / "tiles" / "hidden.pdf").write_bytes(b"%PDF-1.4")
    monkeypatch.setattr(library, "library_roots", lambda: [root])

    names = {doc["name"] for doc in library.scan_files()}
    assert names == {"manual.pdf", "notes.txt"}


def test_start_index_scans_in_background(monkeypatch):
    reached = threading.Event()
    release = threading.Event()
    finished = threading.Event()

    def fake_scan():
        reached.set()
        release.wait(5)
        return []

    class DummyDb:
        def close(self):
            pass

    def fake_index_worker(db, docs, deep, force):
        library._set_job(running=False, finished=library.utcnow(), message="complete")
        finished.set()

    monkeypatch.setattr(library, "scan_files", fake_scan)
    monkeypatch.setattr(library, "Database", lambda *a, **k: DummyDb())
    monkeypatch.setattr(library, "_index_worker", fake_index_worker)
    library._set_job(running=False)
    try:
        started = time.monotonic()
        state = library.start_index(deep=False)
        elapsed = time.monotonic() - started
        assert state["running"] is True
        assert state["total"] == 0
        assert elapsed < 0.5, "start_index must not wait for the filesystem scan"
        assert reached.wait(2)
        release.set()
        assert finished.wait(3)
    finally:
        release.set()
        library._set_job(running=False, message="idle")


def _doc_for(path: Path, rel: str | None = None) -> dict:
    stat = path.stat()
    return {"path": str(path), "rel_path": rel or path.name, "name": path.name,
            "category": "MANUALS", "size": stat.st_size, "mtime": stat.st_mtime,
            "ext": path.suffix.lower()}


def test_upsert_meta_skips_unchanged_documents(tmp_path):
    """An unchanged document must not rewrite its FTS row on every launch."""
    db = Database(str(tmp_path / "index.db"))
    try:
        pdf = tmp_path / "book.pdf"
        pdf.write_bytes(b"%PDF-1.4" + b"x" * 100)
        doc = _doc_for(pdf)
        doc_id, needs = library._upsert_meta(db, doc)
        assert needs is True
        db.update("library_docs", doc_id,
                  {"text": "indexed body", "chars": 12, "text_ts": library.utcnow()})
        db.fts_upsert(doc_id, doc["name"], doc["rel_path"], doc["category"], "indexed body")

        writes: list[str] = []
        real_update = db.update
        real_upsert = db.fts_upsert
        real_meta = db.fts_update_meta
        db.update = lambda *a, **k: writes.append("update") or real_update(*a, **k)
        db.fts_upsert = lambda *a, **k: writes.append("fts_upsert") or real_upsert(*a, **k)
        db.fts_update_meta = lambda *a, **k: writes.append("fts_meta") or real_meta(*a, **k)

        same_id, needs_again = library._upsert_meta(db, doc)
        assert same_id == doc_id
        assert needs_again is False
        assert writes == []
    finally:
        db.close()


def test_upsert_meta_reindexes_changed_documents(tmp_path):
    db = Database(str(tmp_path / "index.db"))
    try:
        pdf = tmp_path / "book.pdf"
        pdf.write_bytes(b"%PDF-1.4" + b"x" * 100)
        doc = _doc_for(pdf)
        doc_id, _ = library._upsert_meta(db, doc)
        db.update("library_docs", doc_id,
                  {"text": "indexed body", "chars": 12, "text_ts": library.utcnow()})
        db.fts_upsert(doc_id, doc["name"], doc["rel_path"], doc["category"], "indexed body")

        changed = dict(doc, mtime=doc["mtime"] + 5)
        _, needs = library._upsert_meta(db, changed)
        assert needs is True
        row = db.one("SELECT chars,text_ts FROM library_docs WHERE id=?", (doc_id,))
        assert row["chars"] == 0 and row["text_ts"] is None
        fts = db.one("SELECT text FROM library_fts WHERE rowid=?", (doc_id,))
        assert fts["text"] == ""
    finally:
        db.close()


def test_database_open_does_not_rebuild_fts(tmp_path):
    """A drifted index is flagged for background repair, not rebuilt on open."""
    path = tmp_path / "repair.db"
    db = Database(str(path))
    try:
        db.execute("INSERT INTO library_docs(path,name,category) VALUES('p','n','C')")
    finally:
        db.close()
    reopened = Database(str(path))
    try:
        assert reopened.fts_needs_rebuild is True
        assert reopened.one("SELECT count(*) c FROM library_fts")["c"] == 0
        reopened.rebuild_fts()
        assert reopened.one("SELECT count(*) c FROM library_fts")["c"] == 1
        repaired = Database(str(path))
        try:
            assert repaired.fts_needs_rebuild is False
        finally:
            repaired.close()
    finally:
        reopened.close()


def test_extraction_tools_reports_expected_keys():
    tools = library.extraction_tools()
    for key in ("pdftotext", "pypdf", "pdftoppm", "tesseract", "djvutxt", "ocr"):
        assert key in tools
        assert isinstance(tools[key], bool)


def test_missing_ocr_is_reported_clearly(tmp_path, monkeypatch):
    db = Database(str(tmp_path / "darksec.db"))
    pdf = tmp_path / "scan.pdf"
    pdf.write_bytes(b"%PDF-1.4 placeholder")
    doc_id = _make_doc(db, pdf)

    monkeypatch.setattr(library, "extract_text", lambda path, ext: ("", None))
    monkeypatch.setattr(library, "ocr_available", lambda: False)
    monkeypatch.setattr(library, "extraction_tools", lambda: {
        "pdftotext": True, "pypdf": True, "pdftoppm": False,
        "tesseract": False, "djvutxt": True, "ocr": False,
    })
    result = library.document_excerpt(db, doc_id, query="water", max_chars=500)

    assert result["text"] == ""
    assert "tesseract" in result["note"].lower()


def test_scanned_pdf_ocr_is_cached(tmp_path, monkeypatch):
    db = Database(str(tmp_path / "darksec.db"))
    pdf = tmp_path / "scan.pdf"
    pdf.write_bytes(b"%PDF-1.4 placeholder")
    doc_id = _make_doc(db, pdf)

    calls = {"n": 0}

    def fake_ocr(path, first_page=1, last_page=None, max_chars=120_000):
        calls["n"] += 1
        return "Scanned page about water treatment\fSecond page about filtration"

    monkeypatch.setattr(library, "extract_text", lambda path, ext: ("", None))
    monkeypatch.setattr(library, "ocr_available", lambda: True)
    monkeypatch.setattr(library, "ocr_pdf", fake_ocr)
    monkeypatch.setattr(library, "pdf_page_count", lambda path: 2)

    result = library.document_excerpt(db, doc_id, query="water", max_chars=800)
    assert result["ocr"] is True
    assert "water treatment" in result["text"]
    assert calls["n"] == 1

    row = db.one("SELECT text, chars, pages FROM library_docs WHERE id=?", (doc_id,))
    assert "water treatment" in row["text"]
    assert row["chars"] > 0
    assert row["pages"] == 2

    # The second read must use the cached text, not OCR again.
    monkeypatch.setattr(library, "ocr_pdf", lambda *args, **kwargs: (_ for _ in ()).throw(
        AssertionError("OCR should not run when text is already cached")))
    cached = library.document_excerpt(db, doc_id, query="water", max_chars=800)
    assert cached["ocr"] is False
    assert "water treatment" in cached["text"]


def test_ai_search_library_handles_sqlite_rows(tmp_path):
    db = Database(str(tmp_path / "darksec.db"))
    pdf = tmp_path / "scan.pdf"
    pdf.write_bytes(b"%PDF-1.4 placeholder")
    doc_id = _make_doc(db, pdf, name="WATER TREATMENT SCAN.pdf")
    text = "Water treatment and filtration notes"
    db.update("library_docs", doc_id, {"text": text, "chars": len(text)})
    db.fts_upsert(doc_id, "WATER TREATMENT SCAN.pdf", str(pdf), "MANUALS", text)

    out = server.ai_search_library(db, "water treatment")

    assert out["ok"] is True
    hit = next(item for item in out["results"] if item["id"] == doc_id)
    assert hit["indexed"] is True
    assert hit["snippet"]


def test_ai_search_library_flags_unindexed_documents(tmp_path):
    db = Database(str(tmp_path / "darksec.db"))
    pdf = tmp_path / "scan.pdf"
    pdf.write_bytes(b"%PDF-1.4 placeholder")
    doc_id = _make_doc(db, pdf, name="SCANNED WATER MANUAL.pdf")
    db.fts_upsert(doc_id, "SCANNED WATER MANUAL.pdf", str(pdf), "MANUALS", "")

    out = server.ai_search_library(db, "scanned")

    assert out["ok"] is True
    hit = next(item for item in out["results"] if item["id"] == doc_id)
    assert hit["indexed"] is False
    assert "get_library_document" in hit["note"]


def test_library_context_handles_rows_without_text(tmp_path, monkeypatch):
    db = Database(str(tmp_path / "darksec.db"))
    pdf = tmp_path / "scan.pdf"
    pdf.write_bytes(b"%PDF-1.4 placeholder")
    doc_id = _make_doc(db, pdf, name="SCANNED MANUAL.pdf")

    monkeypatch.setattr(assistant._library, "search", lambda *args, **kwargs: [{
        "id": doc_id, "name": "SCANNED MANUAL.pdf", "category": "MANUALS",
        "snippet": "",
    }])
    monkeypatch.setattr(assistant, "_quick_extract", lambda *args, **kwargs: "")

    context = assistant._library_context(db, "read the scanned pdf about water")

    assert "SCANNED MANUAL.pdf" in context
    assert "get_library_document" in context


def test_index_reuses_row_when_usb_mount_path_changes(tmp_path):
    """A portable data folder must not duplicate the index on every machine."""
    db = Database(str(tmp_path / "darksec.db"))
    doc = {
        "path": "/media/one/3A1D/DarkSec/app/manuals/water.pdf",
        "rel_path": "manuals/water.pdf",
        "name": "water.pdf",
        "category": "MANUALS",
        "size": 1234,
        "mtime": 1_700_000_000.0,
        "ext": ".pdf",
    }
    doc_id, _ = library._upsert_meta(db, doc)
    moved = dict(doc, path="E:/DarkSec/app/manuals/water.pdf")
    moved_id, _ = library._upsert_meta(db, moved)

    assert moved_id == doc_id
    assert db.one("SELECT count(*) AS n FROM library_docs")["n"] == 1
    assert db.one("SELECT path FROM library_docs WHERE id=?", (doc_id,))["path"] == moved["path"]
