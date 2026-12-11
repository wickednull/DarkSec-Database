"""Offline document library: scanning, text extraction and FTS5 search.

Metadata indexing is fast. Deep text indexing uses poppler's pdftotext when
available (falling back to pypdf) and runs in the background so the console
stays responsive.
"""
from __future__ import annotations

import html
import json
import os
import re
import shutil
import subprocess
import tempfile
import threading
from bisect import bisect_left
from concurrent.futures import ThreadPoolExecutor, as_completed
from difflib import SequenceMatcher
from pathlib import Path

from . import config
from .db import Database, utcnow

MAX_TEXT_CHARS = 1_200_000
MAX_PDF_PAGES = 300
EXTRACT_TIMEOUT = 45
OCR_MAX_PAGES = 12
OCR_TIMEOUT = 30
OCR_DPI = 200
MAX_UPLOAD_BYTES = 256 * 1024 * 1024

# Operator-added locations. Kept next to the database (not in the bundled
# library) so adding or removing a folder never touches the original files.
LIBRARY_LOCATIONS_PATH = config.DATA_DIR / "library_locations.json"
UPLOAD_ROOT = config.DOC_BUNDLE_DIR / "My Library"
_LOCATIONS_LOCK = threading.Lock()

_JOB_LOCK = threading.Lock()
_JOB: dict = {
    "running": False,
    "mode": None,
    "total": 0,
    "done": 0,
    "errors": 0,
    "current": "",
    "started": None,
    "finished": None,
    "message": "idle",
    "rescan": False,
    "rescan_deep": False,
}


def job_state() -> dict:
    with _JOB_LOCK:
        return dict(_JOB)


def _set_job(**kwargs) -> None:
    with _JOB_LOCK:
        _JOB.update(kwargs)


def _resolve_path(raw: object) -> Path:
    """Expand ~ and resolve relative input against the operator's home."""
    value = str(raw or "").strip()
    if not value:
        raise ValueError("Enter a folder or file path")
    path = Path(value).expanduser()
    if not path.is_absolute():
        path = Path.home() / path
    try:
        return path.resolve()
    except OSError:
        return path.absolute()


def resolve_path(raw: object) -> Path:
    """Public path resolver for API filters."""
    return _resolve_path(raw)


def _load_locations() -> list[dict]:
    try:
        data = json.loads(LIBRARY_LOCATIONS_PATH.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return []
    rows = data.get("roots") if isinstance(data, dict) else data
    out: list[dict] = []
    seen: set[str] = set()
    for row in rows or []:
        if not isinstance(row, dict):
            continue
        raw = str(row.get("path") or "").strip()
        if not raw:
            continue
        try:
            path = _resolve_path(raw)
        except (ValueError, OSError):
            continue
        key = os.path.normcase(str(path))
        if key in seen:
            continue
        seen.add(key)
        out.append({
            "path": str(path),
            "name": _safe_label(row.get("name"), path.name),
            "added": str(row.get("added") or ""),
        })
    return out


def _save_locations(rows: list[dict]) -> None:
    LIBRARY_LOCATIONS_PATH.parent.mkdir(parents=True, exist_ok=True)
    tmp = LIBRARY_LOCATIONS_PATH.with_name(LIBRARY_LOCATIONS_PATH.name + ".tmp")
    tmp.write_text(json.dumps({"roots": rows}, indent=2, ensure_ascii=False), encoding="utf-8")
    os.replace(tmp, LIBRARY_LOCATIONS_PATH)


def _safe_label(value: object, fallback: str = "Library") -> str:
    text = " ".join(str(value or "").split())[:80]
    text = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "", text).strip(" .")
    return text or fallback


def _safe_filename(value: object) -> str:
    # Use the last path element from either separator style; browsers send the
    # display name and local imports may send a POSIX or Windows path.
    base = re.split(r"[\\/]", str(value or ""))[-1]
    base = re.sub(r"[\x00-\x1f]", "", base).strip()
    if not base or base in (".", ".."):
        raise ValueError("A file name is required")
    ext = Path(base).suffix.lower()
    if ext not in config.DOC_EXTENSIONS:
        raise ValueError(
            "Unsupported document type. Add PDF, EPUB, DjVu, CBZ, HTML, Markdown or text files."
        )
    return base


def _unique_target(directory: Path, name: str) -> Path:
    stem, ext = os.path.splitext(name)
    candidate = directory / name
    index = 2
    while candidate.exists():
        candidate = directory / f"{stem} ({index}){ext}"
        index += 1
    return candidate


def _collection_dir(collection: object) -> Path:
    label = _safe_label(collection, "My Library")
    return UPLOAD_ROOT / label


def _dedupe_roots(paths: list[Path]) -> list[Path]:
    seen: set[str] = set()
    out: list[Path] = []
    for path in paths:
        try:
            if not path.exists():
                continue
            resolved = path.resolve()
        except OSError:
            continue
        key = os.path.normcase(str(resolved))
        if key in seen:
            continue
        seen.add(key)
        out.append(resolved)
    return out


def library_roots() -> list[Path]:
    """Every existing document root: uploads, original, env and custom.

    Uploads come first so files inside the managed library keep their
    collection folder as the category rather than being attributed to the
    bundle root that contains them.
    """
    candidates: list[Path] = [UPLOAD_ROOT]
    candidates.extend(config.LIBRARY_ROOTS)
    candidates.extend(config.EXTRA_LIBRARY_ROOTS)
    candidates.extend(Path(row["path"]) for row in _load_locations())
    return _dedupe_roots(candidates)


def add_location(raw_path: object, name: object = "") -> dict:
    path = _resolve_path(raw_path)
    if not path.exists():
        raise ValueError("That folder does not exist")
    if not path.is_dir():
        raise ValueError("That path is a file; import it instead of adding a folder")
    if str(path) == path.anchor and path.anchor:
        raise ValueError("Refusing to index an entire filesystem root")
    try:
        upload_root = UPLOAD_ROOT.resolve()
        inside_uploads = path == upload_root or path.is_relative_to(upload_root)
    except OSError:
        inside_uploads = False
    if inside_uploads:
        raise ValueError("That folder is managed by NIGHTWATCH uploads")
    for original in config.LIBRARY_ROOTS + config.EXTRA_LIBRARY_ROOTS:
        try:
            if original.exists() and original.resolve() == path:
                raise ValueError("That folder is already part of the built-in library")
        except OSError:
            continue
    with _LOCATIONS_LOCK:
        rows = _load_locations()
        if any(os.path.normcase(row["path"]) == os.path.normcase(str(path)) for row in rows):
            raise ValueError("That folder is already in your library list")
        row = {"path": str(path), "name": _safe_label(name, path.name), "added": utcnow()}
        rows.append(row)
        _save_locations(rows)
    return row


def remove_location(raw_path: object) -> Path:
    path = _resolve_path(raw_path)
    with _LOCATIONS_LOCK:
        rows = _load_locations()
        kept = [row for row in rows
                if os.path.normcase(row["path"]) != os.path.normcase(str(path))]
        if len(kept) == len(rows):
            raise ValueError("Only a folder you added can be removed")
        _save_locations(kept)
    return path


def _prettify_root(path: Path) -> str:
    return path.name.replace("_", " ").replace("-", " ").strip().title() or str(path)


def location_rows(db: Database) -> list[dict]:
    """List every source with its document count, for the management panel."""
    rows: list[dict] = []
    seen: set[str] = set()

    def add(path: Path, kind: str, label: str, removable: bool) -> None:
        try:
            resolved = path.expanduser().resolve(strict=False)
        except OSError:
            resolved = path.expanduser().absolute()
        key = os.path.normcase(str(resolved))
        if key in seen:
            return
        seen.add(key)
        rows.append({
            "path": str(resolved),
            "label": label,
            "kind": kind,
            "exists": resolved.exists(),
            "removable": removable,
            "documents": 0,
        })

    for row in _load_locations():
        add(Path(row["path"]), "custom", row.get("name") or _prettify_root(Path(row["path"])), True)
    add(UPLOAD_ROOT, "upload", "My files", False)
    for original in config.LIBRARY_ROOTS:
        if original == config.DOC_BUNDLE_DIR:
            add(original, "bundle", "Downloaded bundle", False)
        else:
            add(original, "original", _prettify_root(original), False)
    for extra in config.EXTRA_LIBRARY_ROOTS:
        add(extra, "env", _prettify_root(extra), False)

    # Assign each indexed document to the longest matching root. Nested roots
    # (the managed upload folder lives under the bundle folder) then report
    # their own files instead of double-counting the parent.
    keys = [(os.path.normcase(row["path"]), row) for row in rows]
    try:
        docs = db.query("SELECT path FROM library_docs")
    except Exception:
        docs = []
    for doc in docs:
        doc_path = os.path.normcase(os.path.abspath(str(doc["path"] or "")))
        if not doc_path:
            continue
        best = None
        for key, row in keys:
            prefix = key.rstrip(os.sep) + os.sep
            if doc_path == key or doc_path.startswith(prefix):
                if best is None or len(key) > len(best[0]):
                    best = (key, row)
        if best:
            best[1]["documents"] += 1
    return rows


def prepare_upload(filename: object, collection: object = "My Library") -> Path:
    name = _safe_filename(filename)
    directory = _collection_dir(collection)
    directory.mkdir(parents=True, exist_ok=True)
    return _unique_target(directory, name)


def uploaded_meta(target: Path, collection: object = "My Library") -> dict:
    label = _safe_label(collection, "My Library")
    try:
        size = target.stat().st_size
    except OSError:
        size = 0
    return {
        "ok": True,
        "kind": "file",
        "name": target.name,
        "path": str(target.resolve()),
        "collection": label,
        "size": size,
    }


def import_file(raw_path: object, collection: object = "My Library") -> dict:
    source = _resolve_path(raw_path)
    if not source.exists():
        raise ValueError("That file does not exist")
    if not source.is_file():
        raise ValueError("That path is a folder; add it as a library location")
    _safe_filename(source.name)
    try:
        if source.is_relative_to(UPLOAD_ROOT.resolve()):
            return uploaded_meta(source, collection)
    except (OSError, ValueError):
        pass
    target = prepare_upload(source.name, collection)
    shutil.copy2(source, target)
    return uploaded_meta(target, collection)


def add_path(raw_path: object, name: object = "", collection: object = "My Library") -> dict:
    path = _resolve_path(raw_path)
    if not path.exists():
        raise ValueError("That path does not exist")
    if path.is_dir():
        return {"ok": True, "kind": "folder", "location": add_location(path, name)}
    if path.is_file():
        return import_file(path, collection)
    raise ValueError("That path is neither a folder nor a file")


def _indexed_ids_under(db: Database, root: Path) -> list[int]:
    base = os.path.normcase(str(root))
    prefix = base.rstrip(os.sep) + os.sep
    ids = []
    for row in db.query("SELECT id, path FROM library_docs"):
        path = os.path.normcase(os.path.abspath(str(row["path"] or "")))
        if path == base or path.startswith(prefix):
            ids.append(int(row["id"]))
    return ids


def forget_root(db: Database, root: Path) -> int:
    """Drop a removed folder's documents from the index; never delete files."""
    ids = _indexed_ids_under(db, root)
    if not ids:
        return 0
    with db.transaction() as conn:
        for doc_id in ids:
            conn.execute("DELETE FROM library_fts WHERE rowid=?", (doc_id,))
            conn.execute("DELETE FROM library_docs WHERE id=?", (doc_id,))
    return len(ids)


def missing_documents(db: Database, root: Path | None = None) -> list[dict]:
    rows = db.query("SELECT id, name, path FROM library_docs ORDER BY name")
    base = os.path.normcase(str(root)) if root is not None else None
    prefix = (base.rstrip(os.sep) + os.sep) if base else None
    out = []
    for row in rows:
        path = str(row["path"] or "")
        if base:
            norm = os.path.normcase(os.path.abspath(path))
            if norm != base and not norm.startswith(prefix):
                continue
        try:
            if Path(path).is_file():
                continue
        except OSError:
            pass
        out.append({"id": int(row["id"]), "name": row["name"], "path": path})
    return out


def prune_missing(db: Database, root: Path | None = None) -> dict:
    """Remove index rows whose files are gone. Files on disk are untouched."""
    missing = missing_documents(db, root)
    if not missing:
        return {"removed": 0, "items": []}
    ids = [row["id"] for row in missing]
    with db.transaction() as conn:
        for doc_id in ids:
            conn.execute("DELETE FROM library_fts WHERE rowid=?", (doc_id,))
            conn.execute("DELETE FROM library_docs WHERE id=?", (doc_id,))
    return {"removed": len(ids), "items": [row["name"] for row in missing[:25]]}


def _category(path: Path, root: Path) -> str:
    rel = path.relative_to(root)
    parts = rel.parts
    if len(parts) > 1:
        return parts[0].upper().replace("_", " ")
    return root.name.upper().replace("_", " ")


# Directories that never contain documents. The maps root holds the bulk of
# the install's file count (tile caches can be hundreds of thousands of PNGs);
# walking them used to take minutes on an SD card before the server even
# listened. Only subdirectories are pruned, so a library root that is itself
# named "cache" or "tiles" still works.
SCAN_SKIP_DIRS = {
    "tiles", "tilecache", "cache", ".cache", "isos",
    ".git", ".hg", ".svn", "node_modules", "__pycache__",
    ".venv", "venv", "build", "dist", "fielddata", "recordings",
}


def scan_files() -> list[dict]:
    docs = []
    seen = set()
    maps_root = config.MAP_TILE_DIR.parent
    for root in library_roots():
        # The bundled maps tree carries vector tiles next to the tile cache;
        # only prune that name under the app's own maps root, not in a user
        # library that happens to have a "vector" folder.
        skip = SCAN_SKIP_DIRS | ({"vector"} if root == maps_root else set())
        for dirpath, dirnames, filenames in os.walk(root):
            dirnames[:] = sorted(
                d for d in dirnames if d not in skip and not d.startswith(".")
            )
            for name in filenames:
                ext = os.path.splitext(name)[1].lower()
                if ext not in config.DOC_EXTENSIONS:
                    continue
                if name.lower() in ("index.html", "index.htm"):
                    continue
                path = Path(dirpath) / name
                # The Books tree duplicates the top-level library; de-duplicate
                # by name+size but keep genuinely distinct documents.
                try:
                    stat = path.stat()
                except OSError:
                    continue
                dedupe = (name.lower(), stat.st_size)
                if dedupe in seen:
                    continue
                seen.add(dedupe)
                try:
                    rel = path.relative_to(config.RESOURCE_ROOT).as_posix()
                except ValueError:
                    rel = str(path)
                docs.append({
                    "path": str(path.resolve()),
                    "rel_path": rel,
                    "name": name,
                    "category": _category(path, root),
                    "size": stat.st_size,
                    "mtime": stat.st_mtime,
                    "ext": ext,
                })
    return docs


def _strip_html(text: str) -> str:
    text = re.sub(r"(?is)<(script|style).*?>.*?</\1>", " ", text)
    text = re.sub(r"(?s)<[^>]+>", " ", text)
    return html.unescape(text)


def extract_text(path: Path, ext: str) -> tuple[str, int | None]:
    if ext in (".txt", ".md", ".html", ".htm"):
        raw = path.read_text(encoding="utf-8", errors="ignore")[:MAX_TEXT_CHARS]
        return (_strip_html(raw) if ext in (".html", ".htm") else raw), None
    if ext == ".pdf":
        if shutil.which("pdftotext"):
            try:
                # pdftotext emits a form feed between pages. Keep it: page
                # breaks are what later become citations ("p. 42").
                proc = subprocess.run(
                    ["pdftotext", "-q", "-layout", "-f", "1", "-l", str(MAX_PDF_PAGES), str(path), "-"],
                    capture_output=True, timeout=EXTRACT_TIMEOUT, check=False,
                )
                text = proc.stdout.decode("utf-8", errors="ignore")[:MAX_TEXT_CHARS]
                if text.strip():
                    return _normalize_page_breaks(text), None
            except Exception:
                pass
        try:
            import contextlib, io
            with contextlib.redirect_stderr(io.StringIO()):
                from pypdf import PdfReader
                reader = PdfReader(str(path))
                pages = min(len(reader.pages), MAX_PDF_PAGES)
                chunks = []
                for i in range(pages):
                    try:
                        chunks.append(reader.pages[i].extract_text() or "")
                    except Exception:
                        continue
                return _normalize_page_breaks("\f".join(chunks))[:MAX_TEXT_CHARS], len(reader.pages)
        except Exception:
            return "", None
    if ext == ".djvu":
        if shutil.which("djvutxt"):
            try:
                proc = subprocess.run(
                    ["djvutxt", str(path)], capture_output=True,
                    timeout=EXTRACT_TIMEOUT, check=False,
                )
                text = proc.stdout.decode("utf-8", errors="ignore")[:MAX_TEXT_CHARS]
                if text.strip():
                    return _normalize_page_breaks(text), None
            except Exception:
                pass
        return "", None
    if ext in (".epub", ".cbz"):
        try:
            import zipfile
            chunks = []
            with zipfile.ZipFile(path) as z:
                for name in z.namelist():
                    if name.lower().endswith((".xhtml", ".html", ".htm", ".txt")):
                        chunks.append(_strip_html(z.read(name).decode("utf-8", errors="ignore")))
                    if sum(len(c) for c in chunks) > MAX_TEXT_CHARS:
                        break
            # Each archive member is a chapter/section; form feeds preserve
            # those boundaries for section citations.
            return _normalize_page_breaks("\f".join(chunks))[:MAX_TEXT_CHARS], None
        except Exception:
            return "", None
    return "", None


def _pypdf_available() -> bool:
    try:
        import importlib.util
        return importlib.util.find_spec("pypdf") is not None
    except Exception:
        return False


def extraction_tools() -> dict:
    """Report which local text-extraction engines are available."""
    pdftotext = bool(shutil.which("pdftotext"))
    pdftoppm = bool(shutil.which("pdftoppm"))
    tesseract = bool(shutil.which("tesseract"))
    return {
        "pdftotext": pdftotext,
        "pypdf": _pypdf_available(),
        "pdftoppm": pdftoppm,
        "tesseract": tesseract,
        "djvutxt": bool(shutil.which("djvutxt")),
        "ocr": bool(pdftoppm and tesseract),
    }


def ocr_available() -> bool:
    tools = extraction_tools()
    return bool(tools["ocr"])


def pdf_page_count(path: Path) -> int | None:
    """Page count for a PDF, using pypdf or pdfinfo when available."""
    try:
        import contextlib, io
        with contextlib.redirect_stderr(io.StringIO()):
            from pypdf import PdfReader
            return len(PdfReader(str(path)).pages)
    except Exception:
        pass
    if shutil.which("pdfinfo"):
        try:
            proc = subprocess.run(["pdfinfo", str(path)], capture_output=True,
                                  timeout=10, check=False)
            match = re.search(r"^Pages:\s+(\d+)", proc.stdout.decode("utf-8", errors="ignore"), re.M)
            if match:
                return int(match.group(1))
        except Exception:
            pass
    return None


def ocr_pdf(path: Path, first_page: int = 1, last_page: int | None = None,
            max_chars: int = 120_000) -> str:
    """OCR a bounded page range of a scanned PDF.

    Returns page text joined with form feeds (empty pages stay as empty
    segments so page numbers remain aligned). Never raises.
    """
    if not ocr_available() or not path.is_file():
        return ""
    try:
        first = max(1, int(first_page or 1))
    except (TypeError, ValueError):
        first = 1
    try:
        last = int(last_page) if last_page else first + OCR_MAX_PAGES - 1
    except (TypeError, ValueError):
        last = first + OCR_MAX_PAGES - 1
    last = max(first, min(last, first + OCR_MAX_PAGES - 1))
    lang = os.environ.get("DARKSEC_OCR_LANG", "eng")
    import time as _time
    deadline = _time.monotonic() + 120
    text_pages: list[str] = []
    try:
        with tempfile.TemporaryDirectory(prefix="darksec-ocr-") as tmp:
            prefix = Path(tmp) / "page"
            try:
                subprocess.run(
                    ["pdftoppm", "-q", "-r", str(OCR_DPI), "-f", str(first), "-l", str(last),
                     "-png", str(path), str(prefix)],
                    capture_output=True, timeout=120, check=False,
                )
            except Exception:
                return ""
            def page_no(p: Path) -> int:
                match = re.search(r"-(\d+)\.png$", p.name)
                return int(match.group(1)) if match else 0
            images = sorted(Path(tmp).glob("page*.png"), key=page_no)
            for image in images:
                if _time.monotonic() > deadline:
                    break
                page_text = ""
                try:
                    proc = subprocess.run(
                        ["tesseract", str(image), "stdout", "-l", lang, "--psm", "3"],
                        capture_output=True, timeout=OCR_TIMEOUT, check=False,
                    )
                    page_text = proc.stdout.decode("utf-8", errors="ignore").strip()
                except Exception:
                    page_text = ""
                text_pages.append(page_text)
                if sum(len(p) for p in text_pages) >= max_chars:
                    break
    except Exception:
        return ""
    return "\f".join(text_pages)[:max_chars]


def _extraction_note(tools: dict, suffix: str = "") -> str:
    if suffix == ".djvu" and not tools.get("djvutxt"):
        return ("DjVu text extraction needs djvulibre-bin (djvutxt). Install it "
                "and re-index the library, or open the document in the Library viewer.")
    if not tools.get("pdftotext") and not tools.get("pypdf"):
        return ("No PDF text extractor is installed. Install poppler-utils (pdftotext) "
                "or the Python pypdf package, then re-index the library.")
    if not tools.get("ocr"):
        return ("This PDF is image-only (scanned) and has no searchable text layer. "
                "Install tesseract-ocr and poppler-utils to enable OCR reads, or open "
                "the document in the Library viewer.")
    return "OCR was attempted but returned no readable text."


def _normalize_page_breaks(text: str) -> str:
    """Collapse runs of page breaks and normalise line endings."""
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    text = re.sub(r"\n*\f[\s\f]*", "\f", text)
    # A trailing breaker is a terminator, not an extra page.
    return text.rstrip("\f\n ")


def _page_offsets(text: str) -> list[int]:
    return [idx for idx, char in enumerate(text) if char == "\f"]


def page_number(text: str, offset: int) -> int:
    """1-based page/section number for a character offset."""
    if not text:
        return 1
    return bisect_left(_page_offsets(text), max(0, offset)) + 1


def page_count(text: str, fallback: int | None = None) -> int:
    breaks = text.count("\f")
    if breaks:
        return breaks + 1
    return int(fallback or 1)


def _looks_like_heading(line: str) -> bool:
    line = line.strip().strip("#").strip()
    if not (3 <= len(line) <= 90):
        return False
    if line.endswith((".", ",", ";", ":")) and not line.isupper():
        return False
    letters = sum(ch.isalpha() for ch in line)
    if letters < 3 or letters < len(line) * 0.35:
        return False
    if line.isupper():
        return True
    if re.match(r"^(chapter|section|part|appendix|unit|lesson)\b", line, flags=re.I):
        return True
    if re.match(r"^(\d+(\.\d+)*|[IVXLC]+)[.)]?\s+\S", line):
        return True
    return False


def section_for_offset(text: str, offset: int) -> str:
    """Nearest preceding heading line, if one is close enough to be useful."""
    start = max(0, offset - 6000)
    block = text[start:offset]
    for line in reversed(block.splitlines()):
        if _looks_like_heading(line):
            return " ".join(line.strip().strip("#").split())[:120]
    return ""


def _upsert_meta(db: Database, doc: dict, force: bool = False) -> tuple[int, bool]:
    """Insert/update metadata. Returns (row id, needs_text_extraction).

    The same library can be opened from different mount points (a USB stick is
    ``/media/...`` on Linux but ``E:\\...`` on Windows). Rows are therefore
    matched by ``rel_path`` when the absolute path no longer exists, so carrying
    the data folder between machines updates the index instead of duplicating it.

    Unchanged documents cause no writes at all. Rewriting every FTS row on each
    launch made an SD-card install re-tokenize the whole library for minutes.
    """
    # Never pull the text blob here; unchanged docs only need a few columns.
    cols = "id,path,name,category,rel_path,size,mtime,chars,text_ts"
    row = db.one(f"SELECT {cols} FROM library_docs WHERE path=?", (doc["path"],))
    if row is None and doc.get("rel_path"):
        row = db.one(f"SELECT {cols} FROM library_docs WHERE rel_path=?", (doc["rel_path"],))
    if row:
        attempted = bool(row["text_ts"])
        same = (int(row["size"] or 0) == int(doc["size"])
                and abs(float(row["mtime"] or 0) - doc["mtime"]) < 1)
        fields = {
            "path": doc["path"], "name": doc["name"], "category": doc["category"],
            "rel_path": doc["rel_path"], "size": doc["size"], "mtime": doc["mtime"],
        }
        if not same or force:
            fields.update({"text": "", "chars": 0, "text_ts": None})
            db.update("library_docs", row["id"], fields)
            db.fts_upsert(row["id"], doc["name"], doc["rel_path"], doc["category"], "")
            return row["id"], True
        meta_changed = (
            str(row["path"]) != str(doc["path"])
            or str(row["name"]) != str(doc["name"])
            or str(row["category"]) != str(doc["category"])
            or str(row["rel_path"] or "") != str(doc["rel_path"] or "")
        )
        if meta_changed:
            # Same file, renamed/moved: update the searchable labels without
            # re-reading or re-tokenizing the extracted text.
            db.update("library_docs", row["id"], fields)
            db.fts_update_meta(row["id"], doc["name"], doc["rel_path"], doc["category"])
        # An empty text_ts means extraction has not been attempted yet. Once a
        # scanned/image-only PDF has been tried, do not re-run it on every
        # startup; a size/mtime change or FORCE RE-EXTRACT will retry it.
        needs_text = int(row["chars"] or 0) == 0 and not attempted
        return row["id"], needs_text
    new_id = db.insert("library_docs", {
        "path": doc["path"], "name": doc["name"], "category": doc["category"],
        "rel_path": doc["rel_path"], "size": doc["size"], "mtime": doc["mtime"],
        "text": "", "chars": 0, "indexed_ts": utcnow(),
    })
    db.fts_upsert(new_id, doc["name"], doc["rel_path"], doc["category"], "")
    return new_id, True


def _index_worker(db: Database, docs: list[dict], deep: bool, force: bool) -> None:
    errors = 0
    done = 0
    cores = os.cpu_count() or 2
    # Keep a low-power field device (Pi CM4 and similar) responsive while the
    # index runs: one extractor process is enough, and the metadata pass does
    # not need to saturate the machine either.
    workers = (1 if cores <= 4 else 2) if deep else max(1, min(4, cores // 2))
    try:
        with ThreadPoolExecutor(max_workers=workers) as pool:
            future_map = {}
            for doc in docs:
                future = pool.submit(_upsert_meta, db, doc, force)
                future_map[future] = doc
            metadata = []
            for future in as_completed(future_map):
                try:
                    doc_id, needs_text = future.result()
                    metadata.append((doc_id, future_map[future], needs_text))
                except Exception as exc:
                    errors += 1
                    _set_job(errors=errors, message=f"metadata error: {exc}")
                done += 1
                _set_job(done=done, total=len(docs), message="metadata pass")
            if not deep:
                return

            _set_job(done=0, total=len(metadata), message="text extraction")
            done = 0
            for doc_id, doc, needs_text in metadata:
                if not needs_text:
                    done += 1
                    _set_job(done=done)
                    continue
                _set_job(current=doc["name"])
                try:
                    text, pages = extract_text(Path(doc["path"]), doc["ext"])
                    update = {"text": text, "chars": len(text), "text_ts": utcnow()}
                    if pages is not None:
                        update["pages"] = pages
                    db.update("library_docs", doc_id, update)
                    db.fts_upsert(doc_id, doc["name"], doc["rel_path"], doc["category"], text)
                except Exception:
                    errors += 1
                done += 1
                _set_job(done=done, errors=errors)
    finally:
        # Repair a drifted FTS table once the writers are done. Opening the
        # database no longer does this, so an interrupted run or a legacy table
        # is fixed here instead of on the next startup.
        try:
            if db._fts_needs_rebuild():
                db.rebuild_fts()
        except Exception:
            pass
        _set_job(running=False, finished=utcnow(), current="",
                 message="complete" if not errors else f"complete with {errors} errors")


def _index_job(deep: bool, force: bool) -> None:
    """Scan then index entirely off the startup path."""
    completed = False
    try:
        docs = scan_files()
        _set_job(total=len(docs), message="metadata pass")
        db = Database()
        try:
            _index_worker(db, docs, deep, force)
            completed = True
        finally:
            db.close()
    except Exception as exc:
        _set_job(running=False, finished=utcnow(), current="",
                 message=f"scan failed: {exc}")
    if not completed:
        return
    # A folder or file may have been added while the deep pass was running.
    # Start one fresh pass after the worker has marked the job finished.
    with _JOB_LOCK:
        rescan = bool(_JOB.get("rescan"))
        rescan_deep = bool(_JOB.get("rescan_deep"))
        _JOB["rescan"] = False
        _JOB["rescan_deep"] = False
    if rescan:
        start_index(deep=deep or rescan_deep, force=False)


def start_index(deep: bool = True, force: bool = False) -> dict:
    with _JOB_LOCK:
        if _JOB["running"]:
            _JOB["rescan"] = True
            if deep:
                _JOB["rescan_deep"] = True
            return dict(_JOB)
        _JOB.update(running=True, mode="deep" if deep else "metadata", total=0,
                    done=0, errors=0, current="", started=utcnow(),
                    finished=None, message="scanning", rescan=False,
                    rescan_deep=False)
    thread = threading.Thread(target=_index_job, args=(deep, force),
                              name="darksec-library-index", daemon=True)
    thread.start()
    return job_state()


def metadata_count(db: Database) -> int:
    row = db.one("SELECT count(*) c FROM library_docs")
    return int(row["c"]) if row else 0


def text_count(db: Database) -> int:
    row = db.one("SELECT count(*) c FROM library_docs WHERE chars > 0")
    return int(row["c"]) if row else 0


def categories(db: Database) -> list[dict]:
    rows = db.query(
        "SELECT category, count(*) c, sum(chars) chars FROM library_docs GROUP BY category ORDER BY category"
    )
    return [{"category": r["category"], "count": r["c"], "chars": r["chars"] or 0} for r in rows]


def _fts_query(q: str) -> str:
    tokens = re.findall(r"[\w]+", q, flags=re.UNICODE)
    tokens = [t for t in tokens if len(t) >= 1][:20]
    return " AND ".join(f'"{t}"*' for t in tokens)


def search(db: Database, q: str, category: str | None = None, limit: int = 40) -> list[dict]:
    q = (q or "").strip()
    if not q:
        rows = db.query(
            "SELECT id,name,rel_path,category,size,chars,text_ts FROM library_docs "
            + ("WHERE category=? " if category else "")
            + "ORDER BY text_ts DESC, name LIMIT ?",
            ([category] if category else []) + [limit],
        )
        return [dict(r) | {"snippet": ""} for r in rows]
    match = _fts_query(q)
    if not match:
        return []
    sql = (
        "SELECT d.id, d.name, d.rel_path, d.category, d.size, d.chars, d.text_ts, "
        "snippet(library_fts, 3, '[[[', ']]]', ' … ', 24) AS snip, "
        "bm25(library_fts, 8.0, 4.0, 2.0, 1.0) AS score "
        "FROM library_fts JOIN library_docs d ON d.id = library_fts.rowid "
        "WHERE library_fts MATCH ? "
    )
    params: list = [match]
    if category:
        sql += "AND d.category = ? "
        params.append(category)
    sql += "ORDER BY score LIMIT ?"
    params.append(limit)
    try:
        rows = db.query(sql, params)
    except Exception:
        # Fall back to LIKE if the FTS syntax is rejected.
        like = f"%{q}%"
        rows = db.query(
            "SELECT id,name,rel_path,category,size,chars,text_ts,'' snip,0 score FROM library_docs "
            "WHERE name LIKE ? OR text LIKE ? ORDER BY name LIMIT ?",
            (like, like, limit),
        )
    out = []
    for r in rows:
        d = dict(r)
        d.pop("score", None)
        d["snippet"] = d.get("snip") or ""
        d.pop("snip", None)
        out.append(d)
    return out


def _norm_title(value: str) -> str:
    """Lowercase and strip punctuation/extensions for fuzzy title matching."""
    text = re.sub(r"\.(pdf|epub|cbz|txt|md|html?|docx?|djvu)$", "",
                  str(value or "").strip(), flags=re.I)
    text = text.lower().replace("&", " and ")
    return " ".join(re.findall(r"[a-z0-9]+", text))


def find_document(db: Database, query: str, limit: int = 6) -> list[dict]:
    """Find documents by title, tolerating misspellings and partial names.

    FTS keyword search fails on names like "GRIZZLEY WOOD LATHE MANUAL" when
    the operator types "Grizzly" or on "BEGINEERS" when they type "Beginners".
    This scores normalized titles with token overlap and edit similarity.
    """
    q = _norm_title(query)
    if not q:
        return []
    q_set = set(q.split())
    out = []
    for row in db.query(
        "SELECT id,name,rel_path,category,size,chars,text_ts FROM library_docs"
    ):
        name = _norm_title(row["name"])
        if not name:
            continue
        n_set = set(name.split())
        exact = q == name
        contains = q in name or (len(name) >= 4 and name in q)
        overlap = len(q_set & n_set) / max(1, len(q_set))
        ratio = SequenceMatcher(None, q, name).ratio()
        hits = 0
        for token in q_set:
            if token in n_set or any(
                SequenceMatcher(None, token, nt).ratio() >= 0.82 for nt in n_set
            ):
                hits += 1
        token_ratio = hits / max(1, len(q_set))
        score = 1.0 if exact else 0.94 if contains else max(
            ratio * 0.82, overlap * 0.8, token_ratio * 0.92
        )
        if score < 0.34:
            continue
        out.append({
            "id": row["id"],
            "name": row["name"],
            "category": row["category"],
            "rel_path": row["rel_path"],
            "size": row["size"],
            "chars": row["chars"],
            "text_ts": row["text_ts"],
            "score": round(score, 3),
        })
    out.sort(key=lambda item: (-item["score"], item["name"]))
    return out[:limit]


def document_excerpt(db: Database, doc_id: int, query: str = "",
                     max_chars: int = 6000, page: int | None = None,
                     span: int = 1) -> dict:
    """Return extracted text, optionally focused around query terms.

    Text keeps the page breaks written by ``extract_text`` (form feeds), so
    excerpts can report the page or section they came from. ``page`` reads a
    specific 1-based page instead of searching.
    """
    try:
        budget = max(500, min(int(max_chars or 6000), 20_000))
    except (TypeError, ValueError):
        budget = 6000
    row = db.one(
        "SELECT id,name,rel_path,path,category,chars,pages,text FROM library_docs WHERE id=?",
        (doc_id,),
    )
    if not row:
        raise ValueError("Document not found")
    text = str(row["text"] or "")
    candidate = str(row["rel_path"] or row["path"] or "").strip()
    suffix = Path(candidate).suffix.lower()
    doc_path: Path | None = None
    if candidate:
        try:
            doc_path = resolve_doc(candidate)
        except Exception:
            doc_path = None
        if doc_path is None:
            raw = Path(str(row["path"] or ""))
            if raw.is_file():
                doc_path = raw
    ocr_used = False
    if not text.strip() and doc_path and doc_path.is_file():
        text = extract_text(doc_path, doc_path.suffix.lower())[0]
        if not text.strip() and doc_path.suffix.lower() == ".pdf":
            try:
                if ocr_available():
                    if page not in (None, "", 0):
                        try:
                            first_page = max(1, int(page))
                        except (TypeError, ValueError):
                            first_page = 1
                        try:
                            page_span = max(1, min(int(span or 1), 20))
                        except (TypeError, ValueError):
                            page_span = 1
                        last_page = first_page + page_span - 1
                    else:
                        first_page, last_page = 1, OCR_MAX_PAGES
                    ocr_text = ocr_pdf(doc_path, first_page, last_page)
                    if ocr_text.strip():
                        # Keep page offsets aligned when OCR starts after page 1.
                        text = ("\f" * (first_page - 1)) + ocr_text
                        ocr_used = True
                        try:
                            actual = pdf_page_count(doc_path)
                            update = {"text": text, "chars": len(text), "text_ts": utcnow()}
                            if actual:
                                update["pages"] = actual
                            db.update("library_docs", doc_id, update)
                            db.fts_upsert(doc_id, row["name"],
                                          str(row["rel_path"] or row["path"] or ""),
                                          str(row["category"] or ""), text)
                        except Exception:
                            pass
            except Exception:
                pass
    text = re.sub(r"[ \t]+", " ", text)
    text = re.sub(r"\n{3,}", "\n\n", text).strip()

    def decorate(result: dict) -> dict:
        result["ocr"] = ocr_used
        if ocr_used:
            result["citation"] = (result.get("citation") or "") + " (OCR)"
            result["note"] = ("Text extracted by OCR from a scanned PDF; verify numbers, "
                              "doses and procedures before relying on it.")
        return result

    if not text:
        tools = extraction_tools()
        return decorate({"text": "", "chars": 0, "truncated": False, "focus": False,
                         "pages": [], "page_count": 0, "sections": [], "unit": "page",
                         "note": _extraction_note(tools, suffix), "extraction_tools": tools})

    unit = "section" if suffix in (".epub", ".cbz") else "page"
    breaks = _page_offsets(text)
    total_pages = page_count(text, row["pages"])
    try:
        declared_pages = int(row["pages"] or 0)
    except (TypeError, ValueError):
        declared_pages = 0
    if declared_pages and declared_pages > total_pages:
        total_pages = declared_pages
    if ocr_used and doc_path is not None:
        actual_pages = pdf_page_count(doc_path)
        if actual_pages and actual_pages > total_pages:
            total_pages = actual_pages
    available = bool(breaks) or total_pages <= 1

    def page_at(offset: int) -> int:
        return bisect_left(breaks, max(0, offset)) + 1

    def clean(piece: str) -> str:
        return re.sub(r"\n*\f[\s\f]*", "\n\n", piece).strip()

    # Explicit page/section request: slice between breaks.
    if page not in (None, "", 0):
        try:
            first = max(1, int(page))
            count = max(1, min(int(span or 1), 20))
        except (TypeError, ValueError):
            raise ValueError("page and span must be numbers")
        known_pages = (text.count("\f") + 1) if text else 0
        if (first > known_pages and doc_path is not None
                and doc_path.suffix.lower() == ".pdf" and ocr_available()):
            try:
                extra = ocr_pdf(doc_path, first, first + count - 1)
            except Exception:
                extra = ""
            if extra.strip():
                ocr_used = True
                last = first + count - 1
                body = clean(extra)[:budget]
                actual = pdf_page_count(doc_path) or total_pages
                return decorate({"text": body, "chars": len(body),
                                 "truncated": len(body) >= budget, "focus": False,
                                 "pages": [first, last], "page_count": max(actual, last),
                                 "sections": [], "unit": unit,
                                 "citation": _citation(row["name"], unit, first, last)})
        if not available:
            raise ValueError(
                f"This document has no {unit} breaks in its index; re-index it to enable citations."
            )
        if first > total_pages:
            raise ValueError(f"{unit.title()} {first} is outside this document ({total_pages} {unit}s).")
        start = 0 if first == 1 else breaks[first - 2] + 1
        last = min(total_pages, first + count - 1)
        end = len(text) if last >= total_pages else breaks[last - 1]
        body = clean(text[start:end])[:budget]
        heading = section_for_offset(text, start)
        return decorate({"text": body, "chars": len(body), "truncated": len(body) >= budget,
                         "focus": False, "pages": [first, last], "page_count": total_pages,
                         "sections": [heading] if heading else [], "unit": unit,
                         "citation": _citation(row["name"], unit, first, last)})

    q = str(query or "").strip()
    if q:
        tokens = [t for t in re.findall(r"[\w]+", q, flags=re.UNICODE) if len(t) >= 3][:6]
        windows: list[tuple[int, int]] = []
        lower = text.lower()
        for token in tokens:
            start = 0
            while len(windows) < 12:
                idx = lower.find(token.lower(), start)
                if idx < 0:
                    break
                windows.append((max(0, idx - 350), min(len(text), idx + 650)))
                start = idx + len(token)
            if len(windows) >= 12:
                break
        if windows:
            merged: list[tuple[int, int]] = []
            for start, end in sorted(windows):
                if merged and start <= merged[-1][1]:
                    merged[-1] = (merged[-1][0], max(merged[-1][1], end))
                else:
                    merged.append((start, end))
            parts = []
            used = 0
            page_refs: list[int] = []
            sections: list[str] = []
            for start, end in merged:
                match_at = None
                for token in tokens:
                    idx = lower.find(token.lower(), start, end)
                    if idx >= 0 and (match_at is None or idx < match_at):
                        match_at = idx
                anchor = match_at if match_at is not None else start
                piece = text[start:end]
                if used + len(piece) > budget:
                    piece = piece[:max(0, budget - used)]
                piece = clean(piece)
                if not piece:
                    continue
                parts.append(("…" if start > 0 else "") + piece
                             + ("…" if end < len(text) else ""))
                page_refs.append(page_at(anchor))
                heading = section_for_offset(text, anchor)
                if heading and heading not in sections:
                    sections.append(heading)
                used += len(piece)
                if used >= budget:
                    break
            excerpt = "\n\n".join(parts)
            pages = ([min(page_refs), max(page_refs)] if page_refs and breaks else [])
            return decorate({"text": excerpt, "chars": len(text),
                             "truncated": used < len(text), "focus": True,
                             "pages": pages, "page_numbers": page_refs,
                             "page_count": total_pages, "sections": sections[:6], "unit": unit,
                             "citation": _citation(row["name"], unit, pages[0] if pages else None,
                                                   pages[1] if pages and len(pages) > 1 else None)})

    start_offset = len(text) - len(text.lstrip("\f\n "))
    excerpt = clean(text[start_offset:start_offset + budget])
    pages = ([page_at(start_offset), page_at(start_offset + budget)] if breaks else [])
    heading = section_for_offset(text, start_offset)
    return decorate({"text": excerpt, "chars": len(text),
                     "truncated": len(excerpt) < len(text), "focus": False,
                     "pages": pages, "page_count": total_pages,
                     "sections": [heading] if heading else [], "unit": unit,
                     "citation": _citation(row["name"], unit, pages[0] if pages else None,
                                           pages[1] if pages and len(pages) > 1 else None)})


def _citation(name: str, unit: str, first=None, last=None) -> str:
    short = str(name or "Document")
    if not first:
        return short
    span = f"{first}–{last}" if last and last != first else str(first)
    return f"{short} — {unit} {span}"


def page_for_query(text: str, query: str) -> int | None:
    """Approximate page number of the first query token in a document."""
    if not text or "\f" not in text:
        return None
    tokens = [t for t in re.findall(r"[\w]+", query or "", flags=re.UNICODE) if len(t) >= 3][:3]
    lower = text.lower()
    for token in tokens:
        idx = lower.find(token.lower())
        if idx >= 0:
            return page_number(text, idx)
    return None


def resolve_doc(rel_path: str) -> Path | None:
    """Resolve a doc path safely inside a configured library root."""
    candidate = Path(rel_path)
    if candidate.is_absolute():
        candidate = candidate.resolve()
    else:
        candidate = (config.RESOURCE_ROOT / rel_path).resolve()
    for root in library_roots():
        try:
            root_res = root.resolve()
            if candidate.is_relative_to(root_res) and candidate.is_file():
                return candidate
        except ValueError:
            continue
    return None


def is_managed_path(path: Path) -> bool:
    """True only for files inside the upload root NightWatch owns."""
    try:
        return path.expanduser().resolve().is_relative_to(UPLOAD_ROOT.resolve())
    except (OSError, ValueError):
        return False


def delete_document(db: Database, doc_id: int) -> dict:
    """Delete a managed upload and its index row. Never touches other roots."""
    row = db.one("SELECT id, name, path, rel_path FROM library_docs WHERE id=?", (doc_id,))
    if not row:
        raise ValueError("Document not found")
    raw = str(row["rel_path"] or row["path"] or "")
    path = resolve_doc(raw) if raw else None
    if path is None:
        path = Path(str(row["path"] or ""))
    if not is_managed_path(path):
        raise ValueError("Only files in the managed upload library can be deleted")
    if path.is_file():
        path.unlink()
    with db.transaction() as conn:
        conn.execute("DELETE FROM library_fts WHERE rowid=?", (doc_id,))
        conn.execute("DELETE FROM library_docs WHERE id=?", (doc_id,))
    try:
        root = UPLOAD_ROOT.resolve()
        parent = path.parent.resolve()
        while parent != root and parent.is_relative_to(root) and not any(parent.iterdir()):
            parent.rmdir()
            parent = parent.parent
    except OSError:
        pass
    return {"ok": True, "name": row["name"]}


def stats(db: Database) -> dict:
    total = metadata_count(db)
    deep = text_count(db)
    row = db.one("SELECT sum(chars) chars FROM library_docs")
    db_size = Path(db.path).stat().st_size if Path(db.path).exists() else 0
    return {"documents": total, "text_indexed": deep, "chars": int(row["chars"] or 0),
            "db_bytes": db_size, "job": job_state(), "categories": categories(db),
            "extractors": extraction_tools()}
