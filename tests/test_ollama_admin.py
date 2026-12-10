"""Ollama install/pull job plumbing. No real Ollama, network or sudo needed."""
from __future__ import annotations

import sys
import time

import pytest

from darksec import ollama_admin


def test_model_names_are_validated():
    assert ollama_admin.validate_model("llama3.2:3b") == "llama3.2:3b"
    assert ollama_admin.validate_model("hf.co/user/repo:q4") == "hf.co/user/repo:q4"
    for bad in ("", "   ", "a b", "; rm -rf /", "../../etc/passwd", "-flag", "x" * 200):
        with pytest.raises(ValueError):
            ollama_admin.validate_model(bad)


def test_runtime_status_lists_curated_models(monkeypatch):
    monkeypatch.setattr(ollama_admin, "_which", lambda name: None)
    status = ollama_admin.runtime_status()
    assert status["installed"] is False
    assert status["path"] == ""
    assert len(status["models"]) == 4
    assert {m["name"] for m in status["models"]} >= {"llama3.2:3b", "llama3.1:8b"}
    qwen = next(m for m in status["models"] if m["name"] == "qwen3.5:4b")
    assert qwen["size"] == "~4.0 GB"


def test_pull_requires_ollama(monkeypatch):
    monkeypatch.setattr(ollama_admin, "_which", lambda name: None)
    with pytest.raises(RuntimeError):
        ollama_admin.start_pull("llama3.2:3b")


def test_job_streams_output_and_finishes():
    job = ollama_admin._start_job(
        "test", [sys.executable, "-c", "print('one'); print('two')"], command="test")
    deadline = time.time() + 10
    state = ollama_admin.job_status(job["id"])
    while time.time() < deadline and state["state"] == "running":
        time.sleep(0.02)
        state = ollama_admin.job_status(job["id"])
    assert state["state"] == "done"
    assert "one" in state["log"] and "two" in state["log"]
    assert state["returncode"] == 0
