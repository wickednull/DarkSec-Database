"""Tests for Delamain's local write tools and their anti-spam caps."""
from __future__ import annotations

import json

import pytest

from darksec import assistant
from darksec.db import Database
from darksec.security import Vault
from darksec import server


@pytest.fixture()
def tmpdb(tmp_path):
    db = Database(str(tmp_path / "tools.db"))
    yield db
    db.close()


def test_tool_specs_shape():
    names = [t["function"]["name"] for t in assistant.tool_specs()]
    assert set(names) == {
        "get_live_status", "get_sitrep", "save_sitrep",
        "get_library_document", "search_library",
        "list_vault_notes", "get_vault_note", "edit_vault_note",
        "search_mission_log", "list_tasks", "create_task", "complete_task", "update_task",
        "query_inventory", "adjust_inventory", "delete_inventory",
        "create_incident", "resolve_incident", "list_incidents", "update_incident",
        "update_mission_log", "delete_mission_log",
        "read_checklist", "update_checklist", "reset_checklist",
        "read_water_log", "log_water_test", "list_calculators", "calculate",
        "convert_coordinates", "distance_bearing", "list_waypoints", "create_waypoint",
        "save_log_entry", "save_note",
        "get_weather", "get_defcon", "list_trips", "list_low_stock", "list_due_tasks",
        "search_vault_notes", "remember_fact", "get_almanac",
        "read_power_log", "log_power_entry", "get_cbrn_status", "nearby_events",
        "start_trip", "check_in_trip", "finish_trip",
    }
    for spec in assistant.tool_specs():
        assert spec["type"] == "function"
        assert spec["function"]["parameters"]["required"] is not None


def test_tool_call_args_parses_json_strings():
    tc = {"function": {"name": "save_log_entry", "arguments": '{"title": "a", "body": "b"}'}}
    assert assistant._tool_call_args(tc) == ("save_log_entry", {"title": "a", "body": "b"})
    assert assistant._tool_call_args({"function": {"name": "x", "arguments": "not json"}}) == ("x", {})


def test_ai_log_save_and_hourly_cap(tmpdb, monkeypatch):
    monkeypatch.setattr(server, "AI_LOG_MAX_PER_HOUR", 2)
    server.ai_log_save(tmpdb, "One", "first")
    server.ai_log_save(tmpdb, "Two", "second")
    with pytest.raises(ValueError, match="limit reached"):
        server.ai_log_save(tmpdb, "Three", "third")
    assert tmpdb.one("SELECT count(*) c FROM log_entries WHERE category='AI'")["c"] == 2


def test_ai_log_save_prunes_total_cap(tmpdb, monkeypatch):
    monkeypatch.setattr(server, "AI_LOG_TOTAL_CAP", 2)
    server.ai_log_save(tmpdb, "One", "first")
    server.ai_log_save(tmpdb, "Two", "second")
    server.ai_log_save(tmpdb, "Three", "third")
    assert tmpdb.one("SELECT count(*) c FROM log_entries WHERE category='AI'")["c"] == 2


def test_ai_note_save_requires_configured_and_unlocked_vault(tmpdb):
    vault = Vault(tmpdb)
    with pytest.raises(ValueError, match="not configured"):
        server.ai_note_save(tmpdb, vault, "t", "b")
    vault.setup("correct horse battery staple")
    vault.lock()
    with pytest.raises(ValueError, match="Vault is locked"):
        server.ai_note_save(tmpdb, vault, "t", "b")


def test_ai_note_save_encrypts_and_caps(tmpdb, monkeypatch):
    vault = Vault(tmpdb)
    vault.setup("correct horse battery staple")
    vault.unlock("correct horse battery staple")
    monkeypatch.setattr(server, "AI_NOTE_MAX_PER_HOUR", 1)
    out = server.ai_note_save(tmpdb, vault, "Title", "Body", "tag1")
    assert out["ok"] and out["id"]
    row = tmpdb.one("SELECT * FROM notes WHERE id=?", (out["id"],))
    assert row["tags"] == "delamain"
    assert "Body" not in row["cipher"]
    payload = json.loads(vault.decrypt(row["cipher"]))
    assert payload["title"] == "Title" and payload["body"] == "Body"
    with pytest.raises(ValueError, match="limit reached"):
        server.ai_note_save(tmpdb, vault, "Another", "Body")


def _add_doc(db, name, text, category="MANUALS"):
    return db.insert("library_docs", {
        "path": f"/tmp/{name}", "name": name, "category": category,
        "rel_path": f"manuals/{name}", "size": len(text), "mtime": 1.0,
        "pages": 1, "chars": len(text), "text": text,
        "indexed_ts": "2026-01-01T00:00:00+00:00",
        "text_ts": "2026-01-01T00:00:00+00:00",
    })


def test_library_find_document_tolerates_misspelled_titles(tmpdb):
    from darksec import library

    lathe = _add_doc(
        tmpdb, "GRIZZLEY WOOD LATHE MANUAL.pdf",
        "Wood lathe safety. Set spindle speed before turning. Grizzly machine.",
    )
    heli = _add_doc(
        tmpdb, "THE ELECTRIC HELICOPTER BEGINEERS GUIDE VOL 16.pdf",
        "Electric helicopter beginner guide. Rotor tracking and battery care.",
    )
    _add_doc(tmpdb, "UNRELATED WATER FILTER NOTES.pdf", "Filter media replacement.")

    lathe_hits = library.find_document(tmpdb, "Grizzly Wood Lathe Manual")
    assert lathe_hits and lathe_hits[0]["id"] == lathe
    heli_hits = library.find_document(tmpdb, "Electric Helicopter Beginner's Guide")
    assert heli_hits and heli_hits[0]["id"] == heli
    assert library.find_document(tmpdb, "nuclear submarine reactor") == []


def test_library_document_excerpt_focuses_on_query(tmpdb):
    from darksec import library

    doc = _add_doc(
        tmpdb, "GRIZZLEY WOOD LATHE MANUAL.pdf",
        ("Introduction. " * 200) + "Spindle speed must be set before turning. " + ("Appendix. " * 200),
    )
    out = library.document_excerpt(tmpdb, doc, query="spindle speed", max_chars=800)
    assert "spindle speed" in out["text"].lower()
    assert out["focus"] is True
    assert out["chars"] > 1000
    assert out["truncated"] is True


def test_assistant_live_status_offline_shape(tmpdb, monkeypatch):
    monkeypatch.setattr(server.tilecache, "is_online", lambda: False)
    out = server.assistant_live_status(tmpdb)
    assert out["online"] is False
    assert out["position"].get("lat") is not None or out["position"].get("missing") is True
    assert isinstance(out["feeds"], dict) and "problems" in out["feeds"]
    assert "readiness" in out and "signals" in out["readiness"]
    assert "Local cache only" in out["note"]


def test_vault_has_no_idle_autolock(tmpdb):
    vault = Vault(tmpdb)
    vault.setup("correct horse battery staple")
    assert vault.unlocked() is True
    assert "timeout_min" not in vault.status()


def test_sitrep_warns_when_vault_is_open(tmpdb):
    from darksec import sitrep

    open_actions = sitrep.synthesize_actions(tmpdb, 39.8, -98.5, vault={"unlocked": True})
    assert any("vault is open" in a["text"].lower() for a in open_actions)
    locked_actions = sitrep.synthesize_actions(tmpdb, 39.8, -98.5, vault={"unlocked": False})
    assert not any("vault is open" in a["text"].lower() for a in locked_actions)


def test_tool_schemas_are_gated_by_intent():
    # Tool schemas cost roughly 900 prompt tokens, so they are only attached
    # when the turn plausibly needs one.
    assert assistant.tools_relevant("help me plan 72 hours of water and food") is False
    assert assistant.tools_relevant("what is the current weather?") is True
    assert assistant.tools_relevant("save a note that the filter is fixed") is True
    assert assistant.tools_relevant("search the library for pump specs") is True


def test_system_prompt_is_stable_and_volatile_context_is_separate(tmpdb):
    a = assistant.build_messages(tmpdb, "how much water per day?", include_tools=False)
    b = assistant.build_messages(tmpdb, "how much food per day?", include_tools=False)
    # The first system message must stay byte-identical so Ollama can reuse its
    # cached prompt prefix between turns.
    assert a[0] == b[0]
    assert "Current UTC time" not in a[0]["content"]
    assert a[-1]["role"] == "user"

    timed = assistant.build_messages(tmpdb, "what time is it in UTC?", include_tools=False)
    assert any("Current local time" in m["content"] and "UTC:" in m["content"] for m in timed)
    assert timed[-1]["role"] == "user"


def test_build_messages_trims_history_to_the_context_budget(tmpdb):
    history = [{"role": "user", "content": "x" * 1500} for _ in range(10)]
    msgs = assistant.build_messages(tmpdb, "latest question", history=history,
                                    max_chars=2000, max_messages=8)
    assert msgs[-1] == {"role": "user", "content": "latest question"}
    kept = [m for m in msgs if m["role"] in ("user", "assistant")
            and m["content"] != "latest question"]
    assert len(kept) <= 1


def test_library_context_is_only_injected_for_document_questions(tmpdb):
    assert assistant._wants_library_context("how much water per day?") is False
    assert assistant._wants_library_context("according to the water manual, which filter?") is True


def test_vault_preflight_prompts_before_save_note(tmpdb):
    vault = Vault(tmpdb)
    vault.setup("correct horse battery staple")
    vault.lock()
    preflight = server.assistant_tool_preflight(tmpdb, vault)
    events = preflight("save_note", {"title": "Pending", "body": "secret"})
    assert events is not None
    first = next(events)
    assert first["type"] == "vault_unlock_required"
    events.close()
    assert preflight("save_log_entry", {"title": "x", "body": "y"}) is None

    vault.unlock("correct horse battery staple")
    assert preflight("save_note", {"title": "Pending", "body": "secret"}) is None


def test_vault_preflight_releases_after_unlock(tmpdb, monkeypatch):
    class FakeVault:
        checks = 0
        def configured(self):
            return True
        def unlocked(self):
            self.checks += 1
            return self.checks > 2
    monkeypatch.setattr(server.time, "sleep", lambda _seconds: None)
    events = list(server.assistant_tool_preflight(tmpdb, FakeVault())(
        "save_note", {"title": "Pending", "body": "secret"}))
    assert events[0]["type"] == "vault_unlock_required"
    assert events[-1] == {"type": "vault_unlock_result", "tool": "save_note", "unlocked": True}


def test_vault_read_tools_list_and_get(tmpdb):
    vault = Vault(tmpdb)
    vault.setup("correct horse battery staple")
    server.ai_note_save(tmpdb, vault, "Water Plan", "Boil water for one minute.", "water")
    server.ai_note_save(tmpdb, vault, "Radio Plan", "Channel 3 at 19:00.", "comms")

    listed = server.ai_vault_notes_list(tmpdb, vault)
    assert listed["ok"] and listed["count"] == 2
    assert {n["title"] for n in listed["notes"]} == {"Water Plan", "Radio Plan"}

    got = server.ai_vault_note_get(tmpdb, vault, title="water plan")
    assert got["ok"] and got["note"]["title"] == "Water Plan"
    assert "Boil water" in got["note"]["body"]
    assert tmpdb.one("SELECT count(*) c FROM notes")["c"] == 2  # read did not create a note

    listed_reply = server.ai_vault_read_reply(tmpdb, vault, "list my vault notes")
    assert "Water Plan" in listed_reply and "Radio Plan" in listed_reply
    read_reply = server.ai_vault_read_reply(tmpdb, vault, "read me the water plan note")
    assert "Boil water" in read_reply
    assert tmpdb.one("SELECT count(*) c FROM notes")["c"] == 2

    vault.lock()
    with pytest.raises(ValueError, match="Vault is locked"):
        server.ai_vault_read_reply(tmpdb, vault, "read the water plan note")


def test_read_intent_does_not_expose_save_tools():
    cfg = {"tools": True, "tools_auto": False}
    specs = assistant._tools_for_turn(cfg, "read me my water vault note", lambda name, args: {})
    names = {spec["function"]["name"] for spec in specs}
    assert "get_vault_note" in names and "list_vault_notes" in names
    assert "save_note" not in names and "save_log_entry" not in names

    save_specs = assistant._tools_for_turn(cfg, "save a note titled water plan", lambda name, args: {})
    save_names = {spec["function"]["name"] for spec in save_specs}
    assert "save_note" in save_names

    edit_specs = assistant._tools_for_turn(cfg, "edit my water vault note", lambda name, args: {})
    edit_names = {spec["function"]["name"] for spec in edit_specs}
    assert "edit_vault_note" in edit_names
    assert "save_note" not in edit_names and "save_log_entry" not in edit_names

    assert assistant.vault_direct_read_intent("read the water note") is True
    assert assistant.vault_direct_read_intent("summarize the water note") is False
    assert assistant.vault_edit_intent("edit the water note") is True
    assert assistant.vault_direct_read_intent("edit the water note") is False


def test_vault_fast_events_returns_note_without_model(tmpdb):
    vault = Vault(tmpdb)
    vault.setup("correct horse battery staple")
    server.ai_note_save(tmpdb, vault, "Water Plan", "Boil water for one minute.", "water")
    events = list(server.vault_fast_events(tmpdb, vault, "read me the water plan note"))
    assert events[-1]["type"] == "done"
    assert "Boil water" in events[-1]["content"]
    assert tmpdb.one("SELECT count(*) c FROM notes")["c"] == 1


def test_vault_note_update_edits_without_creating(tmpdb):
    vault = Vault(tmpdb)
    vault.setup("correct horse battery staple")
    server.ai_note_save(tmpdb, vault, "Water Plan", "Boil water for one minute.", "water")
    before = tmpdb.one("SELECT count(*) c FROM notes")["c"]

    out = server.ai_vault_note_update(tmpdb, vault, title="water plan",
                                      new_title="Water Plan v2", body="Filter and boil.",
                                      tags="water,updated")
    assert out["ok"] and out["note"]["title"] == "Water Plan v2"
    assert out["note"]["body"] == "Filter and boil."
    assert tmpdb.one("SELECT count(*) c FROM notes")["c"] == before

    appended = server.ai_vault_note_update(tmpdb, vault, title="Water Plan v2",
                                           append="Store four litres per person.")
    assert appended["ok"]
    assert "Store four litres" in appended["note"]["body"]
    assert tmpdb.one("SELECT count(*) c FROM notes")["c"] == before

    missing = server.ai_vault_note_update(tmpdb, vault, title="radio plan", body="x")
    assert missing["ok"] is False
    assert tmpdb.one("SELECT count(*) c FROM notes")["c"] == before


def test_mission_log_and_task_tools(tmpdb):
    server.ai_log_save(tmpdb, "Water filter check", "Changed the sediment filter.")
    logs = server.ai_mission_log_search(tmpdb, query="sediment")
    assert logs["ok"] and logs["count"] == 1
    assert "sediment" in logs["items"][0]["body"].lower()

    created = server.ai_task_create(tmpdb, "Inspect generator", priority="PRIORITY")
    assert created["ok"]
    task_id = created["task"]["id"]
    listed = server.ai_tasks_list(tmpdb)
    assert any(t["id"] == task_id for t in listed["tasks"])
    done = server.ai_task_complete(tmpdb, title="Inspect generator")
    assert done["ok"] and done["task"]["done"] == 1
    assert done.get("undo", {}).get("token")
    assert not any(t["id"] == task_id for t in server.ai_tasks_list(tmpdb)["tasks"])


def test_inventory_tools(tmpdb):
    created = server.ai_inventory_adjust(tmpdb, name="Water filters", qty=3, unit="ea", min_qty=2)
    assert created["ok"] and created["created"] and created["item"]["qty"] == 3
    assert created.get("undo", {}).get("token")
    item_id = created["item"]["id"]

    low = server.ai_inventory_query(tmpdb, low_only=True)
    assert low["ok"]
    adjusted = server.ai_inventory_adjust(tmpdb, item_id=item_id, delta=-2)
    assert adjusted["ok"] and adjusted["new_qty"] == 1
    assert adjusted.get("undo", {}).get("token")
    low = server.ai_inventory_query(tmpdb, low_only=True)
    assert any(i["id"] == item_id and i["status"] == "LOW" for i in low["items"])


def test_incident_checklist_and_water_tools(tmpdb):
    inc = server.ai_incident_create(tmpdb, "Gate sensor fault", severity="WARNING")
    assert inc["ok"]
    inc_id = inc["incident"]["id"]
    resolved = server.ai_incident_resolve(tmpdb, incident_id=inc_id, resolution="Replaced battery.")
    assert resolved["ok"] and resolved["incident"]["resolved"] == 1
    assert "Replaced battery" in resolved["incident"]["detail"]

    kit = server.CHECKLIST_DATA["kits"][0]
    item = kit["items"][0]
    read = server.ai_checklist_read(tmpdb, kit_id=kit["id"])
    assert read["ok"] and read["kits"][0]["id"] == kit["id"]
    updated = server.ai_checklist_update(tmpdb, kit_id=kit["id"], item_id=item["id"], checked=True)
    assert updated["ok"] and updated["checked"] is True
    read = server.ai_checklist_read(tmpdb, kit_id=kit["id"])
    assert next(i for i in read["kits"][0]["items"] if i["id"] == item["id"])["checked"] is True

    logged = server.ai_water_test_log(tmpdb, source="Well", volume_l=2, chlorine_ppm=0.1, method="DPD")
    assert logged["ok"] and logged["item"]["chlorine_status"] == "LOW"
    recent = server.ai_water_log_read(tmpdb)
    assert recent["ok"] and recent["items"][0]["id"] == logged["item"]["id"]


def test_system_file_tools_are_opt_in_and_rooted(tmpdb, tmp_path):
    from pathlib import Path

    root = Path(tmpdb.path).parent
    if root == tmp_path or root not in Path(tmpdb.path).parents:
        root = tmp_path
    (root / "notes.txt").write_text("hello field", encoding="utf-8")
    (root / ".ssh").mkdir(exist_ok=True)
    (root / ".ssh" / "id_rsa").write_text("secret", encoding="utf-8")

    disabled = server.ai_system_read(tmpdb, str(root / "notes.txt"))
    assert disabled["ok"] is False and "disabled" in disabled["error"]

    tmpdb.set_setting("assistant_system_tools", True)
    tmpdb.set_setting("assistant_system_root", str(root))

    listed = server.ai_system_list(tmpdb, ".")
    assert listed["ok"] and any(e["name"] == "notes.txt" for e in listed["entries"])
    assert not any(e["name"] == ".ssh" for e in listed["entries"])

    read = server.ai_system_read(tmpdb, "notes.txt")
    assert read["ok"] and read["content"] == "hello field"
    denied = server.ai_system_read(tmpdb, ".ssh/id_rsa")
    assert denied["ok"] is False

    outside = server.ai_system_read(tmpdb, "../outside.txt")
    assert outside["ok"] is False

    new = server.ai_system_write(tmpdb, "new.txt", "first")
    assert new["ok"]
    exists = server.ai_system_write(tmpdb, "new.txt", "second")
    assert exists["ok"] is False and exists.get("exists") is True
    replaced = server.ai_system_write(tmpdb, "new.txt", "second", overwrite=True)
    assert replaced["ok"] and (root / "new.txt.bak").read_text(encoding="utf-8") == "first"
    appended = server.ai_system_write(tmpdb, "new.txt", " plus", append=True)
    assert appended["ok"] and (root / "new.txt").read_text(encoding="utf-8") == "second plus"


def test_system_tools_only_in_spec_when_enabled():
    base = assistant.tool_specs()
    base_names = {s["function"]["name"] for s in base}
    assert "read_system_file" not in base_names
    enabled = assistant.tool_specs({"system_tools": True})
    enabled_names = {s["function"]["name"] for s in enabled}
    assert {"list_system_directory", "read_system_file", "write_system_file"} <= enabled_names
    assert assistant.system_write_intent("write this to a file") is True
    assert assistant.system_write_intent("list my files") is False


def test_system_read_converts_encodings_and_documents(tmpdb):
    from pathlib import Path
    import zipfile

    root = Path(tmpdb.path).parent
    tmpdb.set_setting("assistant_system_tools", True)
    tmpdb.set_setting("assistant_system_root", str(root))

    (root / "latin.txt").write_bytes("café field note".encode("cp1252"))
    latin = server.ai_system_read(tmpdb, "latin.txt")
    assert latin["ok"] and "café" in latin["content"]

    (root / "utf16.txt").write_text("UTF-16 text", encoding="utf-16")
    utf16 = server.ai_system_read(tmpdb, "utf16.txt")
    assert utf16["ok"] and "UTF-16 text" in utf16["content"]

    with zipfile.ZipFile(root / "sample.docx", "w") as archive:
        archive.writestr(
            "word/document.xml",
            "<w:document><w:body><w:p><w:r><w:t>Hello DOCX</w:t></w:r></w:p></w:body></w:document>",
        )
    docx = server.ai_system_read(tmpdb, "sample.docx")
    assert docx["ok"] and "Hello DOCX" in docx["content"] and docx["format"] == "docx"

    (root / "binary.bin").write_bytes(b"\x00\x01\x02\xff" * 100)
    binary = server.ai_system_read(tmpdb, "binary.bin")
    assert binary["ok"] is False


def test_referential_save_uses_exact_previous_text(tmpdb):
    vault = Vault(tmpdb)
    vault.setup("correct horse battery staple")
    history = [{"role": "user", "content": "plan?"},
               {"role": "assistant", "content": "EXACT NOTE\nBoil water for one minute."}]
    events = list(server.vault_save_fast_events(
        tmpdb, vault, "save this as a note", history))
    assert events[-1]["type"] == "done"
    assert "Saved to the encrypted vault" in events[-1]["content"]
    listed = server.ai_vault_notes_list(tmpdb, vault)
    assert listed["count"] == 1
    got = server.ai_vault_note_get(tmpdb, vault, title="EXACT NOTE")
    assert got["ok"] and got["note"]["body"] == "EXACT NOTE\nBoil water for one minute."

    assert assistant.referential_save_intent("save this as a note") is True
    assert assistant.referential_save_intent("save a note about water") is False
    assert assistant.referential_save_intent("save this note: buy water") is False


def test_tool_selection_is_intent_scoped():
    base = {"tools": True, "tools_auto": True, "system_tools": False}
    note_names = {s["function"]["name"] for s in assistant._tools_for_turn(
        base, "save a note titled water plan", lambda name, args: {})}
    assert "save_note" in note_names
    assert "query_inventory" not in note_names
    assert len(note_names) <= 6

    task_names = {s["function"]["name"] for s in assistant._tools_for_turn(
        base, "what tasks are open", lambda name, args: {})}
    assert task_names == {"list_tasks", "create_task", "complete_task", "update_task", "list_due_tasks", "discover_tools"}

    file_names = {s["function"]["name"] for s in assistant._tools_for_turn(
        {**base, "system_tools": True}, "read the file notes.txt", lambda name, args: {})}
    assert file_names == {"list_system_directory", "read_system_file", "write_system_file", "discover_tools"}

    calc_names = {s["function"]["name"] for s in assistant._tools_for_turn(
        base, "calculate wind chill for 0 C and 20 km/h", lambda name, args: {})}
    assert "calculate" in calc_names and "adjust_inventory" not in calc_names

    nav_names = {s["function"]["name"] for s in assistant._tools_for_turn(
        base, "convert 43.48 -111.98 to mgrs and show the bearing", lambda name, args: {})}
    assert "convert_coordinates" in nav_names and "distance_bearing" in nav_names


def test_write_preflight_requires_confirmation(tmpdb):
    vault = Vault(tmpdb)
    preflight = server.assistant_tool_preflight(tmpdb, vault)

    events = preflight("create_task", {"title": "Inspect filter"})
    first = next(events)
    assert first["type"] == "tool_confirm_required"
    with server._CONFIRM_LOCK:
        server._CONFIRM_PENDING[first["id"]]["approved"] = True
    assert list(events) == []

    denied = preflight("create_task", {"title": "Second task"})
    first = next(denied)
    with server._CONFIRM_LOCK:
        server._CONFIRM_PENDING[first["id"]]["approved"] = False
    with pytest.raises(assistant.ToolDenied):
        list(denied)


def test_calculators_and_navigation_tools(tmpdb):
    calc_list = server.ai_calc_list()
    assert calc_list["ok"] and calc_list["count"] > 10
    assert any(c["name"] == "wind_chill_c" for c in calc_list["calculators"])
    calc = server.ai_calculate("wind_chill_c", {"temp_c": 0, "wind_kmh": 20})
    assert calc["ok"] and "result" in calc
    unknown = server.ai_calculate("not_a_calculator")
    assert unknown["ok"] is False

    coords = server.ai_convert_coordinates(43.48, -111.98)
    assert coords["ok"] and coords["mgrs"] and coords["utm"]

    dist = server.ai_distance_bearing(tmpdb, 43.48, -111.98, 43.50, -112.00)
    assert dist["ok"] and 0 < dist["distance_km"] < 10
    assert dist["bearing_cardinal"]

    created = server.ai_waypoint_create(tmpdb, "Ridge Cache", 43.5, -112.0, type="CACHE")
    assert created["ok"] and created.get("undo", {}).get("token")
    waypoints = server.ai_waypoints_list(tmpdb, query="ridge")
    assert waypoints["ok"] and any(w["name"] == "Ridge Cache" for w in waypoints["waypoints"])


def test_medical_read_tools(tmpdb):
    tmpdb.set_setting("assistant_medical_tools", True)
    pid = tmpdb.insert("patients", {
        "callsign": "RAVEN", "name": "Test Patient", "age": 40, "sex": "F",
        "weight_kg": 70, "blood_type": "O+", "allergies": "penicillin",
        "meds": "none", "history": "hypertension", "triage": "PRIORITY",
        "status": "OPEN", "note": "stable", "created": "2026-01-01T00:00:00+00:00",
        "updated": "2026-01-01T00:00:00+00:00",
    })
    tmpdb.insert("vitals", {
        "ts": "2026-01-01T01:00:00+00:00", "patient_id": pid, "hr": 88, "rr": 16,
        "sys": 120, "dia": 80, "spo2": 98, "temp_c": 37.0, "glucose": 100,
        "pain": 2, "avpu": "A", "note": "ok",
    })
    tmpdb.insert("medication_log", {
        "ts": "2026-01-01T02:00:00+00:00", "patient_id": pid, "medication": "aspirin",
        "dose": "81 mg", "route": "PO", "administered_by": "operator",
        "indication": "headache", "reaction": "none", "note": "",
    })
    listed = server.ai_patients_list(tmpdb, query="raven")
    assert listed["ok"] and listed["patients"][0]["callsign"] == "RAVEN"

    patient = server.ai_patient_get(tmpdb, callsign="RAVEN")
    assert patient["ok"] and patient["patient"]["allergies"] == "penicillin"
    assert patient["vitals"][0]["hr"] == 88
    assert patient["medications"][0]["medication"] == "aspirin"

    vitals = server.ai_vitals_list(tmpdb, callsign="RAVEN")
    assert vitals["ok"] and vitals["vitals"][0]["spo2"] == 98
    meds = server.ai_medications_list(tmpdb, callsign="RAVEN")
    assert meds["ok"] and meds["medications"][0]["dose"] == "81 mg"

    tmpdb.set_setting("assistant_medical_tools", False)
    disabled = server.ai_patients_list(tmpdb)
    assert disabled["ok"] is False and "disabled" in disabled["error"]


def test_medical_tools_are_opt_in():
    base = assistant.tool_specs()
    assert "get_patient" not in {s["function"]["name"] for s in base}
    enabled = assistant.tool_specs({"medical_tools": True})
    assert {"list_patients", "get_patient", "list_vitals", "list_medications"} <= {
        s["function"]["name"] for s in enabled}

    cfg = {"tools": True, "tools_auto": True, "medical_tools": True}
    names = {s["function"]["name"] for s in assistant._tools_for_turn(
        cfg, "show patient RAVEN vitals and meds", lambda name, args: {})}
    assert {"list_patients", "get_patient", "list_vitals", "list_medications"} <= names
    assert "adjust_inventory" not in names


def test_record_editing_and_listing_tools(tmpdb):
    task = server.ai_task_create(tmpdb, "Inspect filter")["task"]
    updated = server.ai_task_update(tmpdb, task_id=task["id"], detail="Check gasket",
                                    priority="PRIORITY", done=False)
    assert updated["ok"] and updated["task"]["detail"] == "Check gasket"
    assert updated.get("undo", {}).get("token")

    inc = server.ai_incident_create(tmpdb, "Gate fault", severity="WARNING")["incident"]
    listed = server.ai_incidents_list(tmpdb)
    assert listed["ok"] and any(i["id"] == inc["id"] for i in listed["incidents"])
    edited = server.ai_incident_update(tmpdb, incident_id=inc["id"], severity="CRITICAL",
                                       detail="Sensor failed")
    assert edited["ok"] and edited["incident"]["severity"] == "CRITICAL"

    log = server.ai_log_save(tmpdb, "Old log title", "Body text")
    edited_log = server.ai_mission_log_update(tmpdb, log["id"], title="New log title",
                                              body="Updated text")
    assert edited_log["ok"] and edited_log["item"]["title"] == "New log title"
    deleted_log = server.ai_mission_log_delete(tmpdb, log["id"])
    assert deleted_log["ok"] and deleted_log.get("undo", {}).get("token")
    assert tmpdb.one("SELECT count(*) c FROM log_entries WHERE id=?", (log["id"],))["c"] == 0

    item = server.ai_inventory_adjust(tmpdb, name="Old rope", qty=2)["item"]
    deleted_item = server.ai_inventory_delete(tmpdb, item_id=item["id"])
    assert deleted_item["ok"] and deleted_item.get("undo", {}).get("token")
    assert tmpdb.one("SELECT count(*) c FROM inventory WHERE id=?", (item["id"],))["c"] == 0

    kit = server.CHECKLIST_DATA["kits"][0]
    item_id = kit["items"][0]["id"]
    server.ai_checklist_update(tmpdb, kit_id=kit["id"], item_id=item_id, checked=True)
    reset = server.ai_checklist_reset(tmpdb, kit["id"])
    assert reset["ok"] and reset.get("undo", {}).get("token")
    assert tmpdb.one("SELECT count(*) c FROM checklist_state WHERE kit_id=?", (kit["id"],))["c"] == 0


def test_library_page_and_section_citations(tmpdb):
    from darksec import library

    doc = _add_doc(
        tmpdb, "FIELD MANUAL.pdf",
        "CHAPTER 1 SAFETY\nWater purification steps.\f"
        "CHAPTER 2 SHELTER\nShelter construction notes.\f"
        "CHAPTER 3 FOOD\nFood storage guidance.",
    )
    tmpdb.execute("UPDATE library_docs SET pages=3 WHERE id=?", (doc,))

    focused = library.document_excerpt(tmpdb, doc, query="construction notes", max_chars=600)
    assert focused["focus"] is True
    assert focused["pages"] == [2, 2]
    assert focused["page_count"] == 3
    assert "page 2" in focused["citation"]
    assert any("SHELTER" in section for section in focused["sections"])

    page_two = library.document_excerpt(tmpdb, doc, page=2, max_chars=600)
    assert "Shelter construction" in page_two["text"]
    assert "Water purification" not in page_two["text"]
    assert page_two["pages"] == [2, 2]
    assert page_two["unit"] == "page"

    span = library.document_excerpt(tmpdb, doc, page=2, span=2, max_chars=600)
    assert span["pages"] == [2, 3]
    assert "Food storage" in span["text"]

    try:
        library.document_excerpt(tmpdb, doc, page=9)
    except ValueError as exc:
        assert "outside this document" in str(exc)
    else:
        raise AssertionError("out-of-range page should fail")

    assert library.page_for_query(str(tmpdb.one(
        "SELECT text FROM library_docs WHERE id=?", (doc,))["text"]), "food") == 3
    assert library._normalize_page_breaks("one\n\f\n\ntwo\f") == "one\ftwo"


def test_library_tool_declares_page_citation_parameters():
    spec = next(s for s in assistant.tool_specs()
                if s["function"]["name"] == "get_library_document")
    props = spec["function"]["parameters"]["properties"]
    assert {"query", "page", "span", "max_chars"} <= set(props)
    assert "page" in spec["function"]["description"].lower()


def test_sitrep_generation_and_save_tools(tmpdb):
    out = server.ai_sitrep(tmpdb)
    assert out["ok"] is True
    assert "FIELD SITUATION REPORT" in out["brief"]
    assert "STANCE:" in out["brief"]

    saved = server.ai_sitrep_save(tmpdb, note="shift change")
    assert saved["ok"] is True and saved["id"]
    row = tmpdb.one("SELECT * FROM log_entries WHERE id=?", (saved["id"],))
    assert "OPERATOR NOTE: shift change" in row["body"]
    assert "sitrep" in row["tags"]
    assert saved["undo"]["token"]

    cfg = {"tools": True, "tools_auto": True}
    names = {s["function"]["name"] for s in assistant._tools_for_turn(
        cfg, "give me a sitrep and save it to the log", lambda name, args: {})}
    assert {"get_sitrep", "save_sitrep"} <= names


def test_opsec_masks_position_in_brief_and_live_status(tmpdb):
    tmpdb.set_setting("lat", 39.8283)
    tmpdb.set_setting("lon", -98.5795)
    tmpdb.set_setting("opsec_mode", True)

    text = server.build_brief(tmpdb)
    assert "39.8283" not in text and "-98.5795" not in text
    assert "OP//MASKED" in text
    assert "SOURCE: MASKED" in text

    compact = server.assistant_live_status_compact(tmpdb)
    assert compact["position"].get("redacted") is True
    assert "lat" not in compact["position"] and "lon" not in compact["position"]


def test_tile_source_cooldown_suppresses_repeated_fetches(monkeypatch):
    from darksec import tilecache

    calls = []

    def fail(*args, **kwargs):
        calls.append(1)
        raise OSError("network is unreachable")

    monkeypatch.setattr(tilecache.requests, "get", fail)
    monkeypatch.setattr(tilecache, "_throttle", lambda: None)
    monkeypatch.setattr(tilecache, "FETCH_RETRY_DELAY", 0)
    tilecache._source_offline_until.clear()
    try:
        assert tilecache.fetch_tile(10, 1, 1, "esri_imagery") is None
        with pytest.raises(tilecache.TileBlocked):
            tilecache.fetch_tile(10, 2, 1, "esri_imagery")
        # The first call gets one cheap transient retry before the source goes
        # into cooldown; the second call is suppressed without another request.
        assert len(calls) == tilecache.FETCH_RETRIES + 1
    finally:
        tilecache._source_offline_until.clear()


def test_image_only_documents_are_not_reextracted_every_index(tmpdb):
    from darksec import library

    name = "SCANNED MANUAL.pdf"
    doc_id = _add_doc(tmpdb, name, "", category="MANUALS")
    doc = {
        "path": f"/tmp/{name}", "name": name, "category": "MANUALS",
        "rel_path": f"manuals/{name}", "size": 0, "mtime": 1.0, "ext": ".pdf",
    }
    _, needs_text = library._upsert_meta(tmpdb, doc)
    assert needs_text is False
    _, forced = library._upsert_meta(tmpdb, doc, force=True)
    assert forced is True
    doc["size"] = 123
    _, changed = library._upsert_meta(tmpdb, doc)
    assert changed is True
    assert tmpdb.one("SELECT text_ts FROM library_docs WHERE id=?", (doc_id,))["text_ts"] is None


# --------------------------------------------------------------- discovery
def test_tools_for_turn_offers_discovery_for_unknown_intents(tmpdb):
    cfg = assistant._settings(tmpdb)
    specs = assistant._tools_for_turn(cfg, "hello there", lambda name, args: {})
    assert [s["function"]["name"] for s in specs] == ["discover_tools"]

    specs = assistant._tools_for_turn(cfg, "check my tasks", lambda name, args: {})
    names = [s["function"]["name"] for s in specs]
    assert "list_tasks" in names and "discover_tools" in names


def test_tools_for_turn_stays_off_without_executor(tmpdb):
    cfg = assistant._settings(tmpdb)
    assert assistant._tools_for_turn(cfg, "check my tasks", None) is None


def test_discover_tools_ranks_relevant_tools(tmpdb):
    cfg = assistant._settings(tmpdb)
    out = assistant.discover_tools(cfg, "what's running low in my inventory stock")
    names = [t["name"] for t in out["tools"]]
    assert out["ok"] is True
    assert "query_inventory" in names or "adjust_inventory" in names


def test_discover_tools_unknown_query_reports_groups(tmpdb):
    cfg = assistant._settings(tmpdb)
    out = assistant.discover_tools(cfg, "frobnicate the flux capacitor")
    assert out["ok"] is False
    assert out["tools"] == []
    assert "vault" in out["groups"]


def test_discover_expands_payload_and_respects_caps(tmpdb):
    cfg = assistant._settings(tmpdb)
    payload = {"tools": [assistant.DISCOVER_TOOL_SPEC]}
    budget = {}
    out = assistant._discover_and_expand(cfg, {"query": "inventory"}, payload, budget)
    names = [s["function"]["name"] for s in payload["tools"]]
    assert "query_inventory" in names
    assert set(out["added"]) <= set(names)

    # One more call is allowed, then the per-request budget stops it.
    assistant._discover_and_expand(cfg, {"query": "tasks"}, payload, budget)
    blocked = assistant._discover_and_expand(cfg, {"query": "tasks"}, payload, budget)
    assert blocked["ok"] is False


# ---------------------------------------------------------------- sources
def test_library_context_reports_cited_sources_with_pages(tmpdb):
    text = ("page one about shelter\n\f"
            "page two about water filters and storage\n\f"
            "page three about water treatment")
    doc_id = _add_doc(tmpdb, "WATER MANUAL.pdf", text)
    tmpdb.fts_upsert(doc_id, "WATER MANUAL.pdf", "/tmp/WATER MANUAL.pdf", "MANUALS", text)

    sources = []
    out = assistant._library_context(tmpdb, "water filters and storage manual",
                                     sources_out=sources)
    assert "WATER MANUAL.pdf" in out
    assert sources
    assert sources[0]["id"] == doc_id
    assert sources[0]["name"] == "WATER MANUAL.pdf"
    assert sources[0]["page"] == 2


def test_build_messages_fills_source_metadata(tmpdb):
    text = "water filters and storage on page one\n\fwater filters and storage on page two"
    doc_id = _add_doc(tmpdb, "FILTER GUIDE.pdf", text)
    tmpdb.fts_upsert(doc_id, "FILTER GUIDE.pdf", "/tmp/FILTER GUIDE.pdf", "MANUALS", text)

    meta = {}
    msgs = assistant.build_messages(tmpdb, "according to the filter manual, which filter should i use?",
                                    meta=meta)
    assert msgs and meta["sources"]
    assert meta["sources"][0]["id"] == doc_id


def test_history_meta_packs_sources():
    packed = server.history_meta({"done_reason": "stop", "sources": [{"id": 1, "name": "A.pdf"}]})
    assert json.loads(packed) == {"done_reason": "stop", "sources": [{"id": 1, "name": "A.pdf"}]}
    assert server.history_meta({"done_reason": "length"}) == "length"
    assert server.history_meta({}) == ""


# ------------------------------------------------------------ field tools
def test_tool_selection_includes_field_reads(tmpdb):
    cfg = assistant._settings(tmpdb)

    def names(query):
        return {s["function"]["name"] for s in
                assistant._tools_for_turn(cfg, query, lambda n, a: {})}

    assert "get_weather" in names("what's the weather forecast")
    assert "get_defcon" in names("what is the defcon threat level")
    assert "list_trips" in names("any trip check-in due")
    assert "list_low_stock" in names("what's running low in stock")


def test_low_stock_and_due_tasks(tmpdb):
    tmpdb.insert("inventory", {"name": "WATER FILTER", "qty": 1, "unit": "ea",
                               "min_qty": 3, "category": "WATER"})
    tmpdb.insert("inventory", {"name": "ROPE", "qty": 10, "unit": "m",
                               "min_qty": 2, "category": "GEAR"})
    low = server.ai_low_stock(tmpdb)
    assert low["count"] == 1 and low["items"][0]["name"] == "WATER FILTER"

    stamp = "2026-01-01T00:00:00+00:00"
    tmpdb.insert("tasks", {"ts": stamp, "title": "OLD", "due": "2020-01-01", "done": 0})
    tmpdb.insert("tasks", {"ts": stamp, "title": "FUTURE", "due": "2999-01-01", "done": 0})
    tmpdb.insert("tasks", {"ts": stamp, "title": "DONE", "due": "2020-01-01", "done": 1})
    due = server.ai_due_tasks(tmpdb)
    names = [t["title"] for t in due["items"]]
    assert names[0] == "OLD" and due["items"][0]["overdue"] is True
    assert "DONE" not in names
    assert [t["title"] for t in server.ai_due_tasks(tmpdb, days=1)["items"]] == ["OLD"]


def test_trips_tool_reads_local_plans(tmpdb):
    tmpdb.insert("trip_plans", {
        "name": "RIDGE RUN", "departure_at": "2026-01-01T08:00:00+00:00",
        "return_at": "2026-01-02T08:00:00+00:00",
        "created": "2026-01-01T00:00:00+00:00", "status": "PLANNED",
    })
    out = server.ai_trips_list(tmpdb)
    assert out["count"] == 1 and out["items"][0]["name"] == "RIDGE RUN"
    assert server.ai_trips_list(tmpdb, status="ACTIVE")["count"] == 0


def test_vault_notes_search_requires_unlock(tmpdb):
    vault = Vault(tmpdb)
    vault.setup("correct horse battery staple")
    server.ai_note_save(tmpdb, vault, "Water Plan", "Boil water for one minute.", "water")
    hits = server.ai_vault_notes_search(tmpdb, vault, "boil")
    assert hits["count"] == 1 and hits["notes"][0]["title"] == "Water Plan"
    assert "minute" in hits["notes"][0]["snippet"]
    vault.lock()
    with pytest.raises(ValueError, match="Vault is locked"):
        server.ai_vault_notes_search(tmpdb, vault, "boil")


def test_weather_tool_uses_cached_snapshot(tmpdb, monkeypatch):
    monkeypatch.setattr(server, "local_weather_snapshot",
                        lambda db: {"temp_c": 12.5, "condition": "rain"})
    out = server.ai_weather_status(tmpdb)
    assert out["ok"] and out["temp_c"] == 12.5
    monkeypatch.setattr(server, "local_weather_snapshot", lambda db: None)
    assert server.ai_weather_status(tmpdb)["ok"] is False


def test_defcon_tool_trims_payload(monkeypatch):
    from darksec import defcon
    monkeypatch.setattr(defcon, "fetch", lambda force=False: {
        "level": 4, "codename": "X", "readiness": "r", "summary": "s", "driver": "",
        "commands": [{"name": "c1", "level": 4, "category": "x"}],
        "markets": [], "error": None, "stale": False, "cache_age_s": 0,
        "command_summary": {"total": 1},
    })
    out = server.ai_defcon_status()
    assert out["ok"] and out["level"] == 4
    assert out["top_commands"][0]["name"] == "c1"


# ---------------------------------------------------------------- plan mode
def test_plan_first_turn_disables_tools(tmpdb, monkeypatch):
    seen = {}

    class Resp:
        content = b"x"

        def raise_for_status(self):
            pass

        def json(self):
            return {"message": {"content": "1. Check the generator\nAWAITING APPROVAL"},
                    "done": True, "model": "test-model"}

    def post(url, headers=None, data=None, timeout=None, stream=False):
        seen["payload"] = json.loads(data)
        return Resp()

    monkeypatch.setattr(assistant.requests, "post", post)
    prompt = "create a task to check the generator"
    executor = lambda name, args: {}

    out = assistant.chat(tmpdb, prompt, model="test-model", tool_executor=executor,
                         plan_first=True)
    assert out["plan"] is True
    assert "tools" not in seen["payload"]
    assert "PLAN MODE" in seen["payload"]["messages"][0]["content"]
    assert "AWAITING APPROVAL" in seen["payload"]["messages"][0]["content"]

    assistant.chat(tmpdb, prompt, model="test-model", tool_executor=executor,
                   plan_first=False)
    assert "tools" in seen["payload"]


def test_history_meta_carries_plan_flag():
    packed = server.history_meta({"done_reason": "stop", "plan": True})
    assert json.loads(packed) == {"done_reason": "stop", "plan": True}
    combined = server.history_meta({"done_reason": "stop", "plan": True,
                                    "sources": [{"id": 2, "name": "B.pdf"}]})
    assert json.loads(combined) == {"done_reason": "stop", "plan": True,
                                    "sources": [{"id": 2, "name": "B.pdf"}]}


# ---------------------------------------------------------------- memory
def test_memory_tool_is_confirmable_and_selected(tmpdb):
    cfg = assistant._settings(tmpdb)
    names = {s["function"]["name"] for s in
             assistant._tools_for_turn(cfg, "remember that team lead is Ana", lambda n, a: {})}
    assert "remember_fact" in names
    assert "remember_fact" in assistant.CONFIRMABLE_TOOLS

    summary, detail = server._confirm_preview(tmpdb, "remember_fact", {"text": "Team lead is Ana"})
    assert summary == "Remember standing fact" and "Ana" in detail


def test_build_messages_injects_operator_memory(tmpdb):
    tmpdb.insert("assistant_memory", {"text": "Base is the ridge cabin",
                                      "source": "operator",
                                      "created": "2026-01-01T00:00:00+00:00"})
    msgs = assistant.build_messages(tmpdb, "where is base?")
    assert "ridge cabin" in msgs[0]["content"]


def test_build_messages_reports_trimmed_history(tmpdb):
    history = [{"role": "user", "content": "x" * 900},
               {"role": "assistant", "content": "y" * 900}] * 6
    meta = {}
    assistant.build_messages(tmpdb, "hello", history=history, max_chars=1500,
                             max_messages=4, meta=meta)
    trimmed = meta.get("history_trimmed") or {}
    assert trimmed.get("dropped", 0) > 0
    assert trimmed.get("kept") == 1

    meta2 = {}
    assistant.build_messages(tmpdb, "hello",
                             history=[{"role": "user", "content": "hi"}], meta=meta2)
    assert "history_trimmed" not in meta2


# ---------------------------------------------------------------- clock
def test_time_question_detection():
    assert assistant.time_question("what time is it?")
    assert assistant.time_question("what's the date today")
    assert not assistant.time_question("what time is it and what tasks are due")
    assert not assistant.time_question("check my inventory")


def test_time_reply_is_authoritative(tmpdb):
    import re
    out = server.ai_time_reply(tmpdb)
    assert out["ok"] and out["model"] == "clock"
    assert "Local time" in out["content"] and "UTC" in out["content"]
    assert len(re.findall(r"\d{2}:\d{2}:\d{2}", out["content"])) >= 2


def test_time_context_includes_local_and_utc(tmpdb):
    cfg = assistant._settings(tmpdb)
    text = assistant.time_context(cfg)
    assert "Current local time:" in text and "UTC:" in text and "weekday:" in text


def test_almanac_tool_is_selected_and_computed(tmpdb):
    cfg = assistant._settings(tmpdb)
    names = {s["function"]["name"] for s in
             assistant._tools_for_turn(cfg, "when is sunset tonight", lambda n, a: {})}
    assert "get_almanac" in names
    out = server.ai_almanac(tmpdb)
    assert out["ok"] is True
    assert out["sun"].get("next_set") or out["sun"].get("next_rise")
    assert out["moon"].get("phase_name")


# ------------------------------------------------------------ field actions
def test_power_log_tools(tmpdb):
    out = server.ai_power_log_entry(tmpdb, battery_pct=82, solar_kwh=1.4, note="morning")
    assert out["ok"] and out["id"]
    assert server.ai_power_log_entry(tmpdb, note="nothing")["ok"] is False
    read = server.ai_power_log_read(tmpdb)
    assert read["count"] == 1
    assert read["items"][0]["battery_pct"] == 82
    assert read["items"][0]["solar_kwh"] == 1.4


def test_cbrn_tool_trims_payload(tmpdb, monkeypatch):
    monkeypatch.setattr(server.intel, "cbrn_status", lambda d, lat, lon: {
        "space_weather": {"kp": 3.5, "scales": {"R": 0}},
        "radiation": {"local": {"dose_rate_usv_h": 0.12, "ts": "2026-01-01"},
                      "public": [{"value": 0.1, "unit": "uSv/h", "captured_at": "x", "location_name": "y"}]},
        "volcano": {"items": [1, 2]}, "hazards": {"items": [1]},
        "air_quality": {"current": {"aqi": 42, "category": "Good"}},
    })
    out = server.ai_cbrn_status(tmpdb)
    assert out["ok"] and out["kp"] == 3.5
    assert out["local_dose_usv_h"] == 0.12
    assert out["public_radiation_reports"] == 1
    assert out["volcano_reports"] == 2 and out["hazard_events"] == 1
    assert out["air_quality"]["aqi"] == 42


def test_nearby_events_filters_and_sorts(tmpdb, monkeypatch):
    # Default position is roughly Kansas; one event close, one far.
    monkeypatch.setattr(server.intel, "live_events", lambda d, limit=60: [
        {"title": "FAR", "lat": 10.0, "lon": 10.0, "source": "GDACS", "severity": "INFO"},
        {"title": "CLOSE", "lat": 39.83, "lon": -98.58, "source": "USGS", "severity": "WARNING"},
        {"title": "MID", "lat": 40.5, "lon": -99.0, "source": "NWS", "severity": "INFO"},
    ])
    out = server.ai_nearby_events(tmpdb, radius_km=150)
    titles = [e["title"] for e in out["events"]]
    assert titles[0] == "CLOSE" and "MID" in titles and "FAR" not in titles
    assert out["events"][0]["distance_km"] < out["events"][1]["distance_km"]


def test_trip_action_transitions(tmpdb):
    from fastapi import HTTPException

    trip_id = tmpdb.insert("trip_plans", {
        "name": "RIDGE RUN", "departure_at": "2026-01-01T08:00:00+00:00",
        "return_at": "2026-01-02T08:00:00+00:00",
        "created": "2026-01-01T00:00:00+00:00", "status": "PLANNED",
    })
    started = server.trip_action(tmpdb, trip_id, "start")
    assert started["item"]["status"] == "ACTIVE"
    checked = server.trip_action(tmpdb, trip_id, "check-in")
    assert "locally" in checked["note"].lower()
    finished = server.trip_action(tmpdb, trip_id, "finish")
    assert finished["item"]["status"] == "COMPLETED"
    with pytest.raises(HTTPException):
        server.trip_action(tmpdb, trip_id, "start")


def test_new_field_tools_are_selected_and_previewed(tmpdb):
    cfg = assistant._settings(tmpdb)
    names = {s["function"]["name"] for s in assistant._tools_for_turn(
        cfg, "how is my battery and solar power", lambda n, a: {})}
    assert "read_power_log" in names and "log_power_entry" in names

    names = {s["function"]["name"] for s in assistant._tools_for_turn(
        cfg, "what is the radiation dose and kp", lambda n, a: {})}
    assert "get_cbrn_status" in names

    names = {s["function"]["name"] for s in assistant._tools_for_turn(
        cfg, "any events near me", lambda n, a: {})}
    assert "nearby_events" in names

    summary, detail = server._confirm_preview(tmpdb, "log_power_entry",
                                             {"battery_pct": 74, "solar_kwh": 0.8})
    assert summary == "Log power reading" and "74" in detail and "solar" in detail


# ---------------------------------------------------------------- weather
def test_weather_question_detection():
    assert assistant.weather_question("what's the weather outside")
    assert assistant.weather_question("how cold is it today")
    assert not assistant.weather_question("what's the weather and my open tasks")
    assert not assistant.weather_question("check my inventory")


def test_weather_reply_is_deterministic(tmpdb, monkeypatch):
    monkeypatch.setattr(server, "local_weather_snapshot", lambda db: {
        "temp_c": -3.5, "apparent_c": -8.2, "condition": "overcast",
        "wind_kmh": 8.0, "gust_kmh": 18.0, "precip_mm": 0.0,
        "humidity_pct": 47, "pressure_hpa": 1018.8,
        "status": "OK", "age_seconds": 120, "source": "Open-Meteo",
        "forecast": [{"date": "2026-12-22", "temp_max_c": -0.8,
                      "temp_min_c": -5.3, "condition": "overcast"}],
        "location_mismatch": False,
    })
    out = server.ai_weather_reply(tmpdb)
    assert out["model"] == "weather"
    assert "25.7 °F" in out["content"] and "-3.5 °C" in out["content"]
    assert "2 min ago" in out["content"]
    assert "OVERCAST" in out["content"]


def test_weather_reply_without_cache(tmpdb, monkeypatch):
    monkeypatch.setattr(server, "local_weather_snapshot", lambda db: None)
    out = server.ai_weather_reply(tmpdb)
    assert "No cached weather" in out["content"]


def test_weather_tool_reports_both_units(tmpdb, monkeypatch):
    monkeypatch.setattr(server, "local_weather_snapshot",
                        lambda db: {"temp_c": 12.5, "wind_kmh": 10.0})
    out = server.ai_weather_status(tmpdb)
    assert out["temp_f"] == 54.5 and out["wind_mph"] == 6.2
    assert out["units_note"]


# --------------------------------------------------------------- grounding
def test_live_info_question_detection():
    assert assistant.live_info_question("where am i")
    assert assistant.live_info_question("what's happening right now")
    assert assistant.live_info_question("is my intel current")
    assert not assistant.live_info_question("write me a poem")


def test_grounding_is_injected_into_messages(tmpdb):
    msgs = assistant.build_messages(
        tmpdb, "what's the current status",
        grounding={"position": {"lat": 43.48, "lon": -111.98},
                   "feeds": {"stale": 2, "error": 0}},
        include_tools=False)
    text = "\n".join(m["content"] for m in msgs)
    assert "Pre-fetched live status" in text
    assert "43.48" in text


def test_position_phrasing_selects_live_tool(tmpdb):
    cfg = assistant._settings(tmpdb)
    names = {s["function"]["name"] for s in
             assistant._tools_for_turn(cfg, "where am i", lambda n, a: {})}
    assert "get_live_status" in names


def test_chat_request_passes_grounding(tmpdb):
    _, _, payload, _ = assistant._chat_request(
        tmpdb, "what's the status", model="m", grounding={"online": True})
    assert any("Pre-fetched live status" in m["content"] for m in payload["messages"])
