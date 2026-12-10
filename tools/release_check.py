#!/usr/bin/env python3
"""Release guardrails for DarkSec NIGHTWATCH.

This is intentionally self-contained: no network, no third-party imports.
It checks the things that have caused release mistakes before:

  * version strings agree across package.json, darksec/__init__.py and the UI
  * Electron's build.files still contains the runtime trees
  * no documents, runtime data, caches, virtualenvs or build output are tracked
  * high-signal secrets are not committed
  * requirements.txt stays pinned and matches requirements.lock.txt
  * the release checklist and lock file exist

Usage:
    python3 tools/release_check.py
    python3 tools/release_check.py --strict   # warnings fail too
"""
from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

FORBIDDEN_EXTENSIONS = (".pdf", ".epub", ".djvu", ".cbz")
FORBIDDEN_PREFIXES = (
    "fielddata/", "node_modules/", "venv/", ".venv/",
    "dist/", "build/", "maps/tiles/cache/", "__pycache__/",
)
FORBIDDEN_EXACT = {"sys"}

SECRET_PATTERNS = (
    (re.compile(r"-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----"), "private key block"),
    (re.compile(r"\bAKIA[0-9A-Z]{16}\b"), "AWS access key"),
    (re.compile(r"\bgh[pousr]_[A-Za-z0-9]{20,}\b"), "GitHub token"),
    (re.compile(r"\bxox[baprs]-[A-Za-z0-9-]{10,}\b"), "Slack token"),
)
SECRET_SUFFIXES = {
    ".py", ".js", ".mjs", ".json", ".md", ".txt", ".sh",
    ".html", ".yml", ".yaml", ".toml", ".css", ".spec",
}
SECRET_SKIP_PREFIXES = ("ui/vendor/", "node_modules/", "fielddata/")

REQUIRED_BUILD_FILES = (
    "main.js", "preload.js", "package.json",
    "darksec/**/*", "ui/**/*", "maps/vector/**/*", "maps/tiles/**/*",
)
REQUIRED_DOCS = ("docs/RELEASE.md", "requirements.lock.txt")


def fail(errors: list[str], message: str) -> None:
    errors.append(message)


def warn(warnings: list[str], message: str) -> None:
    warnings.append(message)


def read_text(path: Path) -> str:
    return path.read_text(encoding="utf-8")


def version_values(errors: list[str]) -> dict[str, str]:
    versions: dict[str, str] = {}
    try:
        versions["package.json"] = str(json.loads(read_text(ROOT / "package.json"))["version"])
    except Exception as exc:
        fail(errors, f"package.json version cannot be read: {exc}")

    try:
        match = re.search(r'__version__\s*=\s*"([^"]+)"', read_text(ROOT / "darksec" / "__init__.py"))
        versions["darksec/__init__.py"] = match.group(1) if match else "MISSING"
    except Exception as exc:
        fail(errors, f"darksec/__init__.py version cannot be read: {exc}")

    try:
        match = re.search(r"BUILD\s+([0-9][^<\s]*)\s*//", read_text(ROOT / "ui" / "index.html"))
        versions["ui/index.html"] = match.group(1) if match else "MISSING"
    except Exception as exc:
        fail(errors, f"ui/index.html build string cannot be read: {exc}")

    values = {k: v for k, v in versions.items() if v != "MISSING"}
    if len(set(values.values())) > 1:
        detail = ", ".join(f"{k}={v}" for k, v in sorted(values.items()))
        fail(errors, f"version strings disagree: {detail}")
    for key, value in versions.items():
        if value == "MISSING":
            fail(errors, f"version string missing from {key}")
    return versions


def check_build_manifest(errors: list[str]) -> None:
    try:
        package = json.loads(read_text(ROOT / "package.json"))
    except Exception as exc:
        fail(errors, f"package.json cannot be parsed: {exc}")
        return
    files = package.get("build", {}).get("files") or []
    for entry in REQUIRED_BUILD_FILES:
        if entry not in files:
            fail(errors, f"package.json build.files is missing {entry!r}")


def git_files(errors: list[str]) -> list[str]:
    try:
        out = subprocess.run(
            ["git", "ls-files", "-z"], cwd=ROOT, check=True,
            capture_output=True, text=True,
        )
        return [p for p in out.stdout.split("\0") if p]
    except Exception as exc:
        fail(errors, f"git ls-files failed: {exc}")
        return []


def check_tracked_files(files: list[str], errors: list[str]) -> None:
    for path in files:
        low = path.lower()
        if low.endswith(FORBIDDEN_EXTENSIONS):
            if (ROOT / path).exists():
                fail(errors, f"forbidden document/runtime file is tracked: {path}")
            continue
        if path in FORBIDDEN_EXACT or any(low.startswith(prefix) for prefix in FORBIDDEN_PREFIXES):
            if (ROOT / path).exists():
                fail(errors, f"forbidden runtime/build path is tracked: {path}")


def check_secrets(files: list[str], errors: list[str]) -> None:
    for path in files:
        if Path(path).suffix.lower() not in SECRET_SUFFIXES:
            continue
        if any(path.startswith(prefix) for prefix in SECRET_SKIP_PREFIXES):
            continue
        target = ROOT / path
        try:
            if not target.is_file() or target.stat().st_size > 2_000_000:
                continue
            text = read_text(target)
        except (OSError, UnicodeDecodeError):
            continue
        for pattern, label in SECRET_PATTERNS:
            if pattern.search(text):
                fail(errors, f"possible {label} in tracked file: {path}")


def requirement_entries(path: Path, errors: list[str]) -> dict[str, str]:
    entries: dict[str, str] = {}
    try:
        lines = read_text(path).splitlines()
    except OSError as exc:
        fail(errors, f"{path.name} cannot be read: {exc}")
        return entries
    for number, raw in enumerate(lines, 1):
        line = raw.split("#", 1)[0].strip()
        if not line or line.startswith("-"):
            continue
        name = re.split(r"[<>=!~\[\s]", line, maxsplit=1)[0].strip().lower().replace("_", "-")
        if not name:
            continue
        if name in entries:
            fail(errors, f"{path.name}:{number} duplicates dependency {name!r}")
        if not re.search(r"[<>=!~]", line):
            fail(errors, f"{path.name}:{number} is unpinned: {line!r}")
        entries[name] = line
    return entries


def check_requirements(errors: list[str]) -> None:
    runtime = requirement_entries(ROOT / "requirements.txt", errors)
    lock = requirement_entries(ROOT / "requirements.lock.txt", errors)
    missing = sorted(set(runtime) - set(lock))
    extra = sorted(set(lock) - set(runtime))
    if missing:
        fail(errors, "requirements.lock.txt is missing: " + ", ".join(missing))
    if extra:
        fail(errors, "requirements.lock.txt has extra entries: " + ", ".join(extra))


def check_docs(errors: list[str], warnings: list[str]) -> None:
    for rel in REQUIRED_DOCS:
        if not (ROOT / rel).is_file():
            fail(errors, f"required release file is missing: {rel}")
    try:
        status = subprocess.run(
            ["git", "status", "--porcelain"], cwd=ROOT, check=True,
            capture_output=True, text=True,
        ).stdout.strip()
        if status:
            warn(warnings, "working tree has uncommitted changes; release from a clean checkout")
    except Exception:
        pass


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--strict", action="store_true", help="treat warnings as failures")
    args = parser.parse_args()

    errors: list[str] = []
    warnings: list[str] = []

    version_values(errors)
    check_build_manifest(errors)
    files = git_files(errors)
    if files:
        check_tracked_files(files, errors)
        check_secrets(files, errors)
    check_requirements(errors)
    check_docs(errors, warnings)

    for message in warnings:
        print(f"WARN {message}")
    for message in errors:
        print(f"FAIL {message}")
    if errors or (args.strict and warnings):
        print(f"\nRelease check failed: {len(errors)} error(s), {len(warnings)} warning(s).")
        return 1
    print(f"Release check OK ({len(files)} tracked files, {len(warnings)} warning(s)).")
    return 0


if __name__ == "__main__":
    sys.exit(main())
