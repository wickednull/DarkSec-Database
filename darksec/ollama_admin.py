"""Install Ollama and pull models on the operator's machine.

Everything here is operator-initiated from Settings; nothing runs at startup.
The install uses the official Ollama installer (or Homebrew on macOS) and the
pull/install commands run as background jobs so the UI can stream their output
without blocking a request thread.

Safety rules:
  * model names are validated and passed as argv entries (never a shell);
  * the only shell command is the official installer, and it is shown to the
    operator before it runs;
  * one Ollama job runs at a time.
"""
from __future__ import annotations

import os
import platform
import re
import shutil
import subprocess
import threading
import time
import uuid
from pathlib import Path
from typing import Optional

from . import config

# Names accepted by `ollama pull`, including namespaced ones such as
# hf.co/user/repo:tag. No spaces or shell metacharacters.
_MODEL_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._/-]{0,119}(?::[A-Za-z0-9._-]{1,40})?$")

CURATED_MODELS = [
    {"name": "llama3.2:3b", "size": "~2.0 GB", "label": "Fast",
     "note": "Quick answers on CPU-only laptops; the lightest useful default."},
    {"name": "llama3.1:8b", "size": "~4.7 GB", "label": "Balanced",
     "note": "Strong general writing and reasoning; plan for ~8 GB RAM."},
    {"name": "qwen3.5:4b", "size": "~4.0 GB", "label": "Analytical",
     "note": "Multilingual and methodical; a 4B model that fits smaller machines better than a 7B."},
    {"name": "mistral:7b", "size": "~4.1 GB", "label": "Concise",
     "note": "Direct summaries and short answers with modest resources."},
]

MAX_LOG_LINES = 400
_jobs: dict[str, dict] = {}
_lock = threading.Lock()


def validate_model(name: str) -> str:
    model = str(name or "").strip()
    if not model or not _MODEL_RE.match(model):
        raise ValueError("Invalid Ollama model name")
    return model


# GUI-launched apps often get a minimal PATH (notably on macOS Homebrew, or
# ~/.local/bin on Linux), so look in the usual install directories too.
_FALLBACK_DIRS = ("/opt/homebrew/bin", "/usr/local/bin", str(Path.home() / ".local/bin"))


def _which(name: str) -> Optional[str]:
    found = shutil.which(name)
    if found:
        return found
    for directory in _FALLBACK_DIRS:
        candidate = Path(directory) / name
        try:
            if candidate.is_file() and os.access(candidate, os.X_OK):
                return str(candidate)
        except OSError:
            continue
    return None


def _binary() -> Optional[str]:
    return _which("ollama")


def _install_plan() -> Optional[dict]:
    """How to install Ollama here, or None when it must be done manually."""
    system = platform.system()
    if system == "Linux":
        if not _which("curl"):
            return None
        command = "curl -fsSL https://ollama.com/install.sh | sh"
        if _which("pkexec"):
            return {"command": command, "argv": ["pkexec", "sh", "-c", command],
                    "note": "A system authorization dialog will ask for the administrator password."}
        if _which("sudo"):
            try:
                probe = subprocess.run(["sudo", "-n", "true"], capture_output=True, timeout=4)
            except Exception:
                probe = None
            if probe is not None and probe.returncode == 0:
                return {"command": f"sudo sh -c '{command}'", "argv": ["sudo", "sh", "-c", command],
                        "note": "Using passwordless sudo."}
        return {"command": f"sudo sh -c '{command}'", "argv": None,
                "note": "Run this command in a terminal (sudo needs a password), then press REFRESH."}
    if system == "Darwin":
        if _which("brew"):
            return {"command": "brew install ollama", "argv": ["brew", "install", "ollama"],
                    "note": "Installs through Homebrew; no administrator prompt."}
        return {"command": "https://ollama.com/download/mac", "argv": None,
                "note": "Download and run the macOS installer from ollama.com, then press REFRESH."}
    return {"command": "https://ollama.com/download", "argv": None,
            "note": "Download the installer from ollama.com for this platform, then press REFRESH."}


def runtime_status() -> dict:
    exe = _binary()
    plan = _install_plan()
    version = None
    if exe:
        try:
            out = subprocess.run([exe, "--version"], capture_output=True, text=True, timeout=4)
            version = (out.stdout or out.stderr or "").strip().splitlines()[0][:120]
        except Exception:
            version = None
    return {
        "platform": platform.system(),
        "installed": bool(exe),
        "path": exe or "",
        "version": version,
        "can_install": bool(plan and plan.get("argv")),
        "install_command": (plan or {}).get("command", ""),
        "install_note": (plan or {}).get("note", ""),
        "models": [dict(m) for m in CURATED_MODELS],
    }


def _public(job: dict) -> dict:
    return {k: v for k, v in job.items() if not k.startswith("_")}


def _append(job: dict, text: str) -> None:
    for part in re.split(r"[\r\n]+", str(text or "")):
        part = part.strip()
        if not part:
            continue
        job["log"].append(part[:500])
        if len(job["log"]) > MAX_LOG_LINES:
            del job["log"][:100]


def _start_job(kind: str, argv: list[str], *, model: str = "", command: str = "") -> dict:
    with _lock:
        if any(job.get("state") == "running" for job in _jobs.values()):
            raise RuntimeError("Another Ollama job is already running")
        # Keep the registry small.
        if len(_jobs) > 20:
            for jid in [j for j, v in _jobs.items() if v.get("state") != "running"][:10]:
                _jobs.pop(jid, None)
        job = {
            "id": uuid.uuid4().hex[:10],
            "kind": kind,
            "model": model,
            "command": command,
            "state": "running",
            "log": [],
            "error": None,
            "returncode": None,
            "started": time.time(),
            "finished": None,
            "_proc": None,
        }
        _jobs[job["id"]] = job
    _append(job, f"$ {command or ' '.join(argv)}")
    threading.Thread(target=_run, args=(job, argv), daemon=True,
                     name=f"ollama-{kind}").start()
    return _public(job)


def _run(job: dict, argv: list[str]) -> None:
    try:
        proc = subprocess.Popen(
            argv,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            bufsize=1,
            start_new_session=True,
        )
        job["_proc"] = proc
        assert proc.stdout is not None
        for line in proc.stdout:
            _append(job, line)
        code = proc.wait()
        job["returncode"] = code
        if job.get("cancel"):
            job["state"] = "cancelled"
        elif code == 0:
            job["state"] = "done"
        else:
            job["state"] = "error"
            job["error"] = f"exited with status {code}"
    except Exception as exc:
        job["state"] = "error"
        job["error"] = f"{type(exc).__name__}: {exc}"[:300]
        _append(job, job["error"])
    finally:
        job["_proc"] = None
        job["finished"] = time.time()


def start_install() -> dict:
    plan = _install_plan()
    if not plan:
        raise RuntimeError("Ollama installation is not supported here; download it from https://ollama.com/download")
    if not plan.get("argv"):
        raise RuntimeError(f"Run this command in a terminal, then press REFRESH: {plan['command']}")
    return _start_job("install", plan["argv"], command=plan["command"])


def start_pull(model: str) -> dict:
    name = validate_model(model)
    exe = _binary()
    if not exe:
        raise RuntimeError("Ollama is not installed yet")
    return _start_job("pull", [exe, "pull", name], model=name,
                      command=f"ollama pull {name}")


def start_serve() -> dict:
    """Start a user-level `ollama serve` when the daemon is not running."""
    exe = _binary()
    if not exe:
        raise RuntimeError("Ollama is not installed yet")
    log_path = Path(config.LOG_DIR) / "ollama-serve.log"
    try:
        log_path.parent.mkdir(parents=True, exist_ok=True)
        with open(log_path, "ab") as fh:
            subprocess.Popen([exe, "serve"], stdout=fh, stderr=subprocess.STDOUT,
                             start_new_session=True)
    except Exception as exc:
        raise RuntimeError(f"Could not start Ollama: {exc}") from exc
    return {"ok": True, "log": str(log_path)}


def job_status(job_id: str) -> Optional[dict]:
    with _lock:
        job = _jobs.get(job_id)
        return _public(dict(job, log=list(job.get("log") or []))) if job else None


def cancel_job(job_id: str) -> Optional[dict]:
    with _lock:
        job = _jobs.get(job_id)
        if not job:
            return None
        proc = job.get("_proc")
        job["cancel"] = True
        if proc is not None:
            try:
                proc.terminate()
            except Exception:
                pass
        _append(job, "Cancelled by operator.")
        return _public(dict(job, log=list(job.get("log") or [])))
