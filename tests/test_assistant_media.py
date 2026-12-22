"""Delamain media capabilities: vision detection and image generation."""
from __future__ import annotations

import base64
import json

from darksec import assistant
from darksec.db import Database

# 1x1 transparent PNG.
PNG_B64 = (
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8"
    "/x8AAusB9Wl2nK0AAAAASUVORK5CYII="
)


class FakeResponse:
    def __init__(self, payload=None, lines=None, status_code=200):
        self._payload = payload or {}
        self._lines = lines or []
        self.status_code = status_code
        self.content = b"x" if payload is not None else b""

    def raise_for_status(self):
        return None

    def json(self):
        return self._payload

    def iter_lines(self, decode_unicode=True):
        for line in self._lines:
            yield line

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


def _db(tmp_path):
    return Database(str(tmp_path / "assistant.db"))


def test_model_capabilities_detects_image_and_caches(tmp_path, monkeypatch):
    db = _db(tmp_path)
    calls = []
    assistant._CAPS_CACHE.clear()

    def post(url, **kwargs):
        calls.append((url, kwargs.get("data")))
        return FakeResponse({"capabilities": ["completion", "vision", "image"],
                             "details": {"family": "flux"}})

    monkeypatch.setattr(assistant.requests, "post", post)
    try:
        out = assistant.model_capabilities(db, "flux2-klein")
        assert out["ok"] is True
        assert out["image"] is True and out["vision"] is True
        assert "image" in out["capabilities"]
        assert len(calls) == 1

        # The second probe is served from the short-lived cache.
        out2 = assistant.model_capabilities(db, "flux2-klein")
        assert out2["image"] is True
        assert len(calls) == 1
    finally:
        assistant._CAPS_CACHE.clear()
        db.close()


def test_image_stream_saves_generated_image(tmp_path, monkeypatch):
    db = _db(tmp_path)
    monkeypatch.setattr(assistant._config, "UPLOAD_DIR", tmp_path)
    assistant._CAPS_CACHE.clear()

    def post(url, **kwargs):
        assert url.endswith("/api/generate")
        lines = [
            json.dumps({"model": "flux", "completed": 1, "total": 3, "done": False}),
            json.dumps({"model": "flux", "image": PNG_B64, "completed": 3, "total": 3,
                        "done": False}),
            json.dumps({"model": "flux", "done": True}),
        ]
        return FakeResponse(lines=lines)

    monkeypatch.setattr(assistant.requests, "post", post)
    try:
        events = list(assistant.image_stream(db, "a lighthouse at dusk", "flux"))
        kinds = [e.get("type") for e in events]
        assert "image_progress" in kinds
        image_event = next(e for e in events if e.get("type") == "image")
        assert image_event["path"]
        done = next(e for e in events if e.get("type") == "done")
        assert done["images"] == [image_event["path"]]
        assert done["content"] == "Generated image."
        saved = tmp_path / image_event["path"].split("/")[-1]
        assert saved.exists() and saved.stat().st_size > 0
        assert base64.b64decode(PNG_B64) == saved.read_bytes()
    finally:
        db.close()


def test_image_generate_returns_saved_paths(tmp_path, monkeypatch):
    db = _db(tmp_path)
    monkeypatch.setattr(assistant._config, "UPLOAD_DIR", tmp_path)

    def post(url, **kwargs):
        return FakeResponse({"model": "flux", "image": PNG_B64, "done": True})

    monkeypatch.setattr(assistant.requests, "post", post)
    try:
        out = assistant.image_generate(db, "a water filter", "flux")
        assert out["ok"] is True
        assert out["content"] == "Generated image."
        assert len(out["images"]) == 1
        assert out["image_urls"][0].startswith("/api/assistant/image/")
        assert (tmp_path / out["images"][0].split("/")[-1]).exists()
    finally:
        db.close()


def test_capabilities_endpoint(client, monkeypatch):
    monkeypatch.setattr(assistant, "model_capabilities",
                        lambda db, model=None, fresh=False: {
                            "ok": True, "model": model or "flux",
                            "capabilities": ["completion", "image"],
                            "image": True, "vision": False,
                        })
    out = client.get("/api/assistant/capabilities", params={"model": "flux"}).json()
    assert out["ok"] is True
    assert out["image"] is True


def test_image_stream_route_passes_progress_and_image(client, monkeypatch):
    monkeypatch.setattr(assistant, "model_capabilities",
                        lambda db, model=None, fresh=False: {
                            "ok": True, "model": model or "flux",
                            "capabilities": ["image"], "image": True,
                        })

    def fake_stream(db, prompt, model=None, options=None, images=None):
        yield {"type": "image_progress", "completed": 1, "total": 2, "model": "flux"}
        yield {"type": "image", "path": "/tmp/assistant_test.png",
               "url": "/api/assistant/image/assistant_test.png", "model": "flux"}
        yield {"type": "done", "ok": True, "model": "flux", "content": "Generated image.",
               "images": ["/tmp/assistant_test.png"], "tools": []}

    monkeypatch.setattr(assistant, "image_stream", fake_stream)
    r = client.post("/api/assistant/chat/stream",
                    json={"prompt": "a lighthouse", "model": "flux", "mode": "image"})
    assert r.status_code == 200
    events = [json.loads(line) for line in r.text.splitlines() if line.strip()]
    assert events[0]["type"] == "image_progress"
    assert events[1]["type"] == "image"
    assert events[-1]["type"] == "done"
    assert events[-1]["images"] == ["/tmp/assistant_test.png"]


def test_tts_status_parses_local_engine(monkeypatch):
    class Proc:
        stdout = ("Pty Language Age/Gender VoiceName File Other Languages\n"
                  " 5  en   M  default  default\n"
                  " 5  de   M  german   de\n")

    monkeypatch.setattr(assistant.shutil, "which",
                        lambda name: "/usr/bin/espeak" if name == "espeak" else None)
    class Variants:
        stdout = ("Pty Language Age/Gender VoiceName File Other Languages\n"
                  " 5  variant  --/M  Adam  !v/adam\n"
                  " 5  variant  --/F  Female3  !v/f3\n"
                  " 5  variant  --/M  Demonic  !v/Demonic\n")

    def run(argv, **kwargs):
        return Variants() if "--voices=variant" in argv else Proc()

    monkeypatch.setattr(assistant.subprocess, "run", run)
    out = assistant.tts_status()
    assert out["available"] is True
    assert out["engine"] == "espeak"
    assert {"id": "en", "name": "default", "language": "en"} in out["voices"]
    assert out["voices"][0]["id"] == "en"
    assert {"id": "adam", "name": "Adam"} in out["variants"]
    assert {"id": "f3", "name": "Female3"} in out["variants"]
    assert {"id": "Demonic", "name": "Demonic"} in out["variants"]


def test_piper_voice_discovery(tmp_path, monkeypatch):
    model = tmp_path / "en_US-lessac-medium.onnx"
    model.write_bytes(b"fake")
    (tmp_path / "en_US-lessac-medium.onnx.json").write_text("{}")
    monkeypatch.setattr(assistant, "_piper_voice_dirs", lambda: [tmp_path])
    assistant._PIPER_CACHE.update(at=0.0, command=None, voices=[])
    voices = assistant._piper_voices(force=True)
    assert voices
    assert voices[0]["id"] == "en_US-lessac-medium"
    assert voices[0]["language"] == "en_US"
    assert "Lessac" in voices[0]["name"]


def test_tts_synthesize_uses_piper(tmp_path, monkeypatch):
    model = tmp_path / "en_US-lessac-medium.onnx"
    model.write_bytes(b"fake")
    captured = {}

    def run(argv, **kwargs):
        captured["argv"] = argv
        out = argv[argv.index("-f") + 1]
        with open(out, "wb") as fh:
            fh.write(b"RIFF....WAVE")
        class Proc:
            returncode = 0
            stderr = b""
        return Proc()

    monkeypatch.setattr(assistant, "_piper_command", lambda: ["/usr/bin/piper"])
    monkeypatch.setattr(assistant, "_piper_voices", lambda force=False: [{
        "id": "en_US-lessac-medium", "name": "Lessac (en_US, medium)",
        "language": "en_US", "path": str(model),
    }])
    monkeypatch.setattr(assistant.subprocess, "run", run)
    audio, mime, engine = assistant.tts_synthesize(
        "hello there", "en_US-lessac-medium", 1.0, "piper")
    assert audio.startswith(b"RIFF") and mime == "audio/wav"
    assert engine == "piper"
    argv = captured["argv"]
    assert argv[:2] == ["/usr/bin/piper", "-m"]
    assert argv[argv.index("-m") + 1] == str(model)
    assert argv[argv.index("--length_scale") + 1] == "1.000"


def test_piper_default_is_danny_and_lists_male_voices():
    voices = [
        {"id": "en_US-danny-low", "name": "Danny (en_US, low)", "language": "en_US"},
        {"id": "en_US-joe-medium", "name": "Joe (en_US, medium)", "language": "en_US"},
        {"id": "en_US-lessac-medium", "name": "Lessac (en_US, medium)", "language": "en_US"},
    ]
    assert assistant._piper_voice_for(None, voices)["id"] == "en_US-danny-low"
    assert assistant._piper_voice_for("en_US-joe-medium", voices)["id"] == "en_US-joe-medium"
    assert assistant._piper_voice_for("en_US-danny-low", voices)["id"] == "en_US-danny-low"


def test_tts_status_reports_piper(monkeypatch):
    monkeypatch.setattr(assistant, "_tts_engine", lambda: (None, None))
    monkeypatch.setattr(assistant, "_piper_command", lambda: ["/usr/bin/piper"])
    monkeypatch.setattr(assistant, "_piper_voices", lambda force=False: [{
        "id": "en_US-lessac-medium", "name": "Lessac (en_US, medium)",
        "language": "en_US", "path": "/tmp/model.onnx",
    }])
    out = assistant.tts_status()
    assert out["available"] is True
    assert out["preferred"] == "piper"
    assert out["piper"]["ready"] is True
    assert out["piper"]["voices"][0]["id"] == "en_US-lessac-medium"


def test_tts_synthesize_sanitizes_voice_and_rate(monkeypatch):
    captured = {}

    class Proc:
        returncode = 0
        stdout = b"RIFF....WAVE"
        stderr = b""

    def run(argv, **kwargs):
        captured["argv"] = argv
        return Proc()

    monkeypatch.setattr(assistant, "_tts_engine", lambda: ("/usr/bin/espeak", "espeak"))
    monkeypatch.setattr(assistant.subprocess, "run", run)
    audio, mime, engine = assistant.tts_synthesize("hello there", "en-us; rm -rf /", 1.5)
    assert audio.startswith(b"RIFF") and mime == "audio/wav" and engine == "espeak"
    argv = captured["argv"]
    assert argv[0] == "/usr/bin/espeak"
    assert "en-usrm-rf" in argv or "en-us" in argv
    assert argv[argv.index("-s") + 1] == "262"


def test_tts_routes_serve_local_audio(client, monkeypatch):
    monkeypatch.setattr(assistant, "tts_status",
                        lambda: {"available": True, "engine": "espeak",
                                 "voices": [{"id": "en", "name": "default", "language": "en"}],
                                 "error": None})
    monkeypatch.setattr(assistant, "tts_synthesize",
                        lambda text, voice=None, rate=None, engine=None: (b"RIFF....WAVE", "audio/wav", "espeak"))
    status = client.get("/api/assistant/tts/status").json()
    assert status["available"] is True
    r = client.post("/api/assistant/tts", json={"text": "hello"})
    assert r.status_code == 200
    assert r.headers["content-type"].startswith("audio/wav")
    assert r.content.startswith(b"RIFF")


def test_tts_voice_settings_round_trip_and_validation(client):
    keys = ("assistant_tts_engine", "assistant_piper_voice", "assistant_speech_rate",
            "assistant_sys_voice", "assistant_sys_variant")
    original = client.get("/api/settings").json()
    try:
        patch = {
            "assistant_tts_engine": "piper",
            "assistant_piper_voice": "en_US-joe-medium",
            "assistant_speech_rate": 0.9,
            "assistant_sys_voice": "en-us",
            "assistant_sys_variant": "Demonic",
        }
        assert client.put("/api/settings", json=patch).status_code == 200
        got = client.get("/api/settings").json()
        for key, value in patch.items():
            assert got[key] == value

        bad_engine = client.put("/api/settings", json={"assistant_tts_engine": "nope"})
        assert bad_engine.status_code == 400
        bad_rate = client.put("/api/settings", json={"assistant_speech_rate": 9})
        assert bad_rate.status_code == 400
    finally:
        client.put("/api/settings", json={key: original[key] for key in keys if key in original})


def test_tts_route_reports_missing_engine(client, monkeypatch):
    def fail(*a, **k):
        raise RuntimeError("No local speech engine. Install espeak-ng")

    monkeypatch.setattr(assistant, "tts_synthesize", fail)
    r = client.post("/api/assistant/tts", json={"text": "hello"})
    assert r.status_code == 503
    assert "espeak-ng" in r.json()["detail"]


def test_image_mode_rejects_text_only_model(client, monkeypatch):
    monkeypatch.setattr(assistant, "model_capabilities",
                        lambda db, model=None, fresh=False: {
                            "ok": True, "model": model or "llama",
                            "capabilities": ["completion"], "image": False,
                        })
    r = client.post("/api/assistant/chat/stream",
                    json={"prompt": "a lighthouse", "model": "llama", "mode": "image"})
    assert r.status_code == 400
    assert "image" in r.json()["detail"].lower()


def test_assistant_rewind_removes_last_turn(client):
    from darksec import server
    from darksec.db import Database

    if client.get("/api/settings").json().get("assistant_history_encrypted"):
        import pytest
        pytest.skip("rewind test uses plaintext history")
    conv = client.post("/api/assistant/conversations", json={"title": "rewind test"}).json()
    cid = conv["id"]
    db = Database()
    try:
        server.history_add_message(db, None, cid, "user", "prompt", "[]", "test")
        server.history_add_message(db, None, cid, "assistant", "reply", "[]", "test")
    finally:
        db.close()
    try:
        out = client.post(f"/api/assistant/conversations/{cid}/rewind")
        assert out.status_code == 200
        assert out.json()["removed"] == 2
        items = client.get(f"/api/assistant/conversations/{cid}/messages").json()["items"]
        assert items == []
    finally:
        client.delete(f"/api/assistant/conversations/{cid}")


def test_chat_request_ocrs_images_for_text_only_models(tmp_path, monkeypatch):
    db = _db(tmp_path)
    try:
        monkeypatch.setattr(assistant, "model_capabilities",
                            lambda db, model=None: {"ok": True, "vision": False})
        monkeypatch.setattr(assistant, "_ocr_image",
                            lambda path, max_chars=2000: "VALVE PRESSURE 120 PSI")
        _, _, payload, meta = assistant._chat_request(
            db, "what does the gauge read?", model="test-model", images=["/tmp/gauge.png"])
        assert meta.get("ocr_used") is True
        system_text = "\n".join(m["content"] for m in payload["messages"] if m["role"] == "system")
        assert "VALVE PRESSURE 120 PSI" in system_text
        assert "images" not in payload["messages"][-1]
    finally:
        db.close()


def test_chat_request_keeps_images_for_vision_models(tmp_path, monkeypatch):
    db = _db(tmp_path)
    try:
        monkeypatch.setattr(assistant, "model_capabilities",
                            lambda db, model=None: {"ok": True, "vision": True})
        calls = []
        monkeypatch.setattr(assistant, "ocr_images", lambda paths: calls.append(paths) or "")
        monkeypatch.setattr(assistant, "_to_base64_image", lambda value: "b64")
        _, _, payload, meta = assistant._chat_request(
            db, "describe this", model="test-model", images=["/tmp/photo.png"])
        assert calls == []
        assert payload["messages"][-1]["images"] == ["b64"]
        assert not meta.get("ocr_used")
    finally:
        db.close()


def test_ocr_images_skips_unreadable(monkeypatch):
    monkeypatch.setattr(assistant, "_ocr_image",
                        lambda path, max_chars=2000: "" if "bad" in path else "TEXT")
    assert assistant.ocr_images(["/tmp/good.png", "/tmp/bad.png"]) == "[image 1]\nTEXT"
    assert assistant.ocr_images([]) == ""


def test_assistant_rewind_keep_and_branch(client):
    from darksec import server
    from darksec.db import Database

    if client.get("/api/settings").json().get("assistant_history_encrypted"):
        import pytest
        pytest.skip("this test uses plaintext history")
    conv = client.post("/api/assistant/conversations", json={"title": "branch source"}).json()
    cid = conv["id"]
    db = Database()
    ids = []
    try:
        for role, text in (("user", "one"), ("assistant", "two"),
                           ("user", "three"), ("assistant", "four")):
            ids.append(server.history_add_message(db, None, cid, role, text, "[]", "test"))
    finally:
        db.close()
    try:
        out = client.post(f"/api/assistant/conversations/{cid}/branch",
                          json={"message_id": ids[1]}).json()
        assert out["ok"] and out["messages"] == 2
        items = client.get(f"/api/assistant/conversations/{out['id']}/messages").json()["items"]
        assert [i["content"] for i in items] == ["one", "two"]

        trimmed = client.post(f"/api/assistant/conversations/{cid}/rewind",
                              json={"keep": 2}).json()
        assert trimmed["removed"] == 2 and trimmed["kept"] == 2
        left = client.get(f"/api/assistant/conversations/{cid}/messages").json()["items"]
        assert [i["content"] for i in left] == ["one", "two"]
    finally:
        client.delete(f"/api/assistant/conversations/{cid}")
        if out.get("id"):
            client.delete(f"/api/assistant/conversations/{out['id']}")


def test_assistant_message_search(client):
    from darksec import server
    from darksec.db import Database

    conv = client.post("/api/assistant/conversations", json={"title": "searchable"}).json()
    cid = conv["id"]
    db = Database()
    try:
        server.history_add_message(db, None, cid, "user",
                                   "the bluewater cache is under the bridge", "[]", "test")
    finally:
        db.close()
    try:
        res = client.get("/api/assistant/search", params={"q": "bluewater"}).json()
        assert any(i["conversation_id"] == cid and "bluewater" in i["snippet"]
                   for i in res["items"])
        assert client.get("/api/assistant/search", params={"q": "zzzznomatch"}).json()["items"] == []
    finally:
        client.delete(f"/api/assistant/conversations/{cid}")
