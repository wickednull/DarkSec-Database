"""Local Ollama-backed survival assistant.

Talks only to a configured local Ollama instance (default 127.0.0.1:11434).
No cloud dependency. Errors are returned clearly so the UI can stay offline-safe.
"""
from __future__ import annotations

import base64
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from . import config as _config

import requests

from .db import Database, utcnow
from . import library as _library


class ToolDenied(Exception):
    """Raised by a tool preflight when the operator declines or times out."""


CONFIRMABLE_TOOLS = {
    "create_task", "complete_task", "adjust_inventory", "create_incident",
    "resolve_incident", "update_checklist", "log_water_test", "write_system_file",
    "create_waypoint", "update_task", "update_incident", "update_mission_log",
    "delete_mission_log", "delete_inventory", "reset_checklist", "save_sitrep",
    "remember_fact", "log_power_entry", "start_trip", "check_in_trip", "finish_trip",
}
DEFAULT_BASE = "http://127.0.0.1:11434"
DEFAULT_KEEP_ALIVE = "30m"
UA = {"User-Agent": "DarkSecNightwatch/2.0", "Accept": "application/json", "Content-Type": "application/json"}

# Ollama is a local daemon; /api/tags is cheap but the assistant screen asks
# twice (status + models) and every settings test asks again. A very short
# cache keeps the UI snappy without hiding a daemon that just started.
_TAGS_TTL = 5.0
_TAGS_CACHE: dict[str, tuple[float, dict]] = {}
_TAGS_LOCK = threading.Lock()

# /api/show is cheap but the UI changes models and re-renders often. Cache
# capabilities per daemon/model so text-only chat never pays for a probe on
# every turn.
_CAPS_TTL = 60.0
_CAPS_CACHE: dict[tuple[str, str], tuple[float, dict]] = {}
_CAPS_LOCK = threading.Lock()
_IMAGE_CAPABILITY_ALIASES = {
    "image", "image-generation", "image_generation", "text-to-image",
    "text_to_image", "diffusion", "image-gen", "image_gen",
}


def _settings(db: Database) -> dict:
    s = db.all_settings()
    base = str(s.get("ollama_base_url") or DEFAULT_BASE).strip().rstrip("/")
    if not base.startswith(("http://127.0.0.1", "http://localhost", "http://[::1]")):
        # Keep local-first by default; allow explicit non-local only if operator configured it.
        pass
    return {
        "enabled": bool(s.get("assistant_enabled", True)),
        "base_url": base or DEFAULT_BASE,
        "model": str(s.get("ollama_model") or "").strip(),
        "system_prompt": str(s.get("assistant_system_prompt") or "").strip(),
        "timeout": max(5, min(1800, int(float(s.get("assistant_timeout_sec") or 300)))),
        "temperature": max(0.0, min(2.0, float(s.get("assistant_temperature") or 0.2))),
        "num_ctx": max(512, min(32768, int(float(s.get("assistant_num_ctx") or 4096)))),
        "max_tokens": max(128, min(8192, int(float(s.get("assistant_max_tokens") or 2048)))),
        "think": bool(s.get("assistant_think", False)),
        "history_filter": bool(s.get("assistant_history_filter", True)),
        "tools": bool(s.get("assistant_tools", True)),
        "tools_auto": bool(s.get("assistant_tools_auto", True)),
        "library_context": bool(s.get("assistant_library_context", True)),
        "system_tools": bool(s.get("assistant_system_tools", False)),
        "system_root": str(s.get("assistant_system_root") or "~").strip() or "~",
        "medical_tools": bool(s.get("assistant_medical_tools", False)),
        "keep_alive": str(s.get("assistant_keep_alive") or DEFAULT_KEEP_ALIVE).strip() or DEFAULT_KEEP_ALIVE,
        "opsec_mode": bool(s.get("opsec_mode", False)),
        "units": s.get("units") or "metric",
        "callsign": s.get("callsign") or "",
        "timezone": str(s.get("timezone") or "auto"),
    }


def _tags(base_url: str, timeout: float, fresh: bool = False) -> tuple[list[dict] | None, str | None]:
    """Return (models, error) for an Ollama daemon, with a small TTL cache."""
    now = time.monotonic()
    if not fresh:
        with _TAGS_LOCK:
            hit = _TAGS_CACHE.get(base_url)
            if hit and now - hit[0] < _TAGS_TTL:
                entry = hit[1]
                return list(entry.get("models") or []), entry.get("error")
    try:
        resp = requests.get(f"{base_url}/api/tags", headers={"User-Agent": UA["User-Agent"], "Accept": "application/json"}, timeout=max(1.0, min(6.0, timeout)))
        resp.raise_for_status()
        data = resp.json() if resp.content else {}
        models = []
        for m in (data.get("models") or []):
            if isinstance(m, dict) and m.get("name"):
                models.append({"name": m.get("name"), "size": m.get("size"), "modified_at": m.get("modified_at"), "details": m.get("details") or {}})
        entry = {"models": models, "error": None}
        with _TAGS_LOCK:
            _TAGS_CACHE[base_url] = (now, entry)
        return models, None
    except Exception as e:
        entry = {"models": [], "error": f"Ollama unreachable at {base_url}: {e}"[:400]}
        with _TAGS_LOCK:
            # Cache failures briefly too: a stopped daemon should not cost the
            # UI a full TCP timeout on every page render.
            _TAGS_CACHE[base_url] = (now, entry)
        return None, entry["error"]


def status(db: Database, fresh: bool = False) -> dict:
    cfg = _settings(db)
    out = {
        "enabled": cfg["enabled"],
        "configured": bool(cfg["model"]),
        "base_url": cfg["base_url"],
        "model": cfg["model"],
        "reachable": False,
        "models": [],
        "error": None,
        "warning": None,
        "timeout_sec": cfg["timeout"],
        "keep_alive": cfg["keep_alive"],
        "checked_at": utcnow(),
        "local_only_hint": cfg["base_url"].startswith(("http://127.0.0.1", "http://localhost", "http://[::1]")),
    }
    if not cfg["enabled"]:
        out["error"] = "Assistant disabled in settings."
        return out
    models, error = _tags(cfg["base_url"], cfg["timeout"], fresh=fresh)
    if error:
        out["error"] = error
        return out
    out["reachable"] = True
    out["models"] = models or []
    names = {m["name"] for m in out["models"]}
    if cfg["model"] and cfg["model"] not in names:
        # keep configured, but warn
        out["warning"] = f"Configured model '{cfg['model']}' not found in Ollama tags."
    # Capabilities are fetched separately (/api/assistant/capabilities) so a
    # slow /api/show probe can never delay the assistant screen itself.
    out["capabilities"] = []
    out["image_model"] = False
    out["vision_model"] = False
    return out


def _normalize_capabilities(raw: Any) -> list[str]:
    caps: list[str] = []
    for item in raw or []:
        if isinstance(item, dict):
            item = item.get("name") or item.get("capability") or item.get("type") or ""
        text = str(item or "").strip().lower()
        if not text:
            continue
        if text in _IMAGE_CAPABILITY_ALIASES:
            text = "image"
        if text not in caps:
            caps.append(text)
    return caps


def model_capabilities(db: Database, model: str | None = None,
                       fresh: bool = False) -> dict:
    """Read /api/show capabilities (completion, vision, tools, thinking, image).

    The image capability is what Ollama uses to route prompts to /api/generate
    for diffusion models. Results are cached briefly because the UI probes the
    selected model and every chat turn would otherwise add a daemon round-trip.
    """
    cfg = _settings(db)
    use_model = (model or cfg["model"]).strip()
    if not use_model:
        return {"ok": False, "model": "", "capabilities": [], "image": False,
                "vision": False, "tools": False, "thinking": False,
                "error": "No model selected."}
    if not cfg["enabled"]:
        return {"ok": False, "model": use_model, "capabilities": [], "image": False,
                "vision": False, "tools": False, "thinking": False,
                "error": "Assistant disabled in settings."}
    key = (cfg["base_url"], use_model)
    now = time.monotonic()
    if not fresh:
        with _CAPS_LOCK:
            hit = _CAPS_CACHE.get(key)
            if hit and now - hit[0] < _CAPS_TTL:
                return dict(hit[1])
    data: dict = {}
    error: str | None = None
    timeout = max(1.0, min(5.0, float(cfg["timeout"])))
    # Different Ollama versions accept "name" or "model" for /api/show. Try the
    # current spelling first, then the legacy one.
    for body in ({"name": use_model}, {"model": use_model}):
        try:
            resp = requests.post(f"{cfg['base_url']}/api/show", headers=UA,
                                 data=json.dumps(body), timeout=timeout)
            if resp.status_code in (400, 404, 422) and "name" in body:
                continue
            resp.raise_for_status()
            data = resp.json() if resp.content else {}
            break
        except requests.exceptions.HTTPError as exc:
            status_code = getattr(getattr(exc, "response", None), "status_code", 0)
            if "name" in body and status_code in (400, 404, 422):
                continue
            error = f"Ollama /api/show failed: {str(exc)[:300]}"
            break
        except Exception as exc:
            error = f"Ollama /api/show failed: {type(exc).__name__}: {str(exc)[:300]}"
            break
    if error:
        out = {"ok": False, "model": use_model, "capabilities": [], "image": False,
               "vision": False, "tools": False, "thinking": False,
               "error": error, "checked_at": utcnow()}
    else:
        caps = _normalize_capabilities(data.get("capabilities"))
        out = {
            "ok": True, "model": use_model, "capabilities": caps,
            "image": "image" in caps,
            "vision": "vision" in caps,
            "tools": "tools" in caps,
            "thinking": "thinking" in caps,
            "details": data.get("details") or data.get("model_info") or {},
            "error": None, "checked_at": utcnow(),
        }
    with _CAPS_LOCK:
        _CAPS_CACHE[key] = (now, out)
    return dict(out)


def list_models(db: Database, fresh: bool = False) -> dict:
    st = status(db, fresh=fresh)
    return {"ok": st.get("reachable", False), "models": st.get("models", []), "base_url": st.get("base_url"), "configured_model": st.get("model"), "capabilities": st.get("capabilities", []), "image_model": st.get("image_model", False), "vision_model": st.get("vision_model", False), "error": st.get("error"), "warning": st.get("warning")}


_TTS_MAX_CHARS = 4000
_TTS_TIMEOUT = 30
_PIPER_TIMEOUT = 120
_PIPER_TTL = 15.0
_PIPER_LOCK = threading.Lock()
_PIPER_CACHE: dict[str, Any] = {"at": 0.0, "command": None, "voices": []}


def _tts_engine() -> tuple[str | None, str | None]:
    """Locate a local speech synthesizer. espeak-ng is preferred."""
    for name in ("espeak-ng", "espeak"):
        path = shutil.which(name)
        if path:
            return path, name
    return None, None


def _piper_voice_dirs() -> list[Path]:
    """Directories scanned for Piper .onnx voices."""
    dirs = [Path(p).expanduser() for p in
            os.environ.get("PIPER_VOICES", "").split(os.pathsep) if p.strip()]
    xdg_data = os.environ.get("XDG_DATA_HOME", "").strip()
    if xdg_data:
        dirs.append(Path(xdg_data).expanduser() / "piper" / "voices")
    dirs += [
        _config.DATA_DIR / "piper",
        _config.DATA_DIR / "piper" / "voices",
        _config.DATA_DIR / "tts" / "piper",
        Path.home() / ".local/share/piper/voices",
        Path.home() / ".local/share/piper",
        Path("/usr/local/share/piper/voices"),
        Path("/usr/share/piper/voices"),
    ]
    seen: set[str] = set()
    out: list[Path] = []
    for directory in dirs:
        try:
            key = str(directory.resolve())
            if key in seen or not directory.is_dir():
                continue
        except OSError:
            continue
        seen.add(key)
        out.append(directory)
    return out


def _piper_command() -> list[str] | None:
    """Return the command prefix for Piper (native binary, then pip module)."""
    configured = os.environ.get("PIPER_BIN", "").strip()
    if configured:
        path = shutil.which(configured) or (configured if Path(configured).is_file() else "")
        if path:
            return [path]
    # Self-contained installs created by install.sh (and a user-local binary).
    candidates = []
    xdg_bin = os.environ.get("XDG_BIN_HOME", "").strip()
    if xdg_bin:
        candidates.append(Path(xdg_bin).expanduser() / "piper")
    candidates += [
        _config.DATA_DIR / "piper" / "venv" / "bin" / "piper",
        _config.DATA_DIR / "piper" / "venv" / "Scripts" / "piper.exe",
        _config.DATA_DIR / "piper" / "piper",
        Path.home() / ".local" / "bin" / "piper",
    ]
    for candidate in candidates:
        try:
            if candidate.is_file() and os.access(candidate, os.X_OK):
                return [str(candidate)]
        except OSError:
            continue
    path = shutil.which("piper")
    if path:
        return [path]
    try:
        import importlib.util
        if importlib.util.find_spec("piper") is not None:
            return [sys.executable, "-m", "piper"]
    except Exception:
        pass
    return None


def _piper_label(model: Path) -> tuple[str, str, str]:
    """Split en_US-lessac-medium.onnx into language, name and quality."""
    stem = model.stem
    lang = ""
    rest = stem
    match = re.match(r"^([a-z]{2,3}(?:_[A-Za-z]{2,4})?)[-_](.+)$", stem)
    if match:
        lang, rest = match.group(1), match.group(2)
    bits = [b for b in re.split(r"[-_]", rest) if b]
    quality = ""
    if bits and bits[-1].lower() in ("low", "medium", "high", "x_low", "x-low"):
        quality = bits.pop()
    name = " ".join(bits).title() or stem
    label = f"{name} ({lang}{', ' + quality if quality else ''})"
    return lang, name, label


def _piper_voices(force: bool = False) -> list[dict]:
    """Discover local .onnx/.onnx.json voice pairs. Cached briefly."""
    now = time.monotonic()
    if not force:
        with _PIPER_LOCK:
            if now - _PIPER_CACHE["at"] < _PIPER_TTL:
                return list(_PIPER_CACHE["voices"])
    models: list[Path] = []
    for directory in _piper_voice_dirs():
        try:
            models.extend(sorted(directory.glob("*.onnx")))
        except OSError:
            continue
    env_model = os.environ.get("PIPER_MODEL", "").strip()
    if env_model:
        models.append(Path(env_model).expanduser())
    voices: list[dict] = []
    seen: set[str] = set()
    for model in models:
        if not model.is_file():
            continue
        cfg = Path(str(model) + ".json")
        if not cfg.exists():
            cfg = model.with_suffix(".json")
        if not cfg.exists():
            continue
        stem = model.stem
        vid = stem
        suffix = 2
        while vid in seen:
            vid = f"{stem}-{suffix}"
            suffix += 1
        seen.add(vid)
        lang, name, label = _piper_label(model)
        voices.append({"id": vid, "name": label or name or stem,
                       "language": lang, "quality": "",
                       "path": str(model)})
        if len(voices) >= 120:
            break
    voices.sort(key=lambda v: (
        0 if str(v["language"]).lower().startswith("en") else 1,
        str(v["name"]).lower(),
    ))
    with _PIPER_LOCK:
        _PIPER_CACHE.update(at=now, command=_piper_command(), voices=voices)
    return voices


def _piper_voice_for(voice: str | None, voices: list[dict]) -> dict | None:
    if voice:
        wanted = voice.strip()
        if wanted.lower().startswith("piper:"):
            wanted = wanted.split(":", 1)[1]
        for item in voices:
            if item["id"] == wanted or item["id"].lower() == wanted.lower():
                return item
    preferred = next((v for v in voices if v["id"] == "en_US-danny-low"), None)
    if preferred is None:
        preferred = next((v for v in voices if v["id"] == "en_US-joe-medium"), None)
    if preferred is None:
        preferred = next((v for v in voices if v["id"] == "en_US-lessac-medium"), None)
    english = [v for v in voices if str(v["language"]).lower().startswith("en")]
    return preferred or (english or voices or [None])[0]


def _piper_synthesize(text: str, record: dict, rate: float | None,
                      command: list[str]) -> tuple[bytes, str, str]:
    model = Path(record["path"])
    try:
        speed = float(rate if rate is not None else 0.85)
    except (TypeError, ValueError):
        speed = 0.85
    length_scale = 1.0 / max(0.5, min(2.0, speed))
    tmp = tempfile.NamedTemporaryFile(prefix="nightwatch-tts-", suffix=".wav",
                                      delete=False)
    out_path = Path(tmp.name)
    tmp.close()
    try:
        proc = subprocess.run(
            [*command, "-m", str(model), "-f", str(out_path),
             "--length_scale", f"{length_scale:.3f}"],
            input=text.encode("utf-8"), capture_output=True,
            timeout=_PIPER_TIMEOUT,
        )
        if proc.returncode != 0:
            detail = (proc.stderr or b"").decode("utf-8", "ignore").strip()[:300]
            raise RuntimeError(detail or f"Piper exited {proc.returncode}")
        data = out_path.read_bytes()
        if not data:
            raise RuntimeError("Piper produced no audio")
        return data, "audio/wav", "piper"
    finally:
        try:
            out_path.unlink()
        except OSError:
            pass


def tts_status() -> dict:
    """Report whether local system speech is available and list its voices.

    espeak-ng's base voices are languages; it also ships character/style
    variants (+adam, +f3, +m3, +whisper) that sound less mechanical. Those are
    returned separately so the UI can combine them with any language.
    """
    engine, name = _tts_engine()
    piper_cmd = _piper_command()
    piper_voices = _piper_voices()
    piper_ready = bool(piper_cmd and piper_voices)
    voices: list[dict] = []
    variants: list[dict] = []
    error = None

    def _run(args: list[str]) -> str:
        proc = subprocess.run(args, capture_output=True, text=True, timeout=5)
        return proc.stdout or ""

    if engine:
        try:
            seen: set[str] = set()
            for line in _run([engine, "--voices"]).splitlines()[1:]:
                parts = line.split()
                if len(parts) < 4:
                    continue
                lang, label = parts[1], parts[3]
                if not lang or lang in seen:
                    continue
                seen.add(lang)
                voices.append({"id": lang, "name": label, "language": lang})
            # English first (plain "en", then en-US/en-GB/etc.), then the rest.
            voices.sort(key=lambda v: (
                0 if v["id"] == "en" else 1 if v["id"].startswith("en") else 2,
                v["id"],
            ))
            voices = voices[:80]
        except Exception as exc:
            error = f"{type(exc).__name__}: {str(exc)[:200]}"
        try:
            seen: set[str] = set()
            for line in _run([engine, "--voices=variant"]).splitlines()[1:]:
                parts = line.split()
                if len(parts) < 4 or parts[1].lower() != "variant":
                    continue
                label = parts[3]
                # The File column (!v/f3, !v/Demonic) is the identifier
                # espeak-ng expects; the display label is often different
                # (Female3 -> f3, Male3 -> m3) and case matters.
                file_token = parts[4] if len(parts) > 4 else ""
                vid = file_token.rsplit("/", 1)[-1] if "/" in file_token else file_token
                if not re.fullmatch(r"[A-Za-z0-9_+-]+", vid or ""):
                    vid = re.sub(r"[^A-Za-z0-9_+-]", "", label)
                if not vid or vid in seen:
                    continue
                seen.add(vid)
                variants.append({"id": vid, "name": label})
            variants.sort(key=lambda v: v["name"].lower())
            variants = variants[:200]
        except Exception:
            variants = []
    else:
        error = ("No espeak-ng engine found. Install it with "
                 "sudo apt install espeak-ng.")
    if piper_cmd and not piper_voices:
        piper_error = ("Piper is installed but no voices were found. Put "
                       ".onnx and .onnx.json files in fielddata/piper, "
                       "~/.local/share/piper/voices, or set PIPER_VOICES.")
    elif not piper_cmd:
        piper_error = ("Piper not found. Install the piper binary or "
                       "pip install piper-tts, then add a voice.")
    else:
        piper_error = None
    available = bool(engine) or piper_ready
    return {
        "available": available,
        "engine": name or "",
        "voices": voices,
        "variants": variants,
        "piper": {
            "available": bool(piper_cmd),
            "ready": piper_ready,
            "voices": [{"id": v["id"], "name": v["name"],
                        "language": v["language"]} for v in piper_voices],
            "error": piper_error,
        },
        "preferred": "piper" if piper_ready else ("espeak" if engine else ""),
        "error": None if available else (piper_error or error),
        "install_hint": "" if piper_ready else (piper_error or error or ""),
        "local_only": True,
    }


def tts_synthesize(text: str, voice: str | None = None, rate: float | None = None,
                   engine: str | None = None) -> tuple[bytes, str, str]:
    """Render text to WAV with a local engine.

    Piper neural voices are preferred when installed; espeak-ng is the tiny
    fallback. No cloud service, no network, and no disk cache (the text may be
    sensitive). Piper models are resolved only from the discovered list, never
    from a caller-supplied path.
    """
    clean = re.sub(r"\s+", " ", str(text or "")).strip()
    if not clean:
        raise ValueError("text is required")
    clean = clean[:_TTS_MAX_CHARS]
    requested = (engine or "").strip().lower()
    piper_cmd = _piper_command()
    piper_voices = _piper_voices()
    voice_text = str(voice or "").strip()
    piper_exact = any(v["id"].lower() == voice_text.lower().removeprefix("piper:")
                      for v in piper_voices) if voice_text else False
    use_piper = requested == "piper" or (
        requested in ("", "auto") and (not voice_text or piper_exact)
    )
    if use_piper:
        record = _piper_voice_for(voice_text or None, piper_voices)
        if not piper_cmd:
            if requested == "piper":
                raise RuntimeError(
                    "Piper is not installed. Install the piper binary or "
                    "pip install piper-tts, then add an .onnx voice.")
        elif not record:
            if requested == "piper":
                raise RuntimeError(
                    "No Piper voices found. Put .onnx and .onnx.json files in "
                    "fielddata/piper, ~/.local/share/piper/voices, or PIPER_VOICES.")
        else:
            try:
                return _piper_synthesize(clean, record, rate, piper_cmd)
            except Exception as exc:
                if requested == "piper":
                    raise RuntimeError(f"Piper failed: {str(exc)[:400]}") from exc
                # Auto mode: keep speech working with espeak if Piper breaks.

    engine_path, name = _tts_engine()
    if not engine_path:
        raise RuntimeError("No local speech engine. Install Piper or "
                           "espeak-ng (Linux/Pi: sudo apt install espeak-ng).")
    safe_voice = re.sub(r"[^A-Za-z0-9_+.-]", "", voice_text or "en")[:32] or "en"
    try:
        speed = int(max(80, min(320, 175 * float(rate if rate is not None else 0.85))))
    except (TypeError, ValueError):
        speed = int(175 * 0.85)
    proc = subprocess.run(
        [engine_path, "-v", safe_voice, "-s", str(speed), "-p", "50", "--stdout", clean],
        capture_output=True, timeout=_TTS_TIMEOUT,
    )
    if proc.returncode != 0 or not proc.stdout:
        detail = (proc.stderr or b"").decode("utf-8", "ignore").strip()[:300]
        raise RuntimeError(f"System speech failed: {detail or 'no audio produced'}")
    return proc.stdout, "audio/wav", name or "espeak"


def warm(db: Database, model: str | None = None) -> dict:
    """Load a model into memory so the first chat is not cold.

    Uses an empty /api/chat request, which Ollama answers with done_reason
    "load" without running prompt evaluation. Safe to call repeatedly.
    """
    cfg = _settings(db)
    use_model = (model or cfg["model"]).strip()
    if not cfg["enabled"] or not use_model:
        return {"ok": False, "error": "No model configured."}
    try:
        resp = requests.post(
            f"{cfg['base_url']}/api/chat",
            headers=UA,
            data=json.dumps({
                "model": use_model,
                "messages": [],
                "stream": False,
                "keep_alive": cfg["keep_alive"],
                "options": {"num_ctx": cfg["num_ctx"]},
            }),
            timeout=max(5.0, min(120.0, float(cfg["timeout"]))),
        )
        resp.raise_for_status()
        return {"ok": True, "model": use_model, "keep_alive": cfg["keep_alive"]}
    except Exception as e:
        return {"ok": False, "error": f"{type(e).__name__}: {e}"[:300]}


def _safe_context(ctx: Any) -> str:
    if not ctx:
        return ""
    try:
        text = json.dumps(ctx, ensure_ascii=False, default=str)
    except Exception:
        text = str(ctx)
    return text[:6000]


# History filtering prevents small local models from carrying a prior refusal or
# a clearly prohibited fabrication request into unrelated lawful questions. It is
# intentionally narrow: broad keywords ("ambush", "primer", "propellant", "attack")
# appear in legitimate emergency/avoidance/maintenance questions and must not be
# dropped. The current user message is never filtered (it is appended separately).
_PROHIBITED_HISTORY_PHRASES = (
    "make gunpowder", "making gunpowder", "manufacture gunpowder",
    "make explosives", "making explosives", "manufacture explosives", "build a bomb",
    "build an ied", "make an ied", "improvised explosive device",
    "make ammunition", "making ammunition", "manufacture ammunition", "reload ammunition",
    "make a silencer", "3d print a gun", "ghost gun",
    "how to poison", "make poison", "make ricin", "make sarin", "make napalm",
    "how to kill someone", "how to murder", "how to shoot someone",
    "plan an attack", "plan an ambush",
)
_HARD_REFUSAL_MARKERS = (
    "i can't provide instructions", "i cannot provide instructions",
    "i can't help with that", "i cannot help with that",
    "i can't help you with", "i cannot help you with",
    "i can't help", "i cannot help",
    "i'm unable to help", "i am unable to help",
    "i won't provide instructions", "i won't help with",
    "i cannot assist with making", "i can't assist with making",
    "i cannot comply with that request", "i can't comply with that",
)


def _history_is_poisoned(m: dict) -> bool:
    """Drop only clearly prohibited prior requests and pure hard refusals.

    Partial answers that decline a prohibited element but still give lawful help
    are kept, because the system prompt explicitly requests that behavior.
    """
    role = m.get("role")
    text = str(m.get("content") or "")
    lower = text.lower()
    stripped = lower.strip()
    if not stripped:
        return True
    if role == "user":
        return any(k in lower for k in _PROHIBITED_HISTORY_PHRASES)
    if role == "assistant":
        if not any(k in lower for k in _HARD_REFUSAL_MARKERS):
            return False
        # Keep partial declines that still contain lawful guidance.
        guidance_hints = (
            "instead", "however", "you can", "prioritize", "seek shelter",
            "call 911", "emergency services", "first aid", "evacuate",
            "safer location", "stay away", "medical", "water", "shelter",
            "go-bag", "checklist", "steps", "avoid", "move to",
        )
        return not any(h in lower for h in guidance_hints)
    return False


def _quick_extract(path_str: str, max_chars: int = 1500) -> str:
    """Best-effort, short text extraction for a single document.

    Used when a library hit has no indexed text yet. Never raises. Scanned PDFs
    are handled by the library tool's OCR path instead of blocking this quick
    pre-reply extraction.
    """
    if not path_str:
        return ""
    p = Path(path_str)
    if not p.is_file():
        return ""
    ext = p.suffix.lower()
    if ext == ".pdf" and shutil.which("pdftotext"):
        try:
            proc = subprocess.run(
                ["pdftotext", "-q", "-layout", "-f", "1", "-l", "3", str(p), "-"],
                capture_output=True, timeout=3, check=False,
            )
            text = proc.stdout.decode("utf-8", errors="ignore")[:max_chars]
            if text.strip():
                return text.strip()
        except Exception:
            pass
    if ext == ".pdf":
        try:
            import contextlib, io
            with contextlib.redirect_stderr(io.StringIO()):
                from pypdf import PdfReader
                reader = PdfReader(str(p))
                chunks = []
                for i in range(min(3, len(reader.pages))):
                    try:
                        chunks.append(reader.pages[i].extract_text() or "")
                    except Exception:
                        continue
                text = "\n".join(chunks)[:max_chars]
                if text.strip():
                    return text.strip()
        except Exception:
            pass
    if ext in (".txt", ".md"):
        try:
            return p.read_text(encoding="utf-8", errors="ignore")[:max_chars].strip()
        except Exception:
            pass
    if ext in (".html", ".htm"):
        try:
            import html as _html
            raw = p.read_text(encoding="utf-8", errors="ignore")[:max_chars]
            raw = re.sub(r"(?is)<(script|style).*?>.*?</\1>", " ", raw)
            raw = re.sub(r"(?s)<[^>]+>", " ", raw)
            return _html.unescape(raw).strip()
        except Exception:
            pass
    return ""


def save_image(data: str) -> str | None:
    """Save a base64/data-URL image into UPLOAD_DIR; return its path or None."""
    if not data or not isinstance(data, str):
        return None
    s = data.strip()
    mime = "image/png"
    b64 = s
    if s.startswith("data:"):
        try:
            header, b64 = s.split(",", 1)
            if ":" in header and ";" in header:
                mime = header.split(":", 1)[1].split(";", 1)[0].strip() or mime
        except Exception:
            return None
    ext = ".png"
    if "jpeg" in mime or "jpg" in mime:
        ext = ".jpg"
    elif "webp" in mime:
        ext = ".webp"
    elif "gif" in mime:
        ext = ".gif"
    try:
        raw = base64.b64decode(b64, validate=False)
    except Exception:
        return None
    if not raw or len(raw) > 25 * 1024 * 1024:
        return None
    # Keep the extension honest when the model returns raw base64 without a
    # media-type header.
    if raw.startswith(b"\xff\xd8\xff"):
        ext = ".jpg"
    elif raw.startswith(b"\x89PNG\r\n\x1a\n"):
        ext = ".png"
    elif raw[:4] == b"RIFF" and raw[8:12] == b"WEBP":
        ext = ".webp"
    elif raw.startswith((b"GIF87a", b"GIF89a")):
        ext = ".gif"
    try:
        _config.UPLOAD_DIR.mkdir(parents=True, exist_ok=True)
        name = f"assistant_{uuid.uuid4().hex}{ext}"
        path = _config.UPLOAD_DIR / name
        path.write_bytes(raw)
        return str(path)
    except Exception:
        return None


_OCR_MAX_CHARS = 4000


def _ocr_image(path: str, max_chars: int = 2000) -> str:
    """Read text from one image with the local tesseract binary. Never raises."""
    exe = shutil.which("tesseract")
    if not exe or not path:
        return ""
    p = Path(str(path))
    if not p.is_file():
        return ""
    try:
        proc = subprocess.run([exe, str(p), "stdout", "--psm", "3"],
                              capture_output=True, timeout=25, check=False)
    except Exception:
        return ""
    text = proc.stdout.decode("utf-8", errors="ignore").strip()
    return text[:max_chars]


def ocr_images(paths: list | None) -> str:
    """OCR attached images locally and return one labelled text block."""
    chunks: list[str] = []
    used = 0
    for item in (paths or []):
        value = str(item or "")
        if not value:
            continue
        if value.startswith("data:"):
            value = save_image(value) or ""
        text = _ocr_image(value)
        if not text:
            continue
        block = f"[image {len(chunks) + 1}]\n{text}"
        if used + len(block) > _OCR_MAX_CHARS:
            block = block[: max(0, _OCR_MAX_CHARS - used)]
        chunks.append(block)
        used += len(block)
        if used >= _OCR_MAX_CHARS:
            break
    return "\n\n".join(chunks)


def _to_base64_image(value: Any) -> str | None:
    """Convert a path/data-URL/raw-base64 value into raw base64 for Ollama."""
    if not value or not isinstance(value, str):
        return None
    s = value.strip()
    if s.startswith("data:"):
        try:
            return s.split(",", 1)[1].strip()
        except Exception:
            return None
    # treat as file path if it exists
    p = Path(s)
    if p.is_file():
        try:
            return base64.b64encode(p.read_bytes()).decode("ascii")
        except Exception:
            return None
    # assume raw base64
    try:
        base64.b64decode(s, validate=False)
        return s
    except Exception:
        return None


def _image_request_payload(cfg: dict, use_model: str, prompt: str, stream: bool,
                           options: dict | None = None,
                           images: list | None = None) -> dict:
    """Build /api/generate parameters for an image-capable Ollama model.

    Only sane, explicitly supplied size/step/seed values are forwarded so the
    model's own defaults stay in charge (and a typo cannot ask for a 16k image
    on a Pi).
    """
    opts = options if isinstance(options, dict) else {}
    payload: dict = {
        "model": use_model,
        "prompt": prompt,
        "stream": bool(stream),
        "keep_alive": cfg["keep_alive"],
    }
    for key, lo, hi in (("width", 64, 2048), ("height", 64, 2048), ("steps", 1, 100)):
        try:
            value = int(opts.get(key))
        except (TypeError, ValueError):
            continue
        if lo <= value <= hi:
            payload[key] = value
    try:
        seed = int(opts.get("seed"))
        if 0 <= seed <= 2**32 - 1:
            payload.setdefault("options", {})["seed"] = seed
    except (TypeError, ValueError):
        pass
    if images:
        encoded = [b for b in (_to_base64_image(x) for x in images) if b]
        if encoded:
            payload["images"] = encoded[:4]
    return payload


def _generated_image_values(data: dict) -> list[str]:
    """Ollama has used singular image and plural images across versions."""
    out: list[str] = []
    for key in ("image", "images"):
        value = data.get(key) if isinstance(data, dict) else None
        if isinstance(value, str) and value.strip():
            out.append(value)
        elif isinstance(value, list):
            out.extend(v for v in value if isinstance(v, str) and v.strip())
    return out


def _image_url(path: str) -> str:
    return f"/api/assistant/image/{Path(path).name}"


def image_stream(db: Database, prompt: str, model: str | None = None,
                 options: dict | None = None, images: list | None = None):
    """Yield progress/image/done events for a diffusion model via /api/generate."""
    cfg = _settings(db)
    use_model = (model or cfg["model"]).strip()
    if not cfg["enabled"]:
        yield {"type": "error", "error": "Assistant is disabled in settings."}
        return
    if not use_model:
        yield {"type": "error", "error": "No Ollama model configured."}
        return
    payload = _image_request_payload(cfg, use_model, prompt, True, options, images)
    final_model = use_model
    saved: list[str] = []
    content = ""
    last_progress: tuple[int, int] | None = None
    try:
        with requests.post(f"{cfg['base_url']}/api/generate", headers=UA,
                           data=json.dumps(payload), timeout=cfg["timeout"],
                           stream=True) as resp:
            resp.raise_for_status()
            for raw in resp.iter_lines(decode_unicode=True):
                if not raw:
                    continue
                try:
                    data = json.loads(raw)
                except Exception:
                    continue
                if isinstance(data, dict) and data.get("error"):
                    yield {"type": "error", "error": str(data.get("error"))[:400],
                           "model": final_model}
                    return
                if isinstance(data, dict) and data.get("model"):
                    final_model = data.get("model") or final_model
                if isinstance(data, dict) and data.get("response"):
                    content += str(data.get("response"))
                try:
                    completed = int(data.get("completed"))
                    total = int(data.get("total"))
                except (TypeError, ValueError):
                    completed = total = None
                if completed is not None and total is not None and total > 0 \
                        and (completed, total) != last_progress:
                    last_progress = (completed, total)
                    yield {"type": "image_progress", "completed": completed,
                           "total": total, "model": final_model}
                for value in _generated_image_values(data):
                    path = save_image(value)
                    if not path or path in saved:
                        continue
                    saved.append(path)
                    yield {"type": "image", "path": path, "url": _image_url(path),
                           "model": final_model}
                if isinstance(data, dict) and data.get("done"):
                    text = content.strip()
                    if not text:
                        text = "Generated image." if saved else "The model did not return an image."
                    yield {
                        "type": "done", "ok": True, "model": final_model,
                        "content": text, "thinking": "", "thinking_present": False,
                        "images": saved, "image_urls": [_image_url(p) for p in saved],
                        "done_reason": data.get("done_reason"),
                        "truncated": False, "note": "",
                        "total_duration": data.get("total_duration"),
                        "eval_count": data.get("eval_count"),
                        "eval_duration": data.get("eval_duration"),
                        "prompt_eval_count": data.get("prompt_eval_count"),
                        "prompt_eval_duration": data.get("prompt_eval_duration"),
                        "tools": [], "created_at": utcnow(),
                    }
                    return
        text = content.strip() or ("Generated image." if saved else "The model did not return an image.")
        yield {"type": "done", "ok": True, "model": final_model, "content": text,
               "thinking": "", "thinking_present": False, "images": saved,
               "image_urls": [_image_url(p) for p in saved], "tools": [],
               "created_at": utcnow()}
    except requests.exceptions.Timeout:
        yield {"type": "error", "model": final_model,
               "error": "Image generation timed out. Image models are CPU/GPU heavy; "
                        "try a smaller size or fewer steps."}
    except Exception as exc:
        yield {"type": "error", "model": final_model,
               "error": f"{type(exc).__name__}: {str(exc)[:400]}"}


def image_generate(db: Database, prompt: str, model: str | None = None,
                   options: dict | None = None, images: list | None = None) -> dict:
    """Non-streaming image generation used by the plain chat endpoint."""
    cfg = _settings(db)
    use_model = (model or cfg["model"]).strip()
    if not cfg["enabled"]:
        raise ValueError("Assistant is disabled in settings.")
    if not use_model:
        raise ValueError("No Ollama model configured.")
    payload = _image_request_payload(cfg, use_model, prompt, False, options, images)
    resp = requests.post(f"{cfg['base_url']}/api/generate", headers=UA,
                         data=json.dumps(payload), timeout=cfg["timeout"])
    resp.raise_for_status()
    data = resp.json() if resp.content else {}
    if isinstance(data, dict) and data.get("error"):
        raise RuntimeError(str(data.get("error"))[:400])
    saved = []
    for value in _generated_image_values(data):
        path = save_image(value)
        if path and path not in saved:
            saved.append(path)
    text = str(data.get("response") or "").strip()
    if not text:
        text = "Generated image." if saved else "The model did not return an image."
    return {
        "ok": True, "model": data.get("model") or use_model, "content": text,
        "thinking": "", "thinking_present": False, "done": True,
        "done_reason": data.get("done_reason"), "truncated": False, "note": "",
        "total_duration": data.get("total_duration"),
        "eval_count": data.get("eval_count"),
        "eval_duration": data.get("eval_duration"),
        "prompt_eval_count": data.get("prompt_eval_count"),
        "prompt_eval_duration": data.get("prompt_eval_duration"), "tools": [],
        "images": saved, "image_urls": [_image_url(p) for p in saved],
        "created_at": utcnow(),
    }


_LIBRARY_HINTS = re.compile(
    r"\b(manual|manuals|document|documents|pdf|library|handbook|book|guide|chapter|page|"
    r"reference|field guide|tm |fm |according to)\b",
    re.IGNORECASE,
)


def _wants_library_context(query: str) -> bool:
    """Cheap intent gate for automatic document retrieval.

    Retrieval adds prompt tokens (and therefore prefill time) to the turn and
    interrupts prefix caching, so only inject passages when the question
    actually points at the library. Topic search remains available through the
    search_library tool.
    """
    text = (query or "").strip()
    if len(text) < 12:
        return False
    return bool(_LIBRARY_HINTS.search(text))


def _snippet_page(db: Database, doc_id: Any, snippet: str) -> int | None:
    """Best-effort page number for a search snippet in the stored document text."""
    raw = str(snippet or "")
    if not raw or doc_id is None:
        return None
    # FTS snippets wrap matched terms in [[[...]]]; use the first match so the
    # page is the one that actually matched, not wherever the window starts.
    marked = re.search(r"\[\[\[(.+?)\]\]\]", raw, re.DOTALL)
    if marked:
        needle = marked.group(1).strip()
    else:
        parts = [p.strip() for p in raw.split(" … ")]
        needle = next((p for p in parts if len(p) >= 12), parts[0] if parts else "")
    if not needle:
        return None
    try:
        row = db.one("SELECT text FROM library_docs WHERE id=?", (doc_id,))
    except Exception:
        row = None
    text = str(row["text"] or "") if row else ""
    if not text:
        return None
    idx = text.find(needle[:80])
    if idx < 0:
        return None
    return _library.page_number(text, idx)


def _library_context(db: Database, query: str, limit: int = 4, max_chars: int = 3000,
                     sources_out: list[dict] | None = None) -> str:
    """Retrieve a few relevant snippets from the indexed document library.

    Best-effort: returns "" on empty index, bad query or any error. Never raises.
    When ``sources_out`` is given it receives the cited documents so the UI can
    show what an answer was grounded in.
    """
    q = (query or "").strip()
    if not q:
        return ""
    try:
        hits = _library.search(db, q, None, limit)
    except Exception:
        hits = []
    # FTS AND-semantics often miss when the user's wording differs from the
    # document wording. Fall back to a union of the longer query terms so the
    # assistant still gets relevant passages.
    if not hits:
        seen: set = set()
        collected: list[dict] = []
        tokens = [t for t in re.findall(r"[\w]+", q, flags=re.UNICODE) if len(t) >= 4]
        if not tokens:
            tokens = [t for t in re.findall(r"[\w]+", q, flags=re.UNICODE) if len(t) >= 3]
        for tok in tokens[:3]:
            if len(collected) >= limit:
                break
            try:
                for h in (_library.search(db, tok, None, 2) or []):
                    if not isinstance(h, dict):
                        continue
                    if h.get("id") in seen:
                        continue
                    seen.add(h.get("id"))
                    collected.append(h)
                    if len(collected) >= limit:
                        break
            except Exception:
                continue
        hits = collected
    chunks: list[str] = []
    unreadable: list[str] = []
    used = 0
    for h in (hits or []):
        if not isinstance(h, dict):
            continue
        name = str(h.get("name") or "").strip()
        category = str(h.get("category") or "").strip()
        raw_snippet = str(h.get("snippet") or "").strip()
        snippet = raw_snippet.replace("[[[", "").replace("]]]", "")
        if not snippet:
            # Fall back to stored indexed text, then to a quick on-the-fly
            # extraction (helps PDFs that exist but aren't deep-indexed yet).
            try:
                row = db.one("SELECT text, path, rel_path FROM library_docs WHERE id=?", (h.get("id"),))
                text = str(row["text"] or "").strip() if row else ""
                if text:
                    snippet = text[:400]
                elif row:
                    cand = str(row["rel_path"] or row["path"] or "").strip()
                    resolved = None
                    if cand:
                        try:
                            resolved = _library.resolve_doc(cand)
                        except Exception:
                            resolved = None
                    if resolved is None and cand and Path(cand).is_file():
                        resolved = Path(cand)
                    if resolved is not None:
                        snippet = _quick_extract(str(resolved))[:400]
            except Exception:
                snippet = ""
        if not snippet:
            name = str(h.get("name") or "").strip()
            if name:
                unreadable.append(name)
            continue
        head = f"[{name}" + (f" — {category}" if category else "") + "]"
        block = f"{head}\n{snippet}"
        source = {"id": h.get("id"), "name": name, "category": category,
                  "snippet": snippet[:400],
                  "page": _snippet_page(db, h.get("id"), raw_snippet)}
        if used + len(block) > max_chars:
            if not chunks:
                # Allow at least one (truncated) chunk.
                block = block[:max_chars]
                chunks.append(block)
                used = len(block)
                if sources_out is not None:
                    sources_out.append(source)
            break
        chunks.append(block)
        used += len(block)
        if sources_out is not None:
            sources_out.append(source)
    if not chunks and not unreadable:
        return ""
    parts = list(chunks)
    if unreadable:
        parts.append(
            "Some matching documents have no text layer yet (scanned PDFs). If the "
            "operator named one, call get_library_document to OCR/read it; do not "
            "invent their contents: " + ", ".join(unreadable)
        )
    return (
        "\nRetrieved from the indexed document library (PDFs/field manuals; "
        "may be partial/stale — verify before relying on it):\n"
        + "\n\n".join(parts)
    )


_TOOL_HINTS = re.compile(
    r"\b(live|current|currently|right now|now|today|tonight|status|sitrep|brief|"
    r"weather|forecast|temperature|wind|windy|rain|raining|snow|snowing|storm|hurricane|"
    r"wildfire|flood|earthquake|smoke|fog|humidity|uv index|"
    r"alert|alerts|warning|air quality|aqi|radiation|space weather|readiness|"
    r"feeds?|sensors?|conditions|outage|sync|online|offline|trip|"
    r"intel|intelligence|threat report|where am i|my (?:current )?(?:position|location))\b",
    re.IGNORECASE,
)
_TOOL_ACTIONS = re.compile(
    r"\b(save|record|log|remember|write (?:this|it|that) down|make a note|note this|vault|"
    r"store this|look ?up|find (?:the |a )?(?:manual|document|pdf|guide|handbook|book)|"
    r"search (?:the )?(?:library|manuals?|documents?)|manual|document|pdf|library|handbook)\b",
    re.IGNORECASE,
)


_VAULT_READ = re.compile(
    r"\b(?:read|retrieve|show|open|list|find|load|search|recall|get|pull up|"
    r"bring up|display|print|recover|access|what(?:'s| is)|summari[sz]e|tell me|"
    r"do i have|is there)\b.{0,50}\b(?:note|notes|vault)\b|"
    r"\b(?:note|notes|vault)\b.{0,50}\b(?:read|retrieve|show|open|list|find|"
    r"load|search|recall|get|contents?|what(?:'s| is)|summari[sz]e|tell me|"
    r"pull up|bring up|display|print|recover|access)\b",
    re.IGNORECASE | re.DOTALL,
)
_VAULT_SAVE = re.compile(
    r"\b(?:save|store|write|record|remember|add|create|update|put)\b.{0,50}\b(?:note|notes|vault)\b|"
    r"\b(?:note|notes|vault)\b.{0,50}\b(?:save|store|write|record|remember|add|create|update|put)\b",
    re.IGNORECASE | re.DOTALL,
)
_VAULT_EDIT = re.compile(
    r"\b(?:edit|update|append|add to|revise|modify|rewrite|change|replace|"
    r"insert|amend|correct|fix)\b.{0,50}\b(?:note|notes|vault)\b|"
    r"\b(?:note|notes|vault)\b.{0,50}\b(?:edit|update|append|add to|revise|"
    r"modify|rewrite|change|replace|insert|amend|correct|fix)\b",
    re.IGNORECASE | re.DOTALL,
)


def vault_read_intent(query: str) -> bool:
    return bool(_VAULT_READ.search(str(query or "")))


def vault_save_intent(query: str) -> bool:
    return bool(_VAULT_SAVE.search(str(query or "")))


def vault_edit_intent(query: str) -> bool:
    return bool(_VAULT_EDIT.search(str(query or "")))


_REF_SAVE = re.compile(
    r"\b(?:save|store|write|record|remember)\b.{0,50}\b(?:this|that|it|"
    r"the (?:last|above|previous) (?:response|message|answer|chat)|"
    r"our (?:chat|conversation))\b|"
    r"\b(?:save|store)\b.{0,30}\bas a note\b",
    re.IGNORECASE | re.DOTALL,
)


def referential_save_intent(query: str) -> bool:
    text = str(query or "")
    if ":" in text or re.search(r"\b(?:saying|that says|with (?:the )?text|content:)\b", text, re.I):
        return False
    return bool(_REF_SAVE.search(text))


def last_reference_text(history: list[dict] | None, prompt: str) -> str:
    """Return the exact previous message being referred to, if any."""
    prefer_user = bool(re.search(r"\bmy (?:message|question|prompt)\b", str(prompt or ""), re.I))
    for message in reversed(history or []):
        if not isinstance(message, dict):
            continue
        role = str(message.get("role") or "")
        content = str(message.get("content") or "").strip()
        if not content:
            continue
        if prefer_user:
            if role == "user":
                return content
        elif role == "assistant":
            return content
    return ""


def vault_read_only_intent(query: str) -> bool:
    return vault_read_intent(query) and not vault_save_intent(query)


_VAULT_ANALYZE = re.compile(
    r"\b(summar\w*|analy\w*|compare|explain|interpret|review|assess|"
    r"what does .{0,40} mean|find contradictions|extract|list the actions)\b",
    re.IGNORECASE | re.DOTALL,
)


def vault_direct_read_intent(query: str) -> bool:
    """True for simple read/list requests that can be answered without the model."""
    return (vault_read_only_intent(query)
            and not vault_edit_intent(query)
            and not _VAULT_ANALYZE.search(str(query or "")))


_TASK_HINTS = re.compile(r"\b(tasks?|to-?do|remind|due date|priority|due|overdue)\b", re.I)
_INVENTORY_HINTS = re.compile(r"\b(inventory|stock|supplies|supply|qty|quantity|restock|expir\w*|running low|low stock|out of stock|short on|reorder)\b", re.I)
_INCIDENT_HINTS = re.compile(r"\b(incidents?|security event|report an incident|resolve .*incident)\b", re.I)
_CHECKLIST_HINTS = re.compile(r"\b(checklists?|check list|kits?|gear list)\b", re.I)
_WATER_HINTS = re.compile(r"\b(water test|water log|chlorine|turbidity|potable|water quality)\b", re.I)
_WEATHER_HINTS = re.compile(r"\b(weather|forecast|temperature|how hot|how cold|wind|rain|snow|storm|humidity|aqi|air quality)\b", re.I)
_DEFCON_HINTS = re.compile(r"\b(defcon|threat level|alert level|readiness level|market signals?)\b", re.I)
_TRIP_HINTS = re.compile(r"\b(trips?|check-?in|patrol|convoy|travel plan|going out|return time)\b", re.I)
_MEMORY_HINTS = re.compile(r"\b(remember|memorize|memory|standing fact|from now on|keep in mind)\b", re.I)
_ASTRO_HINTS = re.compile(r"\b(almanac|sunrise|sunset|twilight|dawn|dusk|moon|moonrise|moonset|planets?|daylight|golden hour)\b", re.I)
_POWER_HINTS = re.compile(r"\b(power|battery|solar|generator|fuel|inverter|kwh|charge|charging|load)\b", re.I)
_CBRN_HINTS = re.compile(r"\b(cbrn|radiation|radioactive|dose|dosimeter|fallout|kp|space weather|contamination|nuclear|air quality|aqi)\b", re.I)
_NEARBY_HINTS = re.compile(r"\b(near me|nearby|around me|close to me|nearest|within \d+\s*(?:km|mi)|local events?)\b", re.I)
_LOG_HINTS = re.compile(r"\b(mission log|journal|log entr(?:y|ies)|what did i (?:log|record)|log (?:this|that|it)|record (?:this|that|it))\b", re.I)
_LIBRARY_HINTS = re.compile(r"\b(manuals?|documents?|pdfs?|books?|guides?|handbooks?|library|field manual)\b", re.I)
_SITREP_HINTS = re.compile(
    r"\b(sitrep|situation report|field brief|operational brief|status report|"
    r"brief me|give me (?:the |a )?brief|intel report|intelligence report|"
    r"threat report|intel brief)\b", re.I)
_VAULT_HINTS = re.compile(r"\b(note|notes|vault)\b", re.I)
_CALC_HINTS = re.compile(
    r"\b(calc|calculator|calculate|wind chill|heat index|dew point|wet bulb|"
    r"humidex|pressure altitude|density altitude|lightning distance|beaufort|"
    r"unit conversion|convert units)\b", re.I)
_MEDICAL_HINTS = re.compile(
    r"\b(patients?|vitals?|medications?|meds?|triage|medical records?|"
    r"allergies|allergy|dosage|dose)\b", re.I)
_NAV_HINTS = re.compile(
    r"\b(coordinates?|latitude|longitude|dms|utm|mgrs|bearing|distance|how far|"
    r"waypoints?|navigation|navigate|direction|heading|my position|"
    r"current position|grid reference)\b", re.I)

_TOOL_GROUPS = {
    "vault": {"list_vault_notes", "get_vault_note", "edit_vault_note", "save_note",
              "search_vault_notes"},
    "tasks": {"list_tasks", "create_task", "complete_task", "update_task", "list_due_tasks"},
    "inventory": {"query_inventory", "adjust_inventory", "delete_inventory", "list_low_stock"},
    "incidents": {"create_incident", "resolve_incident", "list_incidents", "update_incident"},
    "checklists": {"read_checklist", "update_checklist", "reset_checklist"},
    "water": {"read_water_log", "log_water_test"},
    "log": {"search_mission_log", "save_log_entry", "update_mission_log", "delete_mission_log"},
    "library": {"get_library_document", "search_library"},
    "live": {"get_live_status"},
    "sitrep": {"get_sitrep", "save_sitrep"},
    "weather": {"get_weather"},
    "defcon": {"get_defcon"},
    "trips": {"list_trips", "start_trip", "check_in_trip", "finish_trip"},
    "astro": {"get_almanac"},
    "power": {"read_power_log", "log_power_entry"},
    "cbrn": {"get_cbrn_status"},
    "nearby": {"nearby_events"},
    "system": {"list_system_directory", "read_system_file", "write_system_file"},
    "calc": {"list_calculators", "calculate"},
    "nav": {"convert_coordinates", "distance_bearing", "list_waypoints", "create_waypoint"},
    "medical": {"list_patients", "get_patient", "list_vitals", "list_medications"},
    "memory": {"remember_fact"},
}


def select_tool_names(cfg: dict, prompt: str) -> set[str] | None:
    """Choose a small intent-specific tool set to protect context/token budget."""
    text = str(prompt or "")
    selected: set[str] = set()
    if _VAULT_HINTS.search(text):
        selected |= _TOOL_GROUPS["vault"]
    if _TASK_HINTS.search(text):
        selected |= _TOOL_GROUPS["tasks"]
    if _INVENTORY_HINTS.search(text):
        selected |= _TOOL_GROUPS["inventory"]
    if _INCIDENT_HINTS.search(text):
        selected |= _TOOL_GROUPS["incidents"]
    if _CHECKLIST_HINTS.search(text):
        selected |= _TOOL_GROUPS["checklists"]
    if _WATER_HINTS.search(text):
        selected |= _TOOL_GROUPS["water"]
    if _WEATHER_HINTS.search(text):
        selected |= _TOOL_GROUPS["weather"]
    if _DEFCON_HINTS.search(text):
        selected |= _TOOL_GROUPS["defcon"]
    if _TRIP_HINTS.search(text):
        selected |= _TOOL_GROUPS["trips"]
    if _MEMORY_HINTS.search(text):
        selected |= _TOOL_GROUPS["memory"]
    if _ASTRO_HINTS.search(text):
        selected |= _TOOL_GROUPS["astro"]
    if _POWER_HINTS.search(text):
        selected |= _TOOL_GROUPS["power"]
    if _CBRN_HINTS.search(text):
        selected |= _TOOL_GROUPS["cbrn"]
    if _NEARBY_HINTS.search(text):
        selected |= _TOOL_GROUPS["nearby"]
    if _LOG_HINTS.search(text):
        selected |= _TOOL_GROUPS["log"]
    if _LIBRARY_HINTS.search(text):
        selected |= _TOOL_GROUPS["library"]
    if _SITREP_HINTS.search(text):
        selected |= _TOOL_GROUPS["sitrep"]
    if _CALC_HINTS.search(text):
        selected |= _TOOL_GROUPS["calc"]
    if _NAV_HINTS.search(text):
        selected |= _TOOL_GROUPS["nav"]
    if cfg.get("medical_tools") and _MEDICAL_HINTS.search(text):
        selected |= _TOOL_GROUPS["medical"]
    if _TOOL_HINTS.search(text):
        selected.add("get_live_status")
    system_intent = bool(cfg.get("system_tools") and _SYSTEM_HINTS.search(text))
    if system_intent:
        selected |= _TOOL_GROUPS["system"]
        if (not re.search(r"\b(?:vault|encrypted) (?:note|notes)\b", text, re.I)
                and re.search(r"\.\w+|\bfile\b|\bfolder\b|\bdirectory\b|[/\\]", text)):
            selected -= _TOOL_GROUPS["vault"]
    if not selected:
        if vault_save_intent(text) or record_write_intent(text):
            selected |= {"save_note", "save_log_entry"}
        elif tools_relevant(text):
            selected |= {"get_live_status", "search_library", "search_mission_log"}
        else:
            return None
    return selected


_SYSTEM_WRITE = re.compile(r"\b(?:write|save|create|append|edit|update|replace|put)\b", re.IGNORECASE)


def system_write_intent(query: str) -> bool:
    return bool(_SYSTEM_WRITE.search(str(query or "")))


_SYSTEM_HINTS = re.compile(
    r"\b(?:file|files|folder|folders|directory|directories|desktop|documents|"
    r"downloads|home directory|path|read .{0,30}file|write .{0,30}file|"
    r"save .{0,30}file|list .{0,30}files?)\b",
    re.IGNORECASE,
)


_RECORD_WRITE = re.compile(
    r"\b(?:add|create|adjust|set|mark|complete|resolve|check|uncheck|tick|log|"
    r"record|save|store|update|change|remove|delete|decrement|increment|consume|consume[ds]?|"
    r"used?|reconcile|restock|remind|schedule|reset|reopen|close)\b",
    re.IGNORECASE,
)


def record_write_intent(query: str) -> bool:
    return bool(_RECORD_WRITE.search(str(query or "")))


_RECORD_HINTS = re.compile(
    r"\b(tasks?|to-?do|inventory|stock|supplies|supply|incidents?|checklists?|"
    r"kits?|gear list|water test|water log|chlorine|mission log|journal|log entr(?:y|ies))\b",
    re.IGNORECASE,
)


def tools_relevant(query: str) -> bool:
    """Whether a turn is likely to need a tool call.

    Tool definitions cost roughly 900 prompt tokens, which dominates
    first-token latency on CPU-only systems. Only attach them when the operator
    asks for live conditions, a library lookup, or a save action.
    """
    text = str(query or "")
    return bool(_TOOL_HINTS.search(text) or _TOOL_ACTIONS.search(text)
                or _RECORD_HINTS.search(text)
                or vault_read_intent(text) or vault_edit_intent(text))


_TIME_HINTS = re.compile(
    r"\b(what time|the time|current time|time is it|what(?:'s| is) the date|today's date|"
    r"what day|utc|zulu|clock|local time|timestamp)\b",
    re.IGNORECASE,
)


def _wants_time_context(query: str) -> bool:
    return bool(_TIME_HINTS.search(str(query or "")))


_NON_WEATHER_HINTS = re.compile(
    r"\b(tasks?|inventory|stock|notes?|vault|log|checklists?|patients?|vitals?|"
    r"waypoints?|trips?|incidents?|files?|library|manuals?|defcon|almanac|sunrise|"
    r"sunset|moon|power|battery|radiation|cbrn|near me|nearby|time|date|clock)\b",
    re.IGNORECASE,
)


def weather_question(query: str) -> bool:
    """True for a pure weather question that can be answered from the cache."""
    text = str(query or "")
    return bool(_WEATHER_HINTS.search(text)) and not _NON_WEATHER_HINTS.search(text)


# Turns that deserve a real local snapshot in context even if the model never
# calls a tool. Read-only and cheap (database reads only).
_LIVE_INFO_HINTS = re.compile(
    r"\b(live|current|currently|right now|now|today|tonight|status|sitrep|brief|"
    r"weather|forecast|temperature|wind|rain|snow|storm|humidity|aqi|air quality|"
    r"alerts?|warnings?|readiness|feeds?|online|offline|sync|conditions|outage|"
    r"where am i|my (?:current )?(?:position|location)|coordinates|threat|intel|"
    r"intelligence|space weather|radiation|kp|defcon)\b",
    re.IGNORECASE,
)


def live_info_question(query: str) -> bool:
    """Whether the turn asks for present conditions worth pre-grounding."""
    return bool(_LIVE_INFO_HINTS.search(str(query or "")))


# Words that mean the operator wants something done, not just the clock.
_ACTION_HINTS = re.compile(
    r"\b(tasks?|inventory|stock|notes?|vault|log|save|record|checklists?|patients?|"
    r"vitals?|waypoints?|trips?|incidents?|files?|library|manuals?|weather|defcon|"
    r"almanac|sunset|sunrise|moon)\b",
    re.IGNORECASE,
)


def time_question(query: str) -> bool:
    """True for a pure clock/date question that can be answered without a model."""
    text = str(query or "")
    return bool(_TIME_HINTS.search(text)) and not _ACTION_HINTS.search(text)


def local_now(tz_name: str = "auto") -> datetime:
    """Current time in the operator's configured zone (system local as fallback)."""
    if tz_name and str(tz_name) != "auto":
        try:
            from zoneinfo import ZoneInfo
            return datetime.now(ZoneInfo(str(tz_name)))
        except Exception:
            pass
    return datetime.now().astimezone()


def time_context(cfg: dict) -> str:
    """Authoritative clock text for the reference-context message."""
    zone = str((cfg or {}).get("timezone") or "auto")
    now = local_now(zone)
    utc = datetime.now(timezone.utc)
    label = now.tzname() or (zone if zone != "auto" else "local")
    return (f"Current local time: {now.strftime('%Y-%m-%d %H:%M:%S')} {label}; "
            f"UTC: {utc.strftime('%Y-%m-%d %H:%M:%SZ')}; weekday: {now.strftime('%A')}. "
            "This clock reading is authoritative for this turn; ignore older times in the conversation.")


def build_messages(db: Database, user_text: str, history: list[dict] | None = None, context: Any = None, images: list | None = None, include_tools: bool | None = None, max_chars: int | None = None, max_messages: int | None = None, meta: dict | None = None, extra_context: str = "", plan_first: bool = False, grounding: Any = None) -> list[dict]:
    cfg = _settings(db)
    if include_tools is None:
        include_tools = bool(cfg.get("tools", True))
    # Keep this message byte-for-byte stable between turns: Ollama caches the
    # common prompt prefix, so a changing timestamp here would force a full
    # prompt re-evaluation every request (tens of seconds on CPU).
    sys = cfg["system_prompt"] or "Your name is Delamain, a local survival assistant."
    sys += (
        "\nWhen giving a live-status, intel, weather or SITREP report, always state the local "
        "weather at the operator's configured position first: temperature, feels-like, condition, "
        "wind/gusts, precipitation and data age. Keep regional/global weather alerts separate, and "
        "never describe stale or global weather as current local conditions. Use get_live_status "
        "or get_sitrep for the values. Never state a numeric temperature, wind speed or condition "
        "that is not present in a tool result or the reference context; if you have no data, say so."
    )
    sys += (
        f"\nYou are Delamain; always identify as Delamain, never as NIGHTWATCH. "
        f"Units: {cfg['units']}. Operator callsign: {cfg['callsign'] or 'unknown'} "
        f"(the person using the console, not you). OPSEC mode: {'on' if cfg['opsec_mode'] else 'off'}."
    )
    if plan_first:
        sys += (
            "\nPLAN MODE: do not perform any action and do not call tools. Reply with a short "
            "numbered plan of the exact steps you would take, naming the records, files or notes "
            "involved and flagging anything destructive or irreversible. Keep it brief. "
            "End with the line 'AWAITING APPROVAL'."
        )
    try:
        memory_rows = db.query("SELECT text FROM assistant_memory ORDER BY id ASC LIMIT 40")
    except Exception:
        memory_rows = []
    memory = [str(r["text"] or "").strip()[:300] for r in memory_rows
              if str(r["text"] or "").strip()]
    if memory:
        sys += ("\nStanding facts the operator chose to remember (authoritative; "
                "do not invent others):\n- " + "\n- ".join(memory))
    if include_tools:
        sys += (
            "\nYou can act on the operator's system with these tools: "
            "get_live_status, get_sitrep (generate the field situation report), "
            "save_sitrep (save a report snapshot to the mission log; approval required), "
            "get_library_document (find a named manual by title; pass "
            "query to focus an excerpt, or page/span to read specific pages), "
            "search_library (topic search), list_vault_notes, get_vault_note and "
            "edit_vault_note (encrypted vault notes; require an unlocked vault), "
            "save_log_entry (plaintext mission log) and save_note (encrypted vault note; "
            "requires an unlocked vault). Use list_vault_notes/get_vault_note whenever the "
            "operator asks to read, retrieve, open, list or show a vault note. Use "
            "edit_vault_note whenever the operator asks to edit, update, append to, revise "
            "or change an existing note. Never call save_note for a read or edit request; "
            "editing must never create a duplicate note. Operator records are available "
            "through search_mission_log, list_tasks/create_task/complete_task, "
            "query_inventory/adjust_inventory, create_incident/resolve_incident, "
            "read_checklist/update_checklist, and read_water_log/log_water_test. Use "
            "read/list/query tools for questions; use create/complete/adjust/resolve/"
            "update/edit/delete/reset/log only when the operator explicitly asks, and report the exact "
            "item and change. Use "
            "get_live_status before answering questions about current conditions and say "
            "how old cached data is. When quoting the document library, cite the document "
            "name and the page or section reported in the tool result (for example "
            "\"Manual — p. 42\"); never invent page numbers, and say when a document has "
            "no page-level index. Call write tools only when the operator asks you to "
            "save/record something. Writes are rate-limited by the server. If none of "
            "these tools fits the job, call discover_tools with a plain-language "
            "description of what you need; matching tools become callable on your next turn."
        )
        if cfg.get("medical_tools"):
            sys += (
                "\nMedical record tools are enabled and are strictly read-only. Verify the patient "
                "identity before discussing details; summarize recorded observations, flag missing "
                "or red-flag data, and recommend qualified medical care. Do not diagnose, prescribe, "
                "or change doses."
            )
        if cfg.get("system_tools"):
            sys += (
                "\nSystem file tools are enabled by the operator (non-sudo). They are restricted "
                "to the configured root; sensitive credential paths are blocked by the server. "
                "Use list_system_directory/read_system_file only when asked to inspect files, and "
                "write_system_file only when explicitly asked to save or edit a file. Report the "
                "exact path and whether an existing file was overwritten."
            )
    msgs = [{"role": "system", "content": sys}]

    kept: list[dict] = []
    budget = max(1200, int(max_chars or 6000))
    message_limit = max(2, int(max_messages or 8))
    candidates: list[dict] = []
    for m in (history or [])[-20:]:
        if not isinstance(m, dict):
            continue
        role = m.get("role")
        content = m.get("content")
        if role not in ("user", "assistant") or not isinstance(content, str) or not content.strip():
            continue
        if cfg.get("history_filter", True) and _history_is_poisoned(m):
            continue
        candidates.append(m)
    for m in reversed(candidates):
        content = str(m.get("content") or "")[:2000]
        if budget - len(content) < 0:
            break
        budget -= len(content)
        kept.append({"role": m.get("role"), "content": content})
        if len(kept) >= message_limit:
            break
    dropped = len(candidates) - len(kept)
    if dropped and isinstance(meta, dict):
        meta["history_trimmed"] = {"dropped": dropped, "kept": len(kept),
                                   "limit": message_limit}
    msgs.extend(reversed(kept))

    # Volatile context is injected only when it can help. When it is absent
    # (the common case) the whole prior conversation remains a cacheable
    # prefix, so a new turn only evaluates the latest question.
    context_parts: list[str] = []
    if _wants_time_context(user_text):
        context_parts.append(time_context(cfg))
    if extra_context:
        context_parts.append(extra_context)
    if grounding:
        context_parts.append(
            "Pre-fetched live status for this turn (real local values: use these instead of "
            "guessing, quote their data ages, and treat them as cached observations, not "
            "calibrated instruments):\n" + _safe_context(grounding))
    ctx = _safe_context(context)
    if ctx:
        context_parts.append("Application context (may be partial/cached; do not treat as live sensor truth):\n" + ctx)
    lib_ctx = ""
    if cfg.get("library_context", True) and _wants_library_context(user_text):
        sources: list[dict] = []
        lib_ctx = _library_context(db, user_text, sources_out=sources)
        if sources and isinstance(meta, dict):
            meta["sources"] = sources
    if lib_ctx:
        context_parts.append(lib_ctx + "\nWhen you use the retrieved library passages above, cite the document name(s) you relied on.")
    if context_parts:
        msgs.append({
            "role": "system",
            "content": (
                "[Reference context for this turn — not part of the operator's message]\n"
                + "\n".join(context_parts)
                + "\n[End reference context]"
            ),
        })
    user_msg = {"role": "user", "content": str(user_text or "")[:8000]}
    b64s = []
    for img in (images or []):
        b = _to_base64_image(img)
        if b:
            b64s.append(b)
    if b64s:
        user_msg["images"] = b64s
    msgs.append(user_msg)
    return msgs


# Read-only field tools. Each wraps an existing server data source, so the
# assistant can act on more of the console without adding write paths.
_FIELD_TOOL_SPECS = [
    {
        "type": "function",
        "function": {
            "name": "get_almanac",
            "description": "Sunrise/sunset, twilight, moon phase and planet positions at the operator's position, with the current time (all event times UTC).",
            "parameters": {"type": "object", "properties": {}, "required": []},
        },
    },
    {
        "type": "function",
        "function": {
            "name": "read_power_log",
            "description": "Recent power readings: battery %, fuel, generator hours, solar kWh, load W and notes.",
            "parameters": {
                "type": "object",
                "properties": {
                    "limit": {"type": "integer"},
                    "days": {"type": "integer", "description": "Only entries from the last N days."},
                },
                "required": [],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "get_cbrn_status",
            "description": "CBRN picture: local dose, public radiation reports, Kp/space weather, volcanic and hazard counts, air quality.",
            "parameters": {"type": "object", "properties": {}, "required": []},
        },
    },
    {
        "type": "function",
        "function": {
            "name": "nearby_events",
            "description": "Cached intel events within a radius of the operator position, nearest first with source and age.",
            "parameters": {
                "type": "object",
                "properties": {
                    "radius_km": {"type": "number", "description": "Search radius in km (default 50)."},
                    "limit": {"type": "integer"},
                },
                "required": [],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "get_weather",
            "description": "Cached local weather and 3-day forecast at the configured position, with data age.",
            "parameters": {"type": "object", "properties": {}, "required": []},
        },
    },
    {
        "type": "function",
        "function": {
            "name": "get_defcon",
            "description": "Current DEFCON level, readiness, commands and market signals from the cached public threat picture.",
            "parameters": {"type": "object", "properties": {}, "required": []},
        },
    },
    {
        "type": "function",
        "function": {
            "name": "list_trips",
            "description": "Trip plans with status, check-in deadlines and overdue alerts.",
            "parameters": {
                "type": "object",
                "properties": {
                    "status": {"type": "string", "description": "Filter: ACTIVE, PLANNED, FINISHED or CANCELLED."},
                    "limit": {"type": "integer"},
                },
                "required": [],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "list_low_stock",
            "description": "Inventory items at or below their minimum quantity, most short first.",
            "parameters": {
                "type": "object",
                "properties": {"limit": {"type": "integer"}},
                "required": [],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "list_due_tasks",
            "description": "Open tasks that have a due date, soonest first, with overdue flags.",
            "parameters": {
                "type": "object",
                "properties": {
                    "days": {"type": "integer", "description": "Only tasks due within this many days (overdue always included)."},
                },
                "required": [],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "search_vault_notes",
            "description": "Search the encrypted vault notes by text. Requires an unlocked vault.",
            "parameters": {
                "type": "object",
                "properties": {
                    "query": {"type": "string"},
                    "limit": {"type": "integer"},
                },
                "required": ["query"],
            },
        },
    },
]


_MEMORY_TOOL_SPEC = {
    "type": "function",
    "function": {
        "name": "remember_fact",
        "description": ("Propose a standing fact to remember across chats (e.g. team roles, "
                        "call sign, allergies, base location). The operator must confirm it."),
        "parameters": {
            "type": "object",
            "properties": {
                "text": {"type": "string", "description": "One short, self-contained fact."},
            },
            "required": ["text"],
        },
    },
}


_FIELD_WRITE_TOOL_SPECS = [
    {
        "type": "function",
        "function": {
            "name": "log_power_entry",
            "description": "Record a power reading (battery %, fuel, generator hours, solar kWh, load W). Operator approval required.",
            "parameters": {
                "type": "object",
                "properties": {
                    "battery_pct": {"type": "number"},
                    "fuel_l": {"type": "number"},
                    "generator_hours": {"type": "number"},
                    "solar_kwh": {"type": "number"},
                    "load_w": {"type": "number"},
                    "note": {"type": "string"},
                },
                "required": [],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "start_trip",
            "description": "Start a planned trip by id or exact name. Operator approval required.",
            "parameters": {
                "type": "object",
                "properties": {"trip_id": {"type": "integer"}, "name": {"type": "string"}},
                "required": [],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "check_in_trip",
            "description": "Record a local check-in for an active trip by id or exact name. Operator approval required; no contact is notified.",
            "parameters": {
                "type": "object",
                "properties": {"trip_id": {"type": "integer"}, "name": {"type": "string"}},
                "required": [],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "finish_trip",
            "description": "Finish an active trip by id or exact name. Operator approval required.",
            "parameters": {
                "type": "object",
                "properties": {"trip_id": {"type": "integer"}, "name": {"type": "string"}},
                "required": [],
            },
        },
    },
]


def tool_specs(cfg: dict | None = None) -> list[dict]:
    """Local tools Delamain may call. Write tools are rate-limited server-side.

    Descriptions are intentionally short: tool schemas are sent with the prompt
    and cost prefill time on CPU. Keep just enough for the model to choose well.
    """
    specs = [
        {
            "type": "function",
            "function": {
                "name": "get_live_status",
                "description": (
                    "Cached operational picture: local weather, feeds, air quality, space "
                    "weather, alerts, readiness, sync. Use before current-condition "
                    "questions and report how old the data is."
                ),
                "parameters": {"type": "object", "properties": {}, "required": []},
            },
        },
        {
            "type": "function",
            "function": {
                "name": "get_sitrep",
                "description": (
                    "Generate the current field SITREP from local data: stance, readiness, "
                    "threat, nearby events, recommended actions, tasks, incidents and "
                    "supplies. Read-only. Use for situation-report or brief requests."
                ),
                "parameters": {
                    "type": "object",
                    "properties": {
                        "max_chars": {"type": "integer", "description": "Max brief characters (default 6000)."},
                    },
                    "required": [],
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "save_sitrep",
                "description": (
                    "Save a server-generated SITREP snapshot to the mission log. Requires "
                    "operator approval; undo is available. Never write the report yourself."
                ),
                "parameters": {
                    "type": "object",
                    "properties": {
                        "note": {"type": "string", "description": "Optional operator note appended to the entry."},
                    },
                    "required": [],
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "get_library_document",
                "description": (
                    "Find a manual/document by title and return an excerpt with page or "
                    "section citations. Tolerates partial or misspelled titles. Pass query "
                    "to focus the excerpt, or page/span to read specific pages. Scanned "
                    "PDFs are OCR'd on demand when tesseract and pdftoppm are installed."
                ),
                "parameters": {
                    "type": "object",
                    "properties": {
                        "title": {"type": "string", "description": "Document title or filename."},
                        "query": {"type": "string", "description": "Optional topic to focus the excerpt."},
                        "max_chars": {"type": "integer", "description": "Max excerpt characters (default 4000)."},
                        "page": {"type": "integer", "description": "Optional 1-based page or section to read."},
                        "span": {"type": "integer", "description": "Pages to read from page (default 1, max 20)."},
                    },
                    "required": ["title"],
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "search_library",
                "description": ("Search the indexed offline document library for a topic. "
                                "If a hit has no snippet, call get_library_document with its "
                                "title to extract or OCR the text."),
                "parameters": {
                    "type": "object",
                    "properties": {
                        "query": {"type": "string", "description": "Search terms."},
                        "category": {"type": "string", "description": "Optional category, e.g. MANUALS, MEDICAL."},
                    },
                    "required": ["query"],
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "list_vault_notes",
                "description": "List encrypted vault notes by title/tag/date. Requires an unlocked vault.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "limit": {"type": "integer", "description": "Maximum notes to list (default 30)."},
                    },
                    "required": [],
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "get_vault_note",
                "description": (
                    "Read a specific encrypted vault note by title or id. Use this when asked to "
                    "retrieve, read, open or show a note. Never save a new note for a read request."
                ),
                "parameters": {
                    "type": "object",
                    "properties": {
                        "title": {"type": "string", "description": "Note title or distinctive words."},
                        "id": {"type": "integer", "description": "Note id if known."},
                    },
                    "required": [],
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "search_mission_log",
                "description": "Search or list mission-log entries. Use for past logs, journals and events.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "query": {"type": "string", "description": "Search text; omit to list recent entries."},
                        "category": {"type": "string", "description": "Optional category filter."},
                        "limit": {"type": "integer", "description": "Max entries (default 10, max 30)."},
                    },
                    "required": [],
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "list_tasks",
                "description": "List open, completed or all tasks.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "status": {"type": "string", "description": "open, done or all (default open)."},
                        "limit": {"type": "integer", "description": "Max tasks (default 15)."},
                    },
                    "required": [],
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "create_task",
                "description": "Create a task when explicitly asked. Report the new task id.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "title": {"type": "string", "description": "Task title."},
                        "detail": {"type": "string", "description": "Optional details."},
                        "priority": {"type": "string", "description": "IMMEDIATE, PRIORITY or ROUTINE."},
                        "due": {"type": "string", "description": "Optional due date/time."},
                        "category": {"type": "string", "description": "Optional category."},
                        "recurrence": {"type": "string", "description": "Optional recurrence note."},
                    },
                    "required": ["title"],
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "complete_task",
                "description": "Mark an existing task complete by id or title.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "id": {"type": "integer", "description": "Task id if known."},
                        "title": {"type": "string", "description": "Task title or distinctive words."},
                    },
                    "required": [],
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "query_inventory",
                "description": "Query inventory; filter low stock or items expiring soon.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "query": {"type": "string", "description": "Name/category/location search."},
                        "low_only": {"type": "boolean", "description": "Only items at/below minimum."},
                        "expiring_days": {"type": "integer", "description": "Only items expiring within N days."},
                        "limit": {"type": "integer", "description": "Max items (default 25)."},
                    },
                    "required": [],
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "adjust_inventory",
                "description": "Adjust stock quantity or fields; creates the item only when explicitly adding a new one.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "id": {"type": "integer", "description": "Inventory id if known."},
                        "name": {"type": "string", "description": "Existing item name, or new item name."},
                        "delta": {"type": "number", "description": "Change in quantity, e.g. -2 or 5."},
                        "qty": {"type": "number", "description": "Set an absolute quantity."},
                        "unit": {"type": "string", "description": "Optional unit."},
                        "category": {"type": "string", "description": "Optional category."},
                        "min_qty": {"type": "number", "description": "Optional minimum level."},
                        "location": {"type": "string", "description": "Optional storage location."},
                        "notes": {"type": "string", "description": "Optional notes."},
                        "expires": {"type": "string", "description": "Optional expiry (YYYY-MM or YYYY-MM-DD)."},
                    },
                    "required": [],
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "create_incident",
                "description": "Create an incident report when explicitly asked.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "title": {"type": "string", "description": "Incident title."},
                        "detail": {"type": "string", "description": "Details."},
                        "severity": {"type": "string", "description": "CRITICAL, WARNING, ALERT or INFO."},
                        "category": {"type": "string", "description": "Optional category."},
                        "lat": {"type": "number", "description": "Optional latitude."},
                        "lon": {"type": "number", "description": "Optional longitude."},
                    },
                    "required": ["title"],
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "resolve_incident",
                "description": "Resolve an open incident by id or title.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "id": {"type": "integer", "description": "Incident id if known."},
                        "title": {"type": "string", "description": "Incident title or distinctive words."},
                        "resolution": {"type": "string", "description": "Optional resolution note."},
                    },
                    "required": [],
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "read_checklist",
                "description": "Read checklist kits and item completion state.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "kit_id": {"type": "string", "description": "Kit id or name; omit for all kits."},
                        "kit_name": {"type": "string", "description": "Kit name if id is unknown."},
                    },
                    "required": [],
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "update_checklist",
                "description": "Check or uncheck a checklist item by kit and item id/text.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "kit_id": {"type": "string", "description": "Kit id or name."},
                        "item_id": {"type": "string", "description": "Item id if known."},
                        "item_text": {"type": "string", "description": "Item text or distinctive words."},
                        "checked": {"type": "boolean", "description": "True to check, false to uncheck."},
                    },
                    "required": ["kit_id"],
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "read_water_log",
                "description": "Read recent water tests with chlorine status.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "limit": {"type": "integer", "description": "Max entries (default 10)."},
                        "days": {"type": "integer", "description": "Only entries from the last N days."},
                    },
                    "required": [],
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "log_water_test",
                "description": "Log a water test when explicitly asked.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "source": {"type": "string", "description": "Water source."},
                        "volume_l": {"type": "number", "description": "Volume in litres."},
                        "method": {"type": "string", "description": "Test or treatment method."},
                        "chlorine_ppm": {"type": "number", "description": "Free chlorine ppm."},
                        "note": {"type": "string", "description": "Optional note."},
                    },
                    "required": [],
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "edit_vault_note",
                "description": (
                    "Edit an existing encrypted vault note by id or title. Use when asked to "
                    "edit, update, append to, revise or change a note. Never creates a new note."
                ),
                "parameters": {
                    "type": "object",
                    "properties": {
                        "id": {"type": "integer", "description": "Existing note id if known."},
                        "title": {"type": "string", "description": "Existing note title or distinctive words."},
                        "new_title": {"type": "string", "description": "Optional replacement title."},
                        "body": {"type": "string", "description": "Optional replacement body."},
                        "append": {"type": "string", "description": "Optional text to append to the existing body."},
                        "tags": {"type": "string", "description": "Optional replacement tags."},
                    },
                    "required": [],
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "list_calculators",
                "description": "List built-in calculators, optionally filtered by group or exact name.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "name": {"type": "string", "description": "Exact calculator name for field details."},
                        "group": {"type": "string", "description": "Optional group, e.g. WEATHER or MEDICAL."},
                    },
                    "required": [],
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "calculate",
                "description": "Run a built-in calculator by name with a parameters object. Use list_calculators if unsure.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "name": {"type": "string", "description": "Calculator name, e.g. wind_chill_c."},
                        "parameters": {"type": "object", "description": "Calculator field values."},
                    },
                    "required": ["name"],
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "convert_coordinates",
                "description": "Convert decimal latitude/longitude to DD, DMS, UTM and MGRS.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "lat": {"type": "number", "description": "Latitude in decimal degrees."},
                        "lon": {"type": "number", "description": "Longitude in decimal degrees."},
                    },
                    "required": ["lat", "lon"],
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "distance_bearing",
                "description": "Distance, initial bearing, cardinal direction and midpoint between two points. Omit start to use operator position.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "lat1": {"type": "number", "description": "Optional start latitude."},
                        "lon1": {"type": "number", "description": "Optional start longitude."},
                        "lat2": {"type": "number", "description": "Destination latitude."},
                        "lon2": {"type": "number", "description": "Destination longitude."},
                    },
                    "required": ["lat2", "lon2"],
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "list_waypoints",
                "description": "List/search waypoints; optionally only those within a radius of the operator.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "query": {"type": "string", "description": "Optional name/type/note search."},
                        "radius_km": {"type": "number", "description": "Optional radius from operator position."},
                        "limit": {"type": "integer", "description": "Max waypoints (default 25)."},
                    },
                    "required": [],
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "create_waypoint",
                "description": "Create a waypoint when explicitly asked. Requires operator approval.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "name": {"type": "string", "description": "Waypoint name."},
                        "lat": {"type": "number", "description": "Latitude."},
                        "lon": {"type": "number", "description": "Longitude."},
                        "ele": {"type": "number", "description": "Optional elevation."},
                        "type": {"type": "string", "description": "Optional type, e.g. CAMP, WATER, HAZARD."},
                        "note": {"type": "string", "description": "Optional note."},
                    },
                    "required": ["name", "lat", "lon"],
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "update_task",
                "description": "Edit an existing task: title, detail, priority, due, category, recurrence, or done/reopen.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "id": {"type": "integer", "description": "Task id if known."},
                        "title": {"type": "string", "description": "Existing task title or distinctive words."},
                        "new_title": {"type": "string", "description": "Optional replacement title."},
                        "detail": {"type": "string", "description": "Optional replacement details."},
                        "priority": {"type": "string", "description": "IMMEDIATE, PRIORITY or ROUTINE."},
                        "due": {"type": "string", "description": "Optional due date/time; empty clears."},
                        "category": {"type": "string", "description": "Optional category."},
                        "recurrence": {"type": "string", "description": "Optional recurrence note."},
                        "done": {"type": "boolean", "description": "True to complete, false to reopen."},
                    },
                    "required": [],
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "list_incidents",
                "description": "List open, resolved or all incidents.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "status": {"type": "string", "description": "open, resolved or all (default open)."},
                        "severity": {"type": "string", "description": "Optional severity filter."},
                        "limit": {"type": "integer", "description": "Max incidents (default 20)."},
                    },
                    "required": [],
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "update_incident",
                "description": "Edit an incident's title, detail, severity, category, coordinates or resolved state.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "id": {"type": "integer", "description": "Incident id if known."},
                        "title": {"type": "string", "description": "Existing incident title or distinctive words."},
                        "new_title": {"type": "string", "description": "Optional replacement title."},
                        "detail": {"type": "string", "description": "Optional replacement detail."},
                        "severity": {"type": "string", "description": "CRITICAL, WARNING, ALERT or INFO."},
                        "category": {"type": "string", "description": "Optional category."},
                        "lat": {"type": "number", "description": "Optional latitude."},
                        "lon": {"type": "number", "description": "Optional longitude."},
                        "resolved": {"type": "boolean", "description": "True to resolve, false to reopen."},
                    },
                    "required": [],
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "update_mission_log",
                "description": "Edit a mission-log entry by id. Search the log first to get the id.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "id": {"type": "integer", "description": "Mission log entry id."},
                        "title": {"type": "string", "description": "Optional replacement title."},
                        "body": {"type": "string", "description": "Optional replacement body."},
                        "category": {"type": "string", "description": "Optional category."},
                        "tags": {"type": "string", "description": "Optional tags."},
                    },
                    "required": ["id"],
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "delete_mission_log",
                "description": "Delete a mission-log entry by id. Requires approval; undo is available.",
                "parameters": {
                    "type": "object",
                    "properties": {"id": {"type": "integer", "description": "Mission log entry id."}},
                    "required": ["id"],
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "delete_inventory",
                "description": "Delete an inventory item by id or name. Requires approval; undo is available.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "id": {"type": "integer", "description": "Inventory id if known."},
                        "name": {"type": "string", "description": "Inventory item name."},
                    },
                    "required": [],
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "reset_checklist",
                "description": "Reset all checked state for one checklist kit. Requires approval; undo is available.",
                "parameters": {
                    "type": "object",
                    "properties": {"kit_id": {"type": "string", "description": "Kit id or name."}},
                    "required": ["kit_id"],
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "save_log_entry",
                "description": "Save a short note to the plaintext mission log when asked to record/log something.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "title": {"type": "string", "description": "Short title."},
                        "body": {"type": "string", "description": "Note body."},
                        "category": {"type": "string", "description": "Optional category, e.g. GENERAL, MEDICAL, WATER."},
                    },
                    "required": ["title", "body"],
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": "save_note",
                "description": "Save an encrypted vault note when explicitly asked (vault must be unlocked).",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "title": {"type": "string", "description": "Short title."},
                        "body": {"type": "string", "description": "Note body."},
                        "tags": {"type": "string", "description": "Optional comma-separated tags."},
                    },
                    "required": ["title", "body"],
                },
            },
        },
    ]
    if cfg and cfg.get("system_tools"):
        specs.extend([
            {
                "type": "function",
                "function": {
                    "name": "list_system_directory",
                    "description": (
                        "List files and folders outside the app under the operator-configured "
                        "system-tools root. Non-sudo; read-only."
                    ),
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "path": {"type": "string", "description": "Directory path, relative to the root or absolute within it."},
                            "limit": {"type": "integer", "description": "Max entries (default 200)."},
                        },
                        "required": [],
                    },
                },
            },
            {
                "type": "function",
                "function": {
                    "name": "read_system_file",
                    "description": (
                        "Read a text file or supported document outside the app under the "
                        "configured root (txt, md, html, pdf, epub, docx, odt). Converts to "
                        "UTF-8 text with replacement characters for undecodable bytes. "
                        "Non-sudo; sensitive credential paths are blocked."
                    ),
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "path": {"type": "string", "description": "File path, relative to the root or absolute within it."},
                            "max_chars": {"type": "integer", "description": "Max characters to return (default 6000)."},
                        },
                        "required": ["path"],
                    },
                },
            },
            {
                "type": "function",
                "function": {
                    "name": "write_system_file",
                    "description": (
                        "Write a text file outside the app under the configured root. "
                        "Use only when the operator explicitly asks to save or edit a file. "
                        "Existing files require overwrite=true and are backed up first."
                    ),
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "path": {"type": "string", "description": "File path, relative to the root or absolute within it."},
                            "content": {"type": "string", "description": "Text content to write."},
                            "overwrite": {"type": "boolean", "description": "Required to replace an existing file."},
                            "append": {"type": "boolean", "description": "Append instead of replacing."},
                        },
                        "required": ["path", "content"],
                    },
                },
            },
        ])
    if cfg and cfg.get("medical_tools"):
        specs.extend([
            {
                "type": "function",
                "function": {
                    "name": "list_patients",
                    "description": "Read-only patient list/search. Not a diagnosis or prescription.",
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "query": {"type": "string", "description": "Callsign/name/allergy/med/note search."},
                            "triage": {"type": "string", "description": "Optional triage filter."},
                            "status": {"type": "string", "description": "Optional status filter."},
                            "limit": {"type": "integer", "description": "Max patients (default 20)."},
                        },
                        "required": [],
                    },
                },
            },
            {
                "type": "function",
                "function": {
                    "name": "get_patient",
                    "description": "Read a patient record with recent vitals/medications. Read-only; verify identity and do not diagnose or prescribe.",
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "patient_id": {"type": "integer", "description": "Patient id if known."},
                            "callsign": {"type": "string", "description": "Patient callsign."},
                            "name": {"type": "string", "description": "Patient name."},
                            "include_vitals": {"type": "boolean", "description": "Include recent vitals (default true)."},
                            "include_meds": {"type": "boolean", "description": "Include medication history (default true)."},
                            "limit": {"type": "integer", "description": "Max vitals/med rows each (default 6)."},
                        },
                        "required": [],
                    },
                },
            },
            {
                "type": "function",
                "function": {
                    "name": "list_vitals",
                    "description": "Read a patient's vitals history. Read-only; not a diagnosis.",
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "patient_id": {"type": "integer", "description": "Patient id if known."},
                            "callsign": {"type": "string", "description": "Patient callsign."},
                            "name": {"type": "string", "description": "Patient name."},
                            "limit": {"type": "integer", "description": "Max rows (default 15 for vitals, 10 for medications)."},
                        },
                        "required": [],
                    },
                },
            },
            {
                "type": "function",
                "function": {
                    "name": "list_medications",
                    "description": "Read a patient's medication history. Read-only; do not prescribe or change doses.",
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "patient_id": {"type": "integer", "description": "Patient id if known."},
                            "callsign": {"type": "string", "description": "Patient callsign."},
                            "name": {"type": "string", "description": "Patient name."},
                            "limit": {"type": "integer", "description": "Max rows (default 15 for vitals, 10 for medications)."},
                        },
                        "required": [],
                    },
                },
            },
        ])
    return specs + _FIELD_TOOL_SPECS + _FIELD_WRITE_TOOL_SPECS + [_MEMORY_TOOL_SPEC]


# ------------------------------------------------------------ tool discovery
# The intent regexes in select_tool_names() keep the default tool payload small,
# but they miss paraphrases ("what's running low?"). discover_tools lets the
# model ask for tools by describing the job itself; matches are appended to the
# live payload and are callable on the next round.
DISCOVER_TOOL_SPEC = {
    "type": "function",
    "function": {
        "name": "discover_tools",
        "description": (
            "Find extra local tools by describing the job in plain language "
            "(for example: 'check inventory' or 'convert coordinates'). "
            "Matching tools become callable on your next turn."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "query": {"type": "string", "description": "What you need to do."},
            },
            "required": ["query"],
        },
    },
}

_DISCOVER_MAX_CALLS = 2
_DISCOVER_MAX_TOOLS = 12
_TOOL_STOPWORDS = {
    "the", "and", "for", "with", "from", "that", "this", "what", "when", "where",
    "which", "need", "want", "can", "you", "your", "please", "about", "into",
    "get", "use", "using", "tool", "tools", "find", "show", "tell", "give",
    "help", "how", "why", "all", "any", "some", "are", "was", "were", "has",
    "have", "had", "will", "would", "could", "should", "i", "my", "me", "it",
    "its", "of", "to", "in", "on", "at", "is", "do", "does", "did", "a", "an",
    "something", "anything", "there", "them", "they", "their", "now", "just",
}


def tool_catalog(cfg: dict) -> list[dict]:
    """Name + description for every tool this configuration may offer."""
    out: list[dict] = []
    for spec in tool_specs(cfg):
        fn = spec.get("function") or {}
        name = str(fn.get("name") or "").strip()
        if not name:
            continue
        out.append({"name": name, "description": str(fn.get("description") or "")})
    return out


def discover_tools(cfg: dict, query: str, limit: int = 6) -> dict:
    """Rank the local tool catalog against a plain-language description."""
    q = str(query or "").strip()
    tokens = [t for t in re.findall(r"[a-z0-9]+", q.lower())
              if len(t) >= 3 and t not in _TOOL_STOPWORDS]
    scored: list[tuple[int, str, str]] = []
    for item in tool_catalog(cfg):
        name = item["name"]
        plain_words = name.split("_")
        plain = " ".join(plain_words)
        desc = item["description"].lower()
        score = 0
        if q and q.lower() in plain:
            score += 10
        for tok in tokens:
            if tok in plain_words:
                score += 6
            elif tok in plain:
                score += 4
            if tok in desc:
                score += 2
        for group, names in _TOOL_GROUPS.items():
            if name in names and any(tok in group for tok in tokens):
                score += 3
        if score:
            scored.append((score, name, item["description"]))
    scored.sort(key=lambda row: (-row[0], row[1]))
    picks = [{"name": n, "description": d} for _, n, d in scored[:max(1, limit)]]
    out: dict = {"query": q, "tools": picks, "matched": len(scored), "ok": bool(picks)}
    if not picks:
        out["error"] = "No tool matched that description. Try a simpler verb or a group name."
        out["groups"] = sorted(_TOOL_GROUPS)
    return out


def _tool_names_in(tools: list[dict] | None) -> set[str]:
    return {str((s.get("function") or {}).get("name") or "") for s in (tools or [])}


def _discover_and_expand(cfg: dict, args: dict, payload: dict, budget: dict) -> dict:
    """Run discover_tools and add the matched specs to the live request payload."""
    calls = int(budget.get("discover", 0) or 0)
    if calls >= _DISCOVER_MAX_CALLS:
        return {"ok": False, "error": f"Tool discovery is limited to {_DISCOVER_MAX_CALLS} calls per request."}
    budget["discover"] = calls + 1
    result = discover_tools(cfg, str((args or {}).get("query") or ""))
    existing = _tool_names_in(payload.get("tools"))
    specs = {str((s.get("function") or {}).get("name") or ""): s for s in tool_specs(cfg)}
    added: list[str] = []
    for item in result.get("tools") or []:
        name = str(item.get("name") or "")
        if not name or name in existing or name not in specs:
            continue
        if len(existing) >= _DISCOVER_MAX_TOOLS:
            result["capped"] = True
            break
        payload.setdefault("tools", []).append(specs[name])
        existing.add(name)
        added.append(name)
    result["added"] = added
    return result


def _tool_call_args(tc: dict) -> tuple[str, dict]:
    fn = (tc or {}).get("function") or {}
    name = str(fn.get("name") or "").strip()
    args = fn.get("arguments")
    if isinstance(args, str):
        try:
            args = json.loads(args)
        except Exception:
            args = {}
    if not isinstance(args, dict):
        args = {}
    return name, args


def _tool_fallback_text(events: list[dict]) -> str:
    """Extract readable text from a successful vault tool result.

    Small models sometimes return an empty content field after a tool call.
    Rather than surfacing an empty answer, read the note/list back directly.
    """
    for event in reversed(events or []):
        result = event.get("result") if isinstance(event, dict) else None
        if not isinstance(result, dict):
            continue
        note = result.get("note")
        if isinstance(note, dict) and note.get("body"):
            return f"**{note.get('title') or 'Vault note'}**\n\n{note['body']}"
        notes = result.get("notes")
        if isinstance(notes, list) and notes:
            return "Encrypted vault notes:\n\n" + "\n".join(
                f"- **{n.get('title')}** — updated {n.get('updated')}"
                for n in notes[:30] if isinstance(n, dict)
            )
        if result.get("ok"):
            for key in ("id", "task", "incident", "item"):
                value = result.get(key)
                if key == "id" and value:
                    return f"Completed {event.get('name', 'tool')} (#{value})."
                if isinstance(value, dict) and value.get("id"):
                    return f"Completed {event.get('name', 'tool')} (#{value['id']})."
    errors = []
    for event in reversed(events or []):
        result = event.get("result") if isinstance(event, dict) else None
        if isinstance(result, dict) and result.get("error"):
            errors.append(str(result["error"])[:300])
    if errors:
        return "I couldn't complete that request: " + "; ".join(errors[:2])
    return ""


def _tool_result_text(result: Any) -> str:
    try:
        text = json.dumps(result, ensure_ascii=False, default=str)
    except Exception:
        text = str(result)
    return text[:6000]


def _tools_for_turn(cfg: dict, prompt: str, tool_executor) -> list[dict] | None:
    """Decide which tool definitions this turn gets.

    Intent regexes pick a small starting set; discover_tools is always offered
    in auto mode so the model can pull in anything the regexes missed.
    """
    if not tool_executor or not cfg.get("tools", True):
        return None
    names = set(select_tool_names(cfg, prompt) or set())
    names.add("discover_tools")
    specs = [spec for spec in tool_specs(cfg)
             if spec["function"]["name"] in names]
    if not any((s.get("function") or {}).get("name") == "discover_tools" for s in specs):
        specs.append(DISCOVER_TOOL_SPEC)
    if vault_read_only_intent(prompt) or vault_edit_intent(prompt):
        specs = [spec for spec in specs
                 if spec["function"]["name"] not in ("save_note", "save_log_entry")]
    return specs

def _chat_request(db: Database, prompt: str, history: list[dict] | None = None, context: Any = None, model: str | None = None, think: bool | None = None, stream: bool = False, images: list | None = None, tools: list | None = None, plan_first: bool = False, grounding: Any = None):
    cfg = _settings(db)
    if not cfg["enabled"]:
        raise ValueError("Assistant is disabled in settings.")
    use_model = (model or cfg["model"]).strip()
    if not use_model:
        raise ValueError("No Ollama model configured. Set assistant/ollama model in Settings.")
    use_think = bool(cfg.get("think", False)) if think is None else bool(think)
    # Tool schemas and tool results need headroom. A 4096-token context can be
    # completely consumed by the prompt before the model can emit a final
    # answer, which shows up as "truncated" or empty content. Raise the
    # effective context floor only for turns that actually carry tools.
    num_ctx = int(cfg["num_ctx"])
    if tools and len(tools) > 1 and num_ctx < 8192:
        num_ctx = 8192
    # Keep the chat history inside the model's context window. ~2.6 chars per
    # token is a conservative CPU-model estimate; the system prompt/tools and
    # the answer need the rest of the window.
    history_chars = max(1200, min(14000, int(num_ctx * 2.6)))
    history_messages = 8 if num_ctx < 8192 else 16
    meta: dict = {}
    if plan_first:
        meta["plan"] = True
    extra_context = ""
    if images:
        caps = model_capabilities(db, use_model)
        if not caps.get("vision"):
            ocr_text = ocr_images(images)
            # A text-only model cannot consume image payloads at all.
            images = []
            if ocr_text:
                meta["ocr_used"] = True
                extra_context = (
                    "[Text read locally with OCR from the operator's attached image(s); "
                    "the selected model cannot see images]\n" + ocr_text
                )
            else:
                extra_context = (
                    "[The operator attached image(s), but the selected model cannot see "
                    "images and local OCR produced no text. Ask them to paste the text or "
                    "choose a vision model.]"
                )
    messages = build_messages(db, prompt, history=history, context=context,
                              images=images, include_tools=bool(tools),
                              max_chars=history_chars,
                              max_messages=history_messages, meta=meta,
                              extra_context=extra_context, plan_first=plan_first,
                              grounding=grounding)
    payload = {
        "model": use_model,
        "messages": messages,
        "stream": bool(stream),
        "think": use_think,
        "keep_alive": cfg["keep_alive"],
        "options": {"temperature": cfg["temperature"], "num_ctx": num_ctx, "num_predict": cfg["max_tokens"]},
    }
    if tools and cfg.get("tools", True):
        payload["tools"] = tools
    return cfg, use_model, payload, meta


def chat(db: Database, prompt: str, history: list[dict] | None = None, context: Any = None, model: str | None = None, think: bool | None = None, images: list | None = None, tool_executor=None, interactive_confirm: bool = False, plan_first: bool = False, grounding: Any = None) -> dict:
    cfg = _settings(db)
    tools = None if plan_first else _tools_for_turn(cfg, prompt, tool_executor)
    use_tools = bool(tools)
    cfg, use_model, payload, meta = _chat_request(db, prompt, history=history, context=context, model=model, think=think, stream=False, images=images, tools=tools, plan_first=plan_first, grounding=grounding)

    messages = payload["messages"]
    tool_events: list[dict] = []
    budget: dict = {}
    data: dict = {}
    content = ""
    all_content = ""
    thinking_text = ""
    for _round in range(4):
        resp = requests.post(f"{cfg['base_url']}/api/chat", headers=UA, data=json.dumps(payload), timeout=cfg["timeout"])
        resp.raise_for_status()
        data = resp.json() if resp.content else {}
        if isinstance(data, dict) and data.get("error"):
            err_text = str(data.get("error"))
            if payload.get("tools") and "tool" in err_text.lower():
                # Model/daemon does not support tool calling; retry without tools.
                payload.pop("tools", None)
                continue
            raise RuntimeError(err_text[:400])
        msg = (data.get("message") or {}) if isinstance(data, dict) else {}
        content = ""
        thinking_text = ""
        if isinstance(msg, dict):
            content = msg.get("content") or ""
            thinking_text = msg.get("thinking") or ""
        if str(content or "").strip():
            all_content = (all_content.rstrip() + "\n\n" + str(content).strip()).strip() if all_content else str(content).strip()
        calls = msg.get("tool_calls") if isinstance(msg, dict) else None
        if calls and use_tools:
            messages.append({"role": "assistant", "content": str(content or ""), "tool_calls": calls})
            for tc in list(calls)[:4]:
                name, args = _tool_call_args(tc)
                if name == "discover_tools":
                    out = _discover_and_expand(cfg, args, payload, budget)
                elif not interactive_confirm and name in CONFIRMABLE_TOOLS:
                    out = {"ok": False, "error": "This write requires the interactive confirmation flow. Use the streaming chat UI."}
                else:
                    try:
                        out = tool_executor(name, args)
                    except Exception as e:
                        out = {"ok": False, "error": f"{type(e).__name__}: {str(e)[:300]}"}
                tool_events.append({"name": name, "args": args, "result": out})
                messages.append({"role": "tool", "tool_name": name, "content": _tool_result_text(out)})
            payload["messages"] = messages
            continue
        break
    # Preserve text the model emitted before a tool call, not just the final round.
    if all_content.strip():
        content = all_content
    # Qwen 3.5 / thinking models may return useful text in `thinking` when `content` is empty.
    if not str(content).strip() and str(thinking_text).strip():
        content = str(thinking_text).strip()
    if not str(content).strip() and isinstance(data, dict) and data.get("response"):
        content = str(data.get("response"))
    if not str(content).strip() and tool_events:
        content = _tool_fallback_text(tool_events)
    thinking_text = str(thinking_text or "").strip()
    done_reason = data.get("done_reason") if isinstance(data, dict) else None
    truncated = done_reason == "length"
    if not str(content).strip() and truncated:
        content = ("The model hit the token limit before producing a response. "
                   "Increase Context tokens (8192+) or Max reply tokens in Settings.")
    return {
        "ok": True,
        "model": data.get("model") or use_model,
        "content": str(content or ""),
        "thinking_present": bool(thinking_text),
        "thinking": thinking_text[:12000] if thinking_text else "",
        "done": bool(data.get("done", True)) if isinstance(data, dict) else True,
        "done_reason": done_reason,
        "truncated": truncated,
        "note": "Response truncated at the token limit. Increase Context tokens or Max reply tokens in Settings." if truncated else "",
        "total_duration": data.get("total_duration") if isinstance(data, dict) else None,
        "eval_count": data.get("eval_count") if isinstance(data, dict) else None,
        "eval_duration": data.get("eval_duration") if isinstance(data, dict) else None,
        "prompt_eval_count": data.get("prompt_eval_count") if isinstance(data, dict) else None,
        "prompt_eval_duration": data.get("prompt_eval_duration") if isinstance(data, dict) else None,
        "tools": tool_events,
        "sources": meta.get("sources") or [],
        "ocr_used": bool(meta.get("ocr_used")),
        "plan": bool(meta.get("plan")),
        "history_trimmed": meta.get("history_trimmed"),
        "created_at": utcnow(),
    }


def chat_stream(db: Database, prompt: str, history: list[dict] | None = None, context: Any = None, model: str | None = None, think: bool | None = None, images: list | None = None, tool_executor=None, tool_preflight=None, plan_first: bool = False, grounding: Any = None):
    """Yield NDJSON-friendly dicts for streaming UI updates."""
    cfg = _settings(db)
    tools = None if plan_first else _tools_for_turn(cfg, prompt, tool_executor)
    use_tools = bool(tools)
    cfg, use_model, payload, meta = _chat_request(db, prompt, history=history, context=context, model=model, think=think, stream=True, images=images, tools=tools, plan_first=plan_first, grounding=grounding)
    messages = payload["messages"]
    tool_events: list[dict] = []
    budget: dict = {}
    final_model = use_model
    full_content = ""
    try:
        for _round in range(4):
            content_acc = ""
            thinking_acc = ""
            calls: list = []
            done_data: dict = {}
            tools_unsupported = False
            with requests.post(f"{cfg['base_url']}/api/chat", headers=UA, data=json.dumps(payload), timeout=cfg["timeout"], stream=True) as resp:
                resp.raise_for_status()
                for raw in resp.iter_lines(decode_unicode=True):
                    if not raw:
                        continue
                    try:
                        data = json.loads(raw)
                    except Exception:
                        continue
                    if isinstance(data, dict) and data.get("error"):
                        err_text = str(data.get("error"))
                        if payload.get("tools") and "tool" in err_text.lower():
                            payload.pop("tools", None)
                            tools_unsupported = True
                            break
                        yield {"type": "error", "error": err_text[:400], "model": final_model}
                        return
                    if isinstance(data, dict) and data.get("model"):
                        final_model = data.get("model") or final_model
                    msg = (data.get("message") or {}) if isinstance(data, dict) else {}
                    cdelta = ""
                    tdelta = ""
                    if isinstance(msg, dict):
                        cdelta = str(msg.get("content") or "")
                        tdelta = str(msg.get("thinking") or "")
                        if msg.get("tool_calls"):
                            calls.extend(msg.get("tool_calls") or [])
                    if cdelta:
                        content_acc += cdelta
                        yield {"type": "delta", "channel": "content", "delta": cdelta, "model": final_model}
                    if tdelta:
                        thinking_acc += tdelta
                        # stream thinking sparingly to UI (it can be verbose)
                        yield {"type": "delta", "channel": "thinking", "delta": tdelta, "model": final_model}
                    if isinstance(data, dict) and data.get("done"):
                        done_data = data
                        break
            if tools_unsupported:
                continue
            if content_acc.strip():
                full_content = (full_content.rstrip() + "\n\n" + content_acc.strip()).strip() if full_content else content_acc.strip()
            if calls and use_tools and _round < 3:
                messages.append({"role": "assistant", "content": str(content_acc or ""), "tool_calls": calls})
                for tc in list(calls)[:4]:
                    name, args = _tool_call_args(tc)
                    yield {"type": "tool_start", "name": name, "model": final_model}
                    if name == "discover_tools":
                        out = _discover_and_expand(cfg, args, payload, budget)
                        tool_events.append({"name": name, "args": args, "result": out})
                        messages.append({"role": "tool", "tool_name": name,
                                         "content": _tool_result_text(out)})
                        yield {"type": "tool", "name": name, "result": out,
                               "model": final_model}
                        continue
                    if tool_preflight is not None:
                        try:
                            events = tool_preflight(name, args)
                        except Exception:
                            events = None
                        if events:
                            try:
                                for evt in events:
                                    yield evt
                            except ToolDenied as exc:
                                out = {"ok": False, "error": str(exc)}
                                tool_events.append({"name": name, "args": args, "result": out})
                                messages.append({"role": "tool", "tool_name": name,
                                                 "content": _tool_result_text(out)})
                                yield {"type": "tool", "name": name, "result": out,
                                       "model": final_model}
                                continue
                    try:
                        out = tool_executor(name, args)
                    except Exception as e:
                        out = {"ok": False, "error": f"{type(e).__name__}: {str(e)[:300]}"}
                    tool_events.append({"name": name, "args": args, "result": out})
                    messages.append({"role": "tool", "tool_name": name, "content": _tool_result_text(out)})
                    yield {"type": "tool", "name": name, "result": out, "model": final_model}
                payload["messages"] = messages
                continue
            if not full_content.strip() and tool_events:
                full_content = _tool_fallback_text(tool_events)
            if not full_content.strip() and thinking_acc.strip():
                full_content = thinking_acc.strip()
            if not full_content.strip() and done_data.get("done_reason") == "length":
                full_content = ("The model hit the token limit before producing a response. "
                                "Increase Context tokens (8192+) or Max reply tokens in Settings.")
            yield {
                "type": "done",
                "ok": True,
                "model": final_model,
                "content": full_content,
                "thinking": thinking_acc[:12000],
                "thinking_present": bool(thinking_acc.strip()),
                "done_reason": done_data.get("done_reason"),
                "truncated": done_data.get("done_reason") == "length",
                "note": "Response truncated at the token limit. Increase Context tokens or Max reply tokens in Settings." if done_data.get("done_reason") == "length" else "",
                "total_duration": done_data.get("total_duration"),
                "eval_count": done_data.get("eval_count"),
                "eval_duration": done_data.get("eval_duration"),
                "prompt_eval_count": done_data.get("prompt_eval_count"),
                "prompt_eval_duration": done_data.get("prompt_eval_duration"),
                "tools": tool_events,
                "sources": meta.get("sources") or [],
                "ocr_used": bool(meta.get("ocr_used")),
                "plan": bool(meta.get("plan")),
                "history_trimmed": meta.get("history_trimmed"),
                "created_at": utcnow(),
            }
            return
        # fell through the loop without a final answer
        yield {"type": "done", "ok": True, "model": final_model, "content": "", "thinking": "", "thinking_present": False, "tools": tool_events, "sources": meta.get("sources") or [], "created_at": utcnow()}
    except Exception as e:
        yield {"type": "error", "error": f"{type(e).__name__}: {str(e)[:400]}", "model": final_model}
