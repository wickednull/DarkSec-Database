"""API-level regression tests.

These run against a throwaway database (see conftest.py) and never touch the
operator's real fielddata tree. They are intentionally black-box: the goal is
to pin the contract the UI depends on while the backend is refactored.
"""
from __future__ import annotations

import json
import uuid

from fastapi.testclient import TestClient

from darksec import config


def _unique(prefix: str) -> str:
    return f"{prefix}-{uuid.uuid4().hex[:10]}"


# --------------------------------------------------------------------- auth
def test_api_requires_authentication(anon):
    assert anon.get("/api/health").status_code == 401
    assert anon.get("/api/dashboard").status_code == 401


def test_token_bootstrap_sets_cookie(anon):
    resp = anon.get("/?token=test-token", follow_redirects=False)
    assert resp.status_code == 303
    assert resp.headers["location"].startswith("/ui/")
    assert anon.cookies.get("darksec_session") == "test-token"


def test_bad_token_is_rejected(anon):
    assert anon.get("/?token=nope").status_code == 403


def test_mutation_without_csrf_is_rejected(app):
    with TestClient(app, base_url="http://127.0.0.1") as c:
        c.cookies.set("darksec_session", "test-token")
        resp = c.post("/api/records/tasks", json={"title": "csrf should fail"})
        assert resp.status_code == 403


def test_security_headers(client):
    resp = client.get("/api/health")
    assert resp.headers["x-content-type-options"] == "nosniff"
    assert resp.headers["x-frame-options"] == "SAMEORIGIN"
    assert "default-src 'self'" in resp.headers["content-security-policy"]


def test_foreign_host_is_rejected(client):
    resp = client.get("/api/health", headers={"Host": "evil.example"})
    assert resp.status_code == 400


# ------------------------------------------------------------------- status
def test_health_and_status(client):
    health = client.get("/api/health").json()
    assert health["ok"] is True
    assert health["app"] == "DarkSec"

    status = client.get("/api/status").json()
    for key in ("settings", "readiness", "library", "hardware", "system", "counts", "db_schema"):
        assert key in status
    assert status["readiness"]["source"] == "automated"
    assert status["db_schema"]["ok"] is True
    assert status["db_schema"]["version"] >= 1


def test_dashboard_shape(client):
    data = client.get("/api/dashboard").json()
    for key in ("readiness", "almanac", "feeds", "tasks", "sitrep", "weather", "inventory", "threat"):
        assert key in data
    assert 0 <= data["readiness"]["score"] <= 100


def test_status_survives_inventory_rows(client):
    """readiness() iterates inventory; sqlite3.Row is not a dict."""
    item = client.post("/api/records/inventory", json={
        "name": _unique("row-test"), "qty": 1, "min_qty": 0,
        "expires": "2030-01-01",
    }).json()["item"]
    try:
        assert client.get("/api/status").status_code == 200
        dash = client.get("/api/dashboard").json()
        assert any(row["id"] == item["id"] for row in dash["inventory"])
    finally:
        client.delete(f"/api/records/inventory/{item['id']}")


def test_nearby_events_skip_weather_and_traffic(tmp_path):
    """The local picture is incidents, not forecasts, aircraft or catalogues."""
    import json
    from datetime import datetime, timezone

    from darksec import sitrep
    from darksec.db import Database

    db = Database(str(tmp_path / "sitrep.db"))
    now = datetime.now(timezone.utc).isoformat()

    def put(feed_id, items):
        db.execute("UPDATE feeds SET payload=?, status='OK', fetched_at=? WHERE id=?",
                   (json.dumps({"items": items}), now, feed_id))

    put("open_meteo_weather", [{"title": "Forecast", "lat": 39.7, "lon": -104.99, "time": now}])
    put("opensky_states", [{"title": "AAL123", "severity": "INFO", "lat": 39.71, "lon": -104.98, "time": now}])
    put("usgs_quakes", [{"title": "M 4.1 quake", "severity": "ALERT", "lat": 39.75, "lon": -105.0, "time": now}])
    put("nws_alerts", [{"title": "Thunderstorm warning", "severity": "SEVERE", "lat": 39.9, "lon": -104.6, "time": now}])

    titles = [e["title"] for e in sitrep.events_near(db, 39.7392, -104.9903, radius_km=500)]
    assert "M 4.1 quake" in titles
    assert "Thunderstorm warning" in titles
    assert "Forecast" not in titles
    assert "AAL123" not in titles
    db.close()


def test_readiness_weights_sum_to_100(client):
    readiness = client.get("/api/status").json()["readiness"]
    assert sum(c["weight"] for c in readiness["categories"]) == 100
    assert readiness["categories"][0]["score"] <= 100


def test_readiness_position_risk_scales_with_source(client):
    original = client.get("/api/settings").json()

    def risk_for(source):
        client.put("/api/settings", json={"position_source": source})
        categories = client.get("/api/status").json()["readiness"]["categories"]
        return next(c["risk"] for c in categories if c["category"] == "POSITION")

    try:
        assert risk_for("unverified") == 4
        assert risk_for("manual") == 2
        assert risk_for("gpsd") == 4  # no fix timestamp -> treated as stale
        assert risk_for("geocoded") == 2
        assert risk_for("gpsd") > risk_for("manual")
    finally:
        client.put("/api/settings", json={
            "position_source": original["position_source"],
            "position_fix_at": original.get("position_fix_at") or "",
        })


def test_accept_stale_gps_fix_checks_location_and_resets_staleness(client):
    from datetime import datetime, timedelta, timezone

    keys = ("lat", "lon", "position_source", "position_updated_at", "position_fix_at",
            "position_accepted_at", "position_stale_hours", "position_accept_radius_m")
    original = client.get("/api/settings").json()
    old = (datetime.now(timezone.utc) - timedelta(hours=24)).isoformat()
    try:
        assert client.put("/api/settings", json={
            "lat": 39.5, "lon": -98.2,
            "position_source": "gpsd",
            "position_updated_at": old,
            "position_fix_at": old,
            "position_accepted_at": "",
            "position_stale_hours": 6,
            "position_accept_radius_m": 500,
        }).status_code == 200

        assert client.post("/api/position/accept-stale", json={}).status_code == 400
        far = client.post("/api/position/accept-stale",
                          json={"lat": 39.52, "lon": -98.2})
        assert far.status_code == 409
        assert "outside" in far.json()["detail"].lower()

        near = client.post("/api/position/accept-stale",
                           json={"lat": 39.5001, "lon": -98.2001})
        assert near.status_code == 200
        assert near.json()["accepted_at"]
        accepted = client.get("/api/settings").json()["position_accepted_at"]
        assert accepted

        categories = client.get("/api/status").json()["readiness"]["categories"]
        position_risk = next(c["risk"] for c in categories if c["category"] == "POSITION")
        assert position_risk == 0

        # Once accepted it is fresh again; a second acceptance must be refused.
        assert client.post("/api/position/accept-stale",
                           json={"confirmed": True}).status_code == 400
    finally:
        client.put("/api/settings", json={key: original[key] for key in keys if key in original})


# ----------------------------------------------------------------- settings
def test_settings_round_trip_and_validation(client):
    original = client.get("/api/settings").json()
    updated = client.put("/api/settings", json={"callsign": "TESTWATCH"}).json()
    assert updated["callsign"] == "TESTWATCH"

    bad_key = client.put("/api/settings", json={"not_a_setting": 1})
    assert bad_key.status_code == 400

    bad_range = client.put("/api/settings", json={"lat": 999})
    assert bad_range.status_code == 400

    bad_tx = client.put("/api/settings", json={"sdr_tx_enabled": True})
    assert bad_tx.status_code == 400

    client.put("/api/settings", json={"callsign": original["callsign"]})


def test_critical_radius_setting(client):
    updated = client.put("/api/settings", json={"critical_radius_km": 750})
    assert updated.status_code == 200
    assert updated.json()["critical_radius_km"] == 750
    status = client.get("/api/status").json()
    assert status["readiness"]["critical_radius_km"] == 750

    bad = client.put("/api/settings", json={"critical_radius_km": 50})
    assert bad.status_code == 400

    client.put("/api/settings", json={"critical_radius_km": 2000})


# ------------------------------------------------------------------ records
def test_record_crud(client):
    title = _unique("task")
    created = client.post("/api/records/tasks", json={"title": title, "priority": "PRIORITY"})
    assert created.status_code == 200
    row = created.json()["item"]
    assert row["title"] == title

    listed = client.get("/api/records/tasks", params={"q": title}).json()
    assert listed["count"] >= 1
    assert any(item["id"] == row["id"] for item in listed["items"])

    fetched = client.get(f"/api/records/tasks/{row['id']}").json()
    assert fetched["priority"] == "PRIORITY"

    patched = client.patch(f"/api/records/tasks/{row['id']}", json={"done": True}).json()
    assert patched["item"]["done"] == 1

    assert client.delete(f"/api/records/tasks/{row['id']}").json()["deleted"] == row["id"]
    assert client.get(f"/api/records/tasks/{row['id']}").status_code == 404


def test_recurring_task_rolls_forward(client):
    title = _unique("recurring")
    created = client.post("/api/records/tasks", json={
        "title": title, "due": "2026-01-01 08:00", "recurrence": "WEEKLY",
    }).json()["item"]
    assert created["recurrence"] == "WEEKLY"

    patched = client.patch(f"/api/records/tasks/{created['id']}", json={"done": True}).json()
    assert patched["item"]["done"] == 1
    assert patched["next_task_id"]

    following = client.get(f"/api/records/tasks/{patched['next_task_id']}").json()
    assert following["done"] == 0
    assert following["recurrence"] == "WEEKLY"
    assert following["due"] == "2026-01-08 08:00"
    assert following["title"] == title

    client.delete(f"/api/records/tasks/{created['id']}")
    client.delete(f"/api/records/tasks/{patched['next_task_id']}")


def test_medication_log_and_summary(client):
    callsign = _unique("patient")
    patient = client.post("/api/records/patients", json={"callsign": callsign}).json()["item"]
    med = client.post("/api/records/medication_log", json={
        "patient_id": patient["id"], "medication": "TESTDRUG", "dose": "1 tablet",
        "route": "PO", "administered_by": "operator", "indication": "test",
    }).json()["item"]
    assert med["medication"] == "TESTDRUG"

    listed = client.get(f"/api/medical/patients/{patient['id']}/medications").json()["items"]
    assert any(item["id"] == med["id"] for item in listed)

    summary = client.get("/api/medical/summary").json()
    assert "recent_medications" in summary
    assert any(item["id"] == med["id"] for item in summary["recent_medications"])

    client.delete(f"/api/records/medication_log/{med['id']}")
    client.delete(f"/api/records/patients/{patient['id']}")


def test_feed_update_clears_cache_on_source_change(client):
    feeds = client.get("/api/feeds").json()["feeds"]
    original = next(f for f in feeds if f["id"] == "bbc_world")
    updated = client.put("/api/feeds/bbc_world", json={
        "name": "BBC World (test)", "url": "https://example.invalid/rss.xml", "kind": "rss",
    })
    assert updated.status_code == 200
    assert updated.json()["source_changed"] is True

    after = next(f for f in client.get("/api/feeds").json()["feeds"] if f["id"] == "bbc_world")
    assert after["status"] == "NEVER"
    assert after["count"] == 0

    restored = client.put("/api/feeds/bbc_world", json={
        "name": original["name"], "url": original["url"], "kind": original["kind"],
    })
    assert restored.status_code == 200


def test_feed_can_be_disabled_and_ignored(client):
    from darksec import feeds as feedstore

    try:
        disabled = client.put("/api/feeds/bbc_world", json={"enabled": False})
        assert disabled.status_code == 200
        assert disabled.json()["enabled"] is False
        assert disabled.json()["feed"]["status"] == "DISABLED"

        after = next(f for f in client.get("/api/feeds").json()["feeds"]
                     if f["id"] == "bbc_world")
        assert after["enabled"] is False
        assert after["status"] == "DISABLED"
        assert after["error"] is None

        # Disabled sources are omitted from normal listings and refreshes,
        # but remain visible to the settings endpoint for re-enabling.
        visible = feedstore.list_feeds(client.app.state.db)
        assert all(f["id"] != "bbc_world" for f in visible)
        manage = feedstore.list_feeds(client.app.state.db, include_disabled=True)
        assert any(f["id"] == "bbc_world" and f["enabled"] is False for f in manage)

        refreshed = client.post("/api/feeds/refresh", json={"id": "bbc_world"}).json()
        result = (refreshed.get("results") or [{}])[0]
        assert result["status"] == "DISABLED"
    finally:
        client.put("/api/feeds/bbc_world", json={"enabled": True})
    restored = next(f for f in client.get("/api/feeds").json()["feeds"]
                    if f["id"] == "bbc_world")
    assert restored["enabled"] is True
    assert restored["status"] != "DISABLED"


def test_database_schema_status_detects_missing_pieces(tmp_path):
    from darksec.db import Database

    db = Database(str(tmp_path / "schema-check.db"))
    try:
        assert db.schema_status()["ok"] is True
        db.execute("DROP TABLE tile_jobs")
        status = db.schema_status()
        assert status["ok"] is False
        assert "tile_jobs" in status["missing_tables"]
        assert "idx_tile_jobs_updated" in status["missing_indexes"]
    finally:
        db.close()


def test_maintenance_due(client):
    task = client.post("/api/records/tasks", json={
        "title": _unique("maintenance"), "due": "2000-01-01",
    }).json()["item"]
    item = client.post("/api/records/inventory", json={
        "name": _unique("expiring"), "expires": "2000-01",
    }).json()["item"]

    out = client.get("/api/maintenance/due", params={"days": 30}).json()
    assert any(row["id"] == task["id"] and row["overdue"] for row in out["tasks"])
    assert any(row["id"] == item["id"] and row["expired"] for row in out["inventory"])

    client.delete(f"/api/records/tasks/{task['id']}")
    client.delete(f"/api/records/inventory/{item['id']}")


def test_weather_and_air_parsers_preserve_forecast(client):
    from darksec import feeds

    wx = feeds._parse_weather({
        "latitude": 1.0, "longitude": 2.0,
        "current": {"temperature_2m": 10, "weather_code": 1},
        "daily": {
            "time": ["2026-11-08"],
            "temperature_2m_max": [12.5],
            "temperature_2m_min": [4.0],
            "precipitation_sum": [0.4],
            "weather_code": [3],
        },
    })[0]
    assert wx["forecast"][0]["temp_max_c"] == 12.5
    assert wx["forecast"][0]["condition"] == "overcast"

    aq = feeds._parse_air_quality({
        "latitude": 1.0, "longitude": 2.0,
        "current": {"us_aqi": 42, "time": "2026-11-08T00:00:00Z"},
        "hourly": {"time": ["2026-11-08T00:00", "2026-11-08T01:00"], "us_aqi": [42, 55]},
    })[0]
    assert aq["trend"] == [
        {"time": "2026-11-08T00:00", "aqi": 42},
        {"time": "2026-11-08T01:00", "aqi": 55},
    ]


def test_record_validation_and_unknown_table(client):
    assert client.post("/api/records/tasks", json={}).status_code == 400
    assert client.get("/api/records/not_a_table").status_code == 404
    assert client.post("/api/records/waypoints", json={"name": "x"}).status_code == 400


def test_trip_validation(client):
    bad = client.post("/api/records/trip_plans", json={
        "name": "bad trip",
        "departure_at": "2026-01-02T00:00:00Z",
        "return_at": "2026-01-01T00:00:00Z",
    })
    assert bad.status_code == 400


# -------------------------------------------------------------------- calcs
def test_calculator_catalog_and_run(client):
    catalog = client.get("/api/calc").json()["catalog"]
    assert any(item["name"] == "path_heading" for item in catalog)

    result = client.post("/api/calc/path_heading", json={
        "lat1": 39.8283, "lon1": -98.5795, "lat2": 40.7128, "lon2": -74.0060,
    })
    assert result.status_code == 200
    assert result.json()["result"]
    assert client.post("/api/calc/nope", json={}).status_code == 404


# ------------------------------------------------------------------ library
def test_library_stats_and_empty_search(client):
    stats = client.get("/api/library/stats").json()
    assert "documents" in stats
    search = client.get("/api/library/search", params={"q": "zzzznotpresent"}).json()
    assert search.get("items") == []


def test_library_custom_locations_and_forget(client, tmp_path):
    from darksec import config
    from darksec.db import Database

    folder = (tmp_path / "field-library").resolve()
    folder.mkdir()
    doc = folder / "field-notes.txt"
    doc.write_text("field notes")
    db = Database(config.DB_PATH)
    doc_id = db.insert("library_docs", {
        "path": str(doc), "name": doc.name, "category": "FIELD LIBRARY",
        "rel_path": str(doc), "size": doc.stat().st_size, "mtime": doc.stat().st_mtime,
        "text": "field notes", "chars": 11,
    })
    db.fts_upsert(doc_id, doc.name, str(doc), "FIELD LIBRARY", "field notes")
    try:
        added = client.post("/api/library/locations",
                            json={"path": str(folder), "name": "Field Library"})
        assert added.status_code == 200
        locations = added.json()["locations"]
        custom = next(loc for loc in locations if loc["kind"] == "custom")
        assert custom["path"] == str(folder)
        assert custom["removable"] is True
        assert custom["documents"] >= 1
        assert any(loc["kind"] == "upload" for loc in locations)
        original = next(loc for loc in locations if loc["kind"] == "original")
        assert original["removable"] is False

        # The built-in library cannot be removed through this route.
        protected = client.delete("/api/library/locations",
                                  params={"path": original["path"]})
        assert protected.status_code == 400

        removed = client.delete("/api/library/locations", params={"path": str(folder)})
        assert removed.status_code == 200
        assert removed.json()["removed"] >= 1
        assert db.one("SELECT 1 FROM library_docs WHERE id=?", (doc_id,)) is None
    finally:
        client.delete("/api/library/locations", params={"path": str(folder)})
        db.execute("DELETE FROM library_fts WHERE rowid=?", (doc_id,))
        db.execute("DELETE FROM library_docs WHERE id=?", (doc_id,))
        db.close()


def test_library_upload_sanitizes_and_rejects(client):
    from pathlib import Path

    from darksec import library

    out = client.post("/api/library/upload",
                      params={"name": "../api-upload.txt", "collection": "API Test"},
                      content=b"hello library")
    assert out.status_code == 200
    path = Path(out.json()["path"])
    try:
        assert path.is_file()
        assert path.read_text() == "hello library"
        assert path.name.startswith("api-upload")
        assert library.UPLOAD_ROOT.resolve() in path.resolve().parents
        assert out.json()["collection"] == "API Test"
        rejected = client.post("/api/library/upload",
                               params={"name": "not-a-document.exe"}, content=b"x")
        assert rejected.status_code == 400
    finally:
        path.unlink(missing_ok=True)


def test_library_delete_only_managed_uploads(client, tmp_path):
    from pathlib import Path

    from darksec import config
    from darksec.db import Database

    out = client.post("/api/library/upload",
                      params={"name": "delete-me.txt", "collection": "API Test"},
                      content=b"delete me").json()
    path = Path(out["path"])
    original = tmp_path / "original-field-note.txt"
    original.write_text("keep me")
    db = Database(config.DB_PATH)
    managed_id = db.insert("library_docs", {
        "path": str(path), "name": path.name, "category": "API TEST",
        "rel_path": str(path), "size": 9, "mtime": 1, "text": "delete me", "chars": 9,
    })
    db.fts_upsert(managed_id, path.name, str(path), "API TEST", "delete me")
    original_id = db.insert("library_docs", {
        "path": str(original), "name": original.name, "category": "TEST",
        "rel_path": str(original), "size": 7, "mtime": 1, "text": "keep me", "chars": 7,
    })
    db.fts_upsert(original_id, original.name, str(original), "TEST", "keep me")
    try:
        refused = client.delete(f"/api/library/doc/{original_id}/file")
        assert refused.status_code == 400
        assert original.exists()

        deleted = client.delete(f"/api/library/doc/{managed_id}/file")
        assert deleted.status_code == 200
        assert not path.exists()
        assert db.one("SELECT 1 FROM library_docs WHERE id=?", (managed_id,)) is None
    finally:
        db.execute("DELETE FROM library_fts WHERE rowid IN (?,?)", (managed_id, original_id))
        db.execute("DELETE FROM library_docs WHERE id IN (?,?)", (managed_id, original_id))
        db.close()
        path.unlink(missing_ok=True)


def test_library_add_path_and_prune_missing(client, tmp_path):
    from pathlib import Path

    from darksec import config
    from darksec.db import Database

    source = tmp_path / "imported-manual.txt"
    source.write_text("imported copy")
    imported = client.post("/api/library/add-path", json={
        "path": str(source), "collection": "API Test",
    })
    assert imported.status_code == 200
    out = imported.json()
    assert out["kind"] == "file"
    copied = Path(out["path"])
    folder = tmp_path / "added-as-folder"
    try:
        assert copied.is_file() and copied.read_text() == "imported copy"

        folder.mkdir()
        added = client.post("/api/library/add-path", json={"path": str(folder), "name": "Added Folder"})
        assert added.status_code == 200 and added.json()["kind"] == "folder"

        db = Database(config.DB_PATH)
        missing = str((tmp_path / "gone.pdf").resolve())
        row_id = db.insert("library_docs", {
            "path": missing, "name": "gone.pdf", "category": "TEST",
            "rel_path": missing, "size": 1, "mtime": 1, "text": "", "chars": 0,
        })
        try:
            preview = client.get("/api/library/missing", params={"root": str(tmp_path)}).json()
            assert preview["count"] >= 1
            pruned = client.post("/api/library/prune-missing", json={"root": str(tmp_path)}).json()
            assert pruned["removed"] >= 1
            assert db.one("SELECT 1 FROM library_docs WHERE id=?", (row_id,)) is None
        finally:
            db.execute("DELETE FROM library_fts WHERE rowid=?", (row_id,))
            db.execute("DELETE FROM library_docs WHERE id=?", (row_id,))
            db.close()
    finally:
        copied.unlink(missing_ok=True)
        client.delete("/api/library/locations", params={"path": str(folder)})


def test_isos_folder_removed_from_library(tmp_path):
    from darksec import config, library
    from darksec.db import Database

    assert not any(path.name == "isos" and path.parent == config.RESOURCE_ROOT
                   for path in config.LIBRARY_ROOTS)
    assert "isos" in library.SCAN_SKIP_DIRS

    db_path = tmp_path / "isos-migration.db"
    db = Database(str(db_path))
    iso_paths = [
        config.RESOURCE_ROOT / "isos" / "old-link.txt",
        config.DOC_BUNDLE_DIR / "isos" / "bundle-link.txt",
    ]
    doc_ids = []
    for path in iso_paths:
        doc_id = db.insert("library_docs", {
            "path": str(path), "name": path.name, "category": "ISOS",
            "rel_path": str(path), "size": 12, "mtime": 1,
            "text": "obsolete", "chars": 8,
        })
        db.fts_upsert(doc_id, path.name, str(path), "ISOS", "obsolete")
        doc_ids.append(doc_id)
    db.execute("DELETE FROM meta WHERE key='library_drop_isos_v2'")
    db.close()

    reopened = Database(str(db_path))
    try:
        for doc_id in doc_ids:
            assert reopened.one("SELECT 1 FROM library_docs WHERE id=?", (doc_id,)) is None
            assert reopened.one("SELECT 1 FROM library_fts WHERE rowid=?", (doc_id,)) is None
    finally:
        reopened.close()


# -------------------------------------------------------------------- vault
def test_vault_lifecycle(client):
    assert client.get("/api/vault/status").json()["configured"] is False

    assert client.post("/api/vault/setup", json={"passphrase": "short"}).status_code == 400
    setup = client.post("/api/vault/setup", json={"passphrase": "correct horse battery"})
    assert setup.status_code == 200
    assert setup.json()["unlocked"] is True

    client.post("/api/vault/lock")
    assert client.get("/api/vault/status").json()["unlocked"] is False
    assert client.post("/api/vault/unlock", json={"passphrase": "wrong passphrase"}).status_code == 400
    assert client.post("/api/vault/unlock", json={"passphrase": "correct horse battery"}).status_code == 200

    note = client.post("/api/notes", json={"title": "t", "body": "b", "tags": "x"})
    assert note.status_code == 200
    notes = client.get("/api/notes").json()
    assert notes["items"][0]["title"] == "t"

    client.post("/api/vault/lock")


# --------------------------------------------------------------- logistics
def test_export_and_backup(client):
    title = _unique("backup task")
    client.post("/api/records/tasks", json={"title": title})

    export = client.get("/api/logistics/export")
    assert export.status_code == 200
    assert export.headers["content-disposition"].endswith('darksec-export.json"')

    backup = client.post("/api/logistics/backup", json={"name": _unique("test-backup")}).json()
    assert backup["ok"] is True
    assert (config.BACKUP_DIR / backup["file"]).exists()

    listing = client.get("/api/logistics/backups").json()["items"]
    assert any(item["name"] == backup["file"] for item in listing)

    restore = client.post("/api/logistics/restore", json={"confirm": "RESTORE", "mode": "merge",
                                                         "data": {"tasks": [{"title": "restored"}]}})
    assert restore.status_code == 200
    assert restore.json()["records"] >= 1


def test_search_and_manual(client):
    assert client.get("/api/search", params={"q": "water"}).status_code == 200
    assert client.get("/api/search").status_code == 422
    index = client.get("/api/manual").json()
    assert index["docs"]
    doc = client.get(f"/api/manual/{index['docs'][0]['id']}")
    assert doc.status_code == 200 and doc.text


def test_global_search_covers_operator_records(client):
    title = _unique("water filter task")
    created = client.post("/api/records/tasks",
                          json={"title": title, "detail": "replace the prefilter"}).json()
    results = client.get("/api/search", params={"q": title, "limit": 40}).json()["results"]
    hit = next((r for r in results if r.get("table") == "tasks" and r.get("id") == created["item"]["id"]), None)
    assert hit is not None
    assert hit["kind"] == "record" and hit["route"] == "#/dashboard"
    assert hit["title"] == title
    assert hit["subtitle"]

    # Multiple words match across fields, not only as one contiguous phrase.
    tokens = client.get("/api/search", params={"q": "replace prefilter"}).json()["results"]
    assert any(r.get("id") == created["item"]["id"] and r.get("table") == "tasks" for r in tokens)


# -------------------------------------------------------------------- defcon
def test_defcon_parser_extracts_current_level():
    from darksec import defcon

    page = """
    <div class="current-badge level-3">
      <span class="badge-number">DEFCON 3</span>
      <span class="badge-codename">ROUND HOUSE</span>
    </div>
    <time datetime="2026-01-02T03:04:05+00:00">Jan 2, 2026 (UTC)</time>
    <p class="hero-lead"><strong>DEFCON 3 (ROUND HOUSE):</strong> heightened
      readiness. Test situation summary. <a href="#">Read more &rarr;</a></p>
    <p class="hero-driver"><strong>Primary driver:</strong> <a href="#">Test driver</a></p>
    <dt>Estimate last changed</dt><dd>Jan 2, 2026</dd>
    <p class="section-sub"><strong>2 of 2 commands currently raised.</strong></p>
    <a href="/commands/centcom" class="command-card">
      <img alt="CENTCOM - DEFCON 2">
      <div class="command-meta"><h3>CENTCOM</h3><p>Central Command</p></div>
    </a>
    """
    data = defcon._parse(page)
    assert data["level"] == 3
    assert data["codename"] == "ROUND HOUSE"
    assert data["readiness"] == "heightened readiness"
    assert data["summary"] == "Test situation summary."
    assert data["driver"] == "Test driver"
    assert data["changed"] == "Jan 2, 2026"
    assert data["commands_raised"] == 2 and data["commands_total"] == 2
    assert len(data["commands"]) == 1
    centcom = data["commands"][0]
    assert centcom["slug"] == "centcom"
    assert centcom["name"] == "CENTCOM"
    assert centcom["description"] == "Central Command"
    assert centcom["level"] == 2
    assert centcom["category"] == "geographic"
    assert centcom["url"].endswith("/commands/centcom")
    assert data["command_summary"]["total"] == 1


def test_defcon_parser_reads_readiness_alerts():
    from darksec import defcon

    page = """
    <div class="current-badge level-3"></div>
    <span class="badge-number">DEFCON 3</span>
    <p class="hero-lead"><strong>DEFCON 3 (ROUND HOUSE):</strong> heightened readiness. Summary.</p>
    <p class="section-sub"><strong>14 of 14 commands currently raised.</strong></p>
    <a href="/commands/centcom" class="command-card">
      <img alt="CENTCOM Readiness Alert: 2 (High)">
      <div class="command-meta"><h3>CENTCOM</h3><p>Central Command</p></div>
    </a>
    <a href="/commands/bio-command" class="command-card">
      <span class="badge badge--level-3" data-readiness-level="3">3 (Elevated)</span>
      <div class="command-meta"><h3>BIOCOM</h3><p>Bio Command</p></div>
    </a>
    """
    data = defcon._parse(page)
    by_slug = {c["slug"]: c for c in data["commands"]}
    assert by_slug["centcom"]["level"] == 2
    assert by_slug["centcom"]["label"] == "High"
    assert by_slug["bio-command"]["level"] == 3
    assert by_slug["bio-command"]["label"] == "Elevated"
    assert by_slug["bio-command"]["monitoring"] is True
    assert data["command_summary"]["high"] == 1
    assert data["command_summary"]["elevated"] == 1


def test_defcon_parser_extracts_rapid_alerts_and_markets():
    from darksec import defcon

    page = """
    <p class="hero-signals">
      <a href="/financial-impact-monitor#live-markets" class="hero-signals__pill">
        <span class="hero-signals__label">Oil</span>
        <span data-live-price="oil-price-live">$91.80/bbl</span>
        <span class="hero-signals__trend hero-signals__trend--down"></span>
      </a>
      <a href="/oil-prices" class="hero-signals__pill">
        <span class="hero-signals__label">Oil (Brent)</span>
        <span data-live-price="oil-price-live">$91.80/bbl</span>
        <span class="hero-signals__trend hero-signals__trend--down"></span>
      </a>
      <a href="/financial-impact-monitor#live-markets" class="hero-signals__pill">
        <span class="hero-signals__label">10Y Treasury</span>
        <span data-live-price="treasury-10y-live">4.93%</span>
        <span class="hero-signals__trend hero-signals__trend--flat"></span>
      </a>
    </p>
    <nav class="livebox__chips">
      <a class="livebox__chip" href="/rapid-alerts?tab=group%3Amilitary" data-cat-key="group:military">Military <span class="livebox__chip-n">13<span class="livebox__sr"> alerts</span></span></a>
    </nav>
    <ul class="livebox__list">
      <li class="livebox__row rapid-level--high" data-alert-id="34834" data-category="Counter-terrorism" data-cat-key="cat:Counter-terrorism" data-published="2026-11-27T15:02:53+00:00">
        <time class="livebox__time" datetime="2026-11-27T15:02:53+00:00">Nov 27 15:02 UTC</time>
        <a class="livebox__cat" href="/rapid-alerts?tab=cat%3ACounter-terrorism">Counter-terrorism</a>
        <a class="livebox__title" href="/alert/2026-11-27-test-alert">U.S. Africa Command Conducts Airstrikes</a>
      </li>
    </ul>
    <a class="livebox__open livebox__open--top" href="/rapid-alerts">Rapid Alerts: 108 in the last 24 hours</a>
    """
    data = defcon._parse(page)
    assert data["alerts"][0]["id"] == "34834"
    assert data["alerts"][0]["priority"] == "high"
    assert data["alerts"][0]["url"].endswith("/alert/2026-11-27-test-alert")
    assert data["alert_counts"][0]["label"] == "Military"
    assert data["alert_counts"][0]["count"] == 13
    assert data["alerts_total_24h"] == 108
    assert data["market_signals"] == [
        {"label": "Oil", "value": "$91.80/bbl", "trend": "down",
         "url": "https://www.defconlevel.com/financial-impact-monitor#live-markets"},
        {"label": "10Y Treasury", "value": "4.93%", "trend": "flat",
         "url": "https://www.defconlevel.com/financial-impact-monitor#live-markets"},
    ]


def test_defcon_commands_page_enrichment():
    from darksec import defcon

    page = """
    <a href="/commands/centcom" class="command-card">
      <span class="badge badge--level-2" data-readiness-level="2">2 (High)</span>
      <div class="command-card__details">
        <h3 class="command-card__name">CENTCOM</h3>
        <p class="command-card__desc command-card__fullname">Central Command</p>
        <p class="command-card__desc">Middle East, Central Asia, South Asia, Egypt</p>
      </div>
    </a>
    """
    details = defcon._parse_commands_page(page)
    assert details["centcom"]["level"] == 2
    assert details["centcom"]["label"] == "High"
    assert details["centcom"]["area"] == "Middle East, Central Asia, South Asia, Egypt"


def test_defcon_shape(client):
    data = client.get("/api/defcon").json()
    assert data["source"] == "defconlevel.com"
    assert "level" in data
    assert isinstance(data.get("commands", []), list)
    if data.get("error") is None:
        assert data["level"] in (1, 2, 3, 4, 5)


# ------------------------------------------------------------ program updates
def test_update_status_shape(client):
    data = client.get("/api/update/status").json()
    for key in ("app", "version", "frozen", "repo", "can_update", "dirty", "reason"):
        assert key in data
    assert isinstance(data["repo"], bool)
    assert isinstance(data["can_update"], bool)


def test_updater_clean_error_redacts_credentials():
    from darksec import updater

    message = updater._clean_error(
        "fatal: unable to access 'https://user:secret@github.com/x/y.git/': 403"
    )
    assert "secret" not in message


# ---------------------------------------------------------------------- lan
def test_lan_status_shape(client):
    data = client.get("/api/lan/status").json()
    assert "enabled" in data
    assert "ip" in data


# ----------------------------------------------------------------------- map
def test_map_intel_includes_all_cached_layers(client):
    import json
    from darksec import config
    from darksec.db import Database

    db = Database(config.DB_PATH)
    cctv_payload = {
        "items": [{
            "id": "cam-global-1", "kind": "cctv", "title": "CCTV A",
            "lat": 51.5074, "lon": -0.1278, "time": "2026-01-01T00:00:00Z",
            "source": "OSM", "camera_id": "cam-global-1", "surveillance_type": "camera",
        }],
        "fetched_at": "2026-01-01T00:00:00Z",
    }
    cable_payload = {
        "items": [{
            "id": "cp-global-1", "kind": "cables", "title": "Cable Landing X",
            "lat": -33.8688, "lon": 151.2093, "source": "cables",
        }],
    }
    db.execute("update feeds set payload=?, status='ERROR', fetched_at=? where id='public_cctv'",
               (json.dumps(cctv_payload), "2026-01-01T00:00:00Z"))
    db.execute("update feeds set payload=?, status='OK', fetched_at=? where id='infra_cables'",
               (json.dumps(cable_payload), "2026-01-01T00:00:00Z"))

    data = client.get("/api/map/intel").json()
    assert isinstance(data.get("cctv"), list)
    assert any(c.get("title") == "CCTV A" and c.get("lat") == 51.5074 for c in data["cctv"])
    assert isinstance(data.get("cables"), list)
    assert any(c.get("title") == "Cable Landing X" and c.get("lon") == 151.2093 for c in data["cables"])
    summary = data.get("summary") or {}
    assert summary.get("cctv", 0) >= 1
    assert summary.get("cables", 0) >= 1
    # Cached layers are returned globally (not filtered to operator proximity).
    assert any(abs(float(c.get("lon") or 0) - (-0.1278)) < 0.001 for c in data["cctv"])


def test_alpr_dataset_parse_and_cluster(tmp_path, monkeypatch):
    import json
    from darksec import alpr

    def feature(lon, lat, osm_id, brand, operator=""):
        return {
            "type": "Feature",
            "geometry": {"type": "Point", "coordinates": [lon, lat]},
            "properties": {
                "osmId": osm_id, "osmType": "node", "brand": brand,
                "operator": operator, "direction": 90,
                "surveillanceZone": "traffic", "osmTimestamp": "2026-01-01T00:00:00Z",
            },
        }

    cache = tmp_path / "alpr"
    cache.mkdir()
    us_features = [feature(-90.0, 35.0, 1, "flock safety", "City PD"),
                   feature(-90.1, 35.1, 2, "Motorola Solutions"),
                   feature(-90.2, 35.2, 3, "")]
    us_features += [feature(-90.0 + i * 0.001, 35.0 + i * 0.001, 100 + i, "Flock Safety")
                    for i in range(117)]
    (cache / "us.geojson").write_text(json.dumps({
        "type": "FeatureCollection", "features": us_features,
    }), encoding="utf-8")
    (cache / "ca.geojson").write_text(json.dumps({
        "type": "FeatureCollection",
        "features": [feature(-90.3, 35.3, 4, "Genetec")],
    }), encoding="utf-8")
    (cache / "meta.json").write_text(json.dumps({
        "fetched_at": "2026-01-01T00:00:00+00:00",
        "counts": {"us": len(us_features), "ca": 1},
    }), encoding="utf-8")
    monkeypatch.setattr(alpr, "CACHE_DIR", cache)
    monkeypatch.setattr(alpr, "META_FILE", cache / "meta.json")
    with alpr._LOCK:
        alpr._CACHE.update({"key": None, "points": [], "error": None})
    try:
        st = alpr.status()
        assert st["available"] is True
        assert st["counts"] == {"us": 120, "ca": 1}
        out = alpr.features((-91.0, 34.0, -89.0, 36.0), zoom=16, limit=200)
        assert out["mode"] == "points"
        assert out["in_view"] == 121
        assert all(p["alpr"] is True for p in out["points"])
        assert out["points"][0]["brand"] == "Flock Safety"
        assert "openstreetmap.org" in out["points"][0]["url"]
        clustered = alpr.features((-91.0, 34.0, -89.0, 36.0), zoom=4, limit=100)
        assert clustered["mode"] == "clusters"
        assert sum(c["count"] for c in clustered["clusters"]) == 121
    finally:
        with alpr._LOCK:
            alpr._CACHE.update({"key": None, "points": [], "error": None})


def test_alpr_endpoint_shape(client):
    data = client.get("/api/map/alpr", params={"bbox": "-180,-90,180,90", "zoom": 4}).json()
    assert data["mode"] in ("points", "clusters")
    assert "dataset_count" in data
    assert isinstance(data.get("points", []), list)
    assert isinstance(data.get("clusters", []), list)


def test_opensky_parser_uses_longitude_latitude_order():
    from darksec import feeds

    payload = {"states": [[
        "a1b2c3", "TEST123", "United States", 1700000000, 1700000000,
        -80.0, 35.0, 10000.0, False, 250.0, 90.0, 0.0, None, None, None,
    ]]}
    items = feeds._parse_opensky(payload)
    assert len(items) == 1
    item = items[0]
    assert item["lat"] == 35.0
    assert item["lon"] == -80.0
    assert item["alt_m"] == 10000.0
    assert item["speed_kmh"] == 900.0
    assert item["heading_deg"] == 90.0

# ---------------------------------------------------------------------- cctv
def test_cctv_catalog_endpoints_shape(client):
    status = client.get("/api/cctv/catalog/status")
    assert status.status_code == 200
    data = status.json()
    assert "frame_cache" in data
    assert "candidate_files" in data or "pack_stats" in data

    packs = client.get("/api/cctv/catalog/packs")
    assert packs.status_code == 200
    pdata = packs.json()
    assert "packs" in pdata
    assert "disabled" in pdata


def test_cctv_stream_info_registered_only(client):
    import json
    from darksec import config
    from darksec.db import Database

    db = Database(config.DB_PATH)
    payload = {
        "items": [{
            "id": "stream-cam-1", "kind": "cctv", "title": "Test HLS Cam",
            "lat": 40.0, "lon": -74.0, "feed_type": "hls",
            "stream_url": "https://example.test/live/cam.m3u8",
            "snapshot_url": "https://example.test/snap.jpg",
            "source": "test", "credit": "Test Credit", "license": "Test License",
        }, {
            "id": "img-cam-1", "kind": "cctv", "title": "Test Image Cam",
            "lat": 41.0, "lon": -73.0, "feed_type": "image",
            "snapshot_url": "https://example.test/image.jpg",
            "source": "test",
        }],
    }
    db.execute("update feeds set payload=?, status='OK', fetched_at=? where id='cctv_catalog'",
               (json.dumps(payload), "2026-01-01T00:00:00Z"))

    r = client.get("/api/cctv/stream/info", params={"id": "cctv_catalog:stream-cam-1"})
    assert r.status_code == 200
    info = r.json()
    assert info["ok"] is True
    assert info["feed_type"] == "hls"
    assert "/api/cctv/stream/manifest" in (info.get("proxied_url") or "")
    assert info.get("credit") == "Test Credit"

    r2 = client.get("/api/cctv/stream/info", params={"id": "cctv_catalog:img-cam-1"})
    assert r2.status_code == 200
    assert r2.json().get("proxied_url") is None

    missing = client.get("/api/cctv/stream/info", params={"id": "cctv_catalog:nope"})
    assert missing.status_code == 404


def test_cctv_frame_registered_only(client):
    import json
    from darksec import config
    from darksec.db import Database

    db = Database(config.DB_PATH)
    payload = {"items": [{"id": "nosnap-1", "kind": "cctv", "title": "No Snap", "lat": 1, "lon": 2, "source": "test"}]}
    db.execute("update feeds set payload=?, status='OK' where id='cctv_catalog'", (json.dumps(payload),))
    r = client.get("/api/cctv/frame", params={"id": "cctv_catalog:nosnap-1"})
    assert r.status_code == 404  # no registered snapshot


def test_cctv_stream_manifest_rewrites_registered_hls(client, monkeypatch):
    import json
    from darksec import config
    from darksec.db import Database

    db = Database(config.DB_PATH)
    payload = {"items": [{"id": "hls-1", "kind": "cctv", "title": "HLS", "lat": 1, "lon": 2,
                          "feed_type": "hls", "stream_url": "https://cam.example.test/path/live.m3u8", "source": "test"}]}
    db.execute("update feeds set payload=?, status='OK' where id='cctv_catalog'", (json.dumps(payload),))

    manifest = "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000\nlow.m3u8\n#EXT-X-KEY:METHOD=AES-128,URI=\"key.key\"\nseg1.ts\nhttps://evil.example/other.ts\n"

    class FakeResp:
        status_code = 200
        headers = {"content-type": "application/vnd.apple.mpegurl"}
        text = manifest
        def raise_for_status(self): return None
        def close(self): return None
    monkeypatch.setattr("darksec.server.requests.get", lambda *a, **k: FakeResp())

    r = client.get("/api/cctv/stream/manifest", params={"id": "cctv_catalog:hls-1"})
    assert r.status_code == 200
    body = r.text
    assert "/api/cctv/stream/resource" in body
    assert "https://cam.example.test" not in body  # rewritten
    # cross-host absolute URI should remain unrewritten/preserved (safety: not proxied as same-host)
    assert "https://evil.example/other.ts" in body


def test_cctv_stream_resource_blocks_cross_host(client, monkeypatch):
    import base64, json
    from darksec import config
    from darksec.db import Database

    db = Database(config.DB_PATH)
    payload = {"items": [{"id": "hls-2", "kind": "cctv", "title": "HLS", "lat": 1, "lon": 2,
                          "feed_type": "hls", "stream_url": "https://cam.example.test/live.m3u8", "source": "test"}]}
    db.execute("update feeds set payload=?, status='OK' where id='cctv_catalog'", (json.dumps(payload),))
    evil = base64.urlsafe_b64encode(b"https://evil.example/seg.ts").decode().rstrip("=")
    r = client.get("/api/cctv/stream/resource", params={"id": "cctv_catalog:hls-2", "u": evil})
    assert r.status_code == 400

def test_cctv_stream_allowlist_rewrites_configured_hosts(client, monkeypatch):
    import json
    from darksec import config
    from darksec.db import Database
    import darksec.server as srv

    db = Database(config.DB_PATH)
    payload = {"items": [{"id": "hls-allow", "kind": "cctv", "title": "HLS", "lat": 1, "lon": 2,
                          "feed_type": "hls", "stream_url": "https://cam.example.test/live.m3u8", "source": "test"}]}
    db.execute("update feeds set payload=?, status='OK' where id='cctv_catalog'", (json.dumps(payload),))
    manifest = '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="https://cdn.allowed.test/key.key"\nhttps://cdn.allowed.test/seg1.ts\nseg2.ts\n'

    class FakeResp:
        status_code = 200
        headers = {"content-type": "application/vnd.apple.mpegurl"}
        text = manifest
        def raise_for_status(self): return None
    monkeypatch.setattr(srv.requests, "get", lambda *a, **k: FakeResp())

    # Without allowlist, cross-host CDN URIs remain unrewritten (safe default)
    client.put("/api/settings", json={"cctv_stream_host_allowlist": "[]"})
    r = client.get("/api/cctv/stream/manifest", params={"id": "cctv_catalog:hls-allow"})
    assert r.status_code == 200
    assert "https://cdn.allowed.test/key.key" in r.text
    assert "https://cdn.allowed.test/seg1.ts" in r.text
    assert "/api/cctv/stream/resource" in r.text  # same-host seg2.ts rewritten

    # With allowlist, configured CDN host is rewritten/proxied
    db.set_setting("cctv_stream_host_allowlist", json.dumps(["cdn.allowed.test"]))
    r = client.get("/api/cctv/stream/manifest", params={"id": "cctv_catalog:hls-allow"})
    assert r.status_code == 200
    assert "/api/cctv/stream/resource" in r.text
    assert "https://cdn.allowed.test/key.key" not in r.text
    assert "https://cdn.allowed.test/seg1.ts" not in r.text
    # cleanup
    db.set_setting("cctv_stream_host_allowlist", "[]")


# ------------------------------------------------------------ feed freshness
def test_safecast_parser_keeps_newest_measurements():
    from darksec import feeds

    items = feeds._parse_safecast([
        {"id": 1, "value": 10, "unit": "cpm", "captured_at": "2018-09-01T16:29:55.000Z",
         "latitude": 1, "longitude": 2},
        {"id": 2, "value": 11, "unit": "cpm", "captured_at": "2026-11-10T23:00:00.000Z",
         "latitude": 1, "longitude": 2},
        {"id": 3, "value": 12, "unit": "cpm", "captured_at": "2025-01-01T00:00:00.000Z",
         "latitude": 1, "longitude": 2},
    ])
    assert [item["time"] for item in items] == [
        "2026-11-10T23:00:00.000Z",
        "2025-01-01T00:00:00.000Z",
        "2018-09-01T16:29:55.000Z",
    ]


def test_who_news_api_parser():
    from darksec import feeds

    items = feeds._parse_who_news({"value": [{
        "Title": "WHO update",
        "ItemDefaultUrl": "/10-11-2026-who-update",
        "PublicationDateAndTime": "2026-11-10T21:00:54Z",
        "NewsType": "News",
    }]})
    assert items[0]["title"] == "WHO update"
    assert items[0]["url"] == "https://www.who.int/10-11-2026-who-update"
    assert items[0]["time"].startswith("2026-11-10T21:00:54")
    assert items[0]["source"] == "WHO"


def test_stale_thresholds_fit_source_cadence(tmp_path):
    import json
    from datetime import datetime, timedelta, timezone

    from darksec import feeds
    from darksec.db import Database

    db = Database(str(tmp_path / "freshness.db"))
    now = datetime.now(timezone.utc)
    quake_time = (now - timedelta(hours=8)).isoformat()
    db.execute(
        "UPDATE feeds SET status='OK', fetched_at=?, payload=? WHERE id='usgs_quakes'",
        (now.isoformat(), json.dumps({"items": [{"title": "M 3.0", "time": quake_time}]})),
    )
    # CCTV timestamps are capture/fetch metadata, not headline freshness.
    db.execute(
        "UPDATE feeds SET status='OK', fetched_at=?, payload=? WHERE id='public_cctv'",
        (now.isoformat(), json.dumps({"items": [
            {"title": "Camera", "time": (now - timedelta(days=60)).isoformat(), "kind": "cctv"}
        ]})),
    )
    rows = {f["id"]: f for f in feeds.list_feeds(db)}
    # An 8h-old quake in a rolling 24h feed is normal, not stale.
    assert rows["usgs_quakes"]["status"] == "OK"
    assert rows["public_cctv"]["status"] == "OK"


def test_overpass_get_fallback_on_406(monkeypatch):
    import requests

    from darksec import feeds

    def fake_post(*args, **kwargs):
        class Rejected:
            status_code = 406
            def raise_for_status(self):
                raise requests.HTTPError("406 Not Acceptable", response=self)
        return Rejected()

    def fake_get(*args, **kwargs):
        class Ok:
            status_code = 200
            text = '{"elements": []}'
            def raise_for_status(self): return None
            def json(self): return {"elements": []}
        return Ok()

    monkeypatch.setattr(feeds.requests, "post", fake_post)
    monkeypatch.setattr(feeds.requests, "get", fake_get)
    assert feeds._overpass_fetch_json("q", ["https://mirror.test/api/interpreter"], budget=10) == {"elements": []}


def test_osm_camera_page_is_not_a_snapshot(client):
    import json

    from darksec import config
    from darksec.db import Database

    db = Database(config.DB_PATH)
    payload = {"items": [{
        "id": "osm-page-1", "kind": "cctv", "title": "OSM camera", "lat": 1, "lon": 2,
        "url": "https://www.openstreetmap.org/node/123", "source": "OpenStreetMap (Overpass, ODbL)",
    }]}
    db.execute("update feeds set payload=?, status='OK' where id='cctv_catalog'", (json.dumps(payload),))
    # The OSM node page must not be fetched as an image snapshot.
    r = client.get("/api/cctv/frame", params={"id": "cctv_catalog:osm-page-1"})
    assert r.status_code == 404


def test_assistant_chat_log_saves_to_vault(client):
    from darksec import config
    from darksec.db import Database

    marker = _unique("secret-chat-body")
    chat_body = ("operator: check the water filter\nDelamain: noted.\n" * 400) + marker
    status = client.get("/api/vault/status").json()
    if not status.get("configured"):
        client.post("/api/vault/setup", json={"passphrase": "correct horse battery"})
    else:
        client.post("/api/vault/unlock", json={"passphrase": "correct horse battery"})
    client.post("/api/vault/lock")

    locked = client.post("/api/assistant/vault-note", json={"title": "Chat", "content": chat_body})
    assert locked.status_code == 403

    client.post("/api/vault/unlock", json={"passphrase": "correct horse battery"})
    out = client.post("/api/assistant/vault-note", json={
        "title": "Chat archive", "content": chat_body, "tags": "delamain,chat-log",
    })
    assert out.status_code == 200
    note_id = out.json()["id"]

    notes = client.get("/api/notes").json()["items"]
    item = next(n for n in notes if n["id"] == note_id)
    assert item["title"] == "Chat archive"
    assert item["body"] == chat_body

    db = Database(config.DB_PATH)
    stored = db.one("SELECT cipher FROM notes WHERE id=?", (note_id,))
    assert marker not in stored["cipher"]
    leaked = db.one("SELECT count(*) c FROM log_entries WHERE body LIKE ?", (f"%{marker}%",))
    assert leaked["c"] == 0
    client.post("/api/vault/lock")


# ------------------------------------------------------------- GDELT labels
def _gdelt_row(code, url, place="Riverside State Park, Washington", actor1=""):
    row = [""] * 61
    row[0] = "1332537495"
    row[1] = "20261111063000"
    row[6] = actor1
    row[26] = code
    row[28] = "19"
    row[31] = "4"
    row[51] = "3"
    row[52] = place
    row[53] = "US"
    row[56] = "47.7432"
    row[57] = "-117.535"
    row[59] = "20261111063000"
    row[60] = url
    return row


def test_gdelt_wildfire_article_is_not_a_missile_strike():
    from darksec import feeds

    row = _gdelt_row(
        "195",
        "https://www.spokesman.com/stories/2026/nov/10/upthegrove-local-officials-implore-legislature-for/",
    )
    items = feeds._gdelt_conflict_items([row])
    assert items == []


def test_gdelt_refresh_skips_unpublished_slices(monkeypatch):
    from darksec import feeds
    import io
    import zipfile
    import requests

    row = _gdelt_row(
        "195",
        "https://example.com/world/russia-launches-missile-strike-on-kyiv",
        place="Kyiv, Ukraine",
        actor1="RUSSIA",
    )
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as archive:
        archive.writestr("20261111063000.export.CSV", "\t".join(row) + "\n")
    payload = buf.getvalue()

    class Good:
        content = payload
        def raise_for_status(self):
            pass

    calls = []

    def fake_get(url, **kwargs):
        calls.append(url)
        if "missing" in url:
            raise requests.HTTPError("404 Client Error")
        return Good()

    monkeypatch.setattr(feeds, "_gdelt_export_urls",
                        lambda count: ["missing-newest", "missing-next", "good-1", "good-2"])
    monkeypatch.setattr(feeds.requests, "get", fake_get)
    items = feeds._refresh_gdelt(None, {"payload": "{}"})
    assert items
    assert any("missing-newest" in url for url in calls)
    assert any("good-1" in url for url in calls)


def test_gdelt_conflict_labels_use_source_headline():
    from darksec import feeds

    row = _gdelt_row(
        "195",
        "https://example.com/world/russia-launches-missile-strike-on-kyiv",
        place="Kyiv, Ukraine",
        actor1="RUSSIA",
    )
    items = feeds._gdelt_conflict_items([row])
    assert len(items) == 1
    item = items[0]
    assert "missile strike" in item["title"].lower()
    assert item["severity"] == "ALERT"
    assert item["event_type"] == "Air / missile strike"
    assert item["label_basis"] == "article headline"
    assert item["confidence"] == "low"


def test_gdelt_legacy_items_are_revalidated():
    from darksec import feeds

    legacy = {
        "id": "gdelt:1",
        "title": "Air / missile strike — Riverside State Park, Washington",
        "time": "2026-11-11T06:30:00+00:00",
        "place": "Riverside State Park, Washington",
        "event_code": "195",
        "url": "https://www.spokesman.com/stories/2026/nov/10/upthegrove-local-officials-implore-legislature-for/",
        "severity": "CRITICAL",
    }
    assert feeds._revalidate_cached_gdelt_item(legacy) is None

    legacy["url"] = "https://example.com/world/israel-bombs-lebanons-churches"
    legacy["title"] = "Air / missile strike — Lebanon"
    fixed = feeds._revalidate_cached_gdelt_item(legacy)
    assert fixed["title"] == "Israel bombs lebanons churches"
    assert fixed["severity"] == "ALERT"
    assert fixed["label_version"] == feeds.GDELT_LABEL_VERSION


def test_rsoe_parser_keeps_all_categories():
    from darksec import feeds

    html = """
    <h4 class="categoryNameMobil">Earthquake</h4>
    <div class="event-card red">
      <h5 class="title">M 5.1 - Test quake</h5>
      <table><tr><td class="eventDate">2026-11-11 10:00:00</td>
      <td class="location">Testland</td>
      <td class="details"><a href="https://rsoe-edis.org/eventList/details/1/0">Details</a></td></tr></table>
    </div>
    <h4 class="categoryNameMobil">War</h4>
    <div class="event-card orange">
      <h5 class="title">Ceasefire violation reported</h5>
      <table><tr><td class="eventDate">2026-11-11 11:00:00</td>
      <td class="location">Border region</td>
      <td class="details"><a href="https://rsoe-edis.org/eventList/details/2/0">Details</a></td></tr></table>
    </div>
    """
    items = feeds._parse_rsoe(html)
    assert {item["category"] for item in items} == {"Earthquake", "War"}
    assert {item["id"] for item in items} == {"1", "2"}


def test_display_theme_accent_and_font_scale_roundtrip(client):
    r = client.put("/api/settings", json={
        "theme": "midnight", "accent": "violet", "font_scale": 1.2,
    })
    assert r.status_code == 200
    settings = client.get("/api/settings").json()
    assert settings["theme"] == "midnight"
    assert settings["accent"] == "violet"
    assert float(settings["font_scale"]) == 1.2
    bad = client.put("/api/settings", json={"font_scale": 3.0})
    assert bad.status_code == 400


def test_assistant_reads_vault_note_without_model(client):
    from darksec import config
    from darksec.db import Database

    status = client.get("/api/vault/status").json()
    if not status.get("configured"):
        client.post("/api/vault/setup", json={"passphrase": "correct horse battery"})
    else:
        client.post("/api/vault/unlock", json={"passphrase": "correct horse battery"})
    title = _unique("water-note")
    marker = _unique("boil-water")
    created = client.post("/api/notes", json={"title": title, "body": marker, "tags": "water"})
    assert created.status_code == 200
    db = Database(config.DB_PATH)
    before = db.one("SELECT count(*) c FROM notes")["c"]
    r = client.post("/api/assistant/chat/stream", json={"prompt": f"read me my vault note {title}"})
    assert r.status_code == 200
    assert marker in r.text
    assert '"type": "done"' in r.text
    after = db.one("SELECT count(*) c FROM notes")["c"]
    assert after == before  # reading must not create a new note
    client.post("/api/vault/lock")


def test_system_file_tools_setting_roundtrip(client):
    r = client.put("/api/settings", json={
        "assistant_system_tools": True,
        "assistant_system_root": "~",
    })
    assert r.status_code == 200
    settings = client.get("/api/settings").json()
    assert settings["assistant_system_tools"] is True
    assert settings["assistant_system_root"] == "~"
    client.put("/api/settings", json={"assistant_system_tools": False})


def test_assistant_referential_save_copies_exact_message(client):
    from darksec import config
    from darksec.db import Database

    status = client.get("/api/vault/status").json()
    if not status.get("configured"):
        client.post("/api/vault/setup", json={"passphrase": "correct horse battery"})
    else:
        client.post("/api/vault/unlock", json={"passphrase": "correct horse battery"})
    marker = _unique("exact-note-body")
    content = f"Exact saved content\n{marker}"
    db = Database(config.DB_PATH)
    before = db.one("SELECT count(*) c FROM notes")["c"]
    r = client.post("/api/assistant/chat/stream", json={
        "prompt": "save this as a note",
        "history": [{"role": "assistant", "content": content}],
    })
    assert r.status_code == 200
    assert "Saved to the encrypted vault" in r.text
    notes = client.get("/api/notes").json()["items"]
    assert any(n["body"] == content for n in notes)
    assert db.one("SELECT count(*) c FROM notes")["c"] == before + 1
    client.post("/api/vault/lock")


def test_assistant_confirm_and_undo_endpoints(client):
    from darksec import config
    from darksec.db import Database
    import darksec.server as srv

    token = srv._register_confirmation()
    r = client.post("/api/assistant/confirm", json={"id": token, "approved": True})
    assert r.status_code == 200 and r.json()["approved"] is True
    assert srv._wait_confirmation(token, timeout=0.1) is True

    db = Database(config.DB_PATH)
    item_id = db.insert("inventory", {
        "name": _unique("undo-item"), "category": "GENERAL", "qty": 1,
        "unit": "ea", "min_qty": 0, "expires": None, "location": "",
        "notes": "", "updated": "2026-01-01T00:00:00+00:00",
    })
    undo_token = srv._register_undo({
        "kind": "inventory_restore", "id": item_id,
        "prev": {"qty": 4, "unit": "ea", "category": "GENERAL", "min_qty": 0,
                 "location": "", "notes": "", "expires": None},
    }, "test undo")
    r = client.post("/api/assistant/undo", json={"token": undo_token["token"]})
    assert r.status_code == 200
    assert db.one("SELECT qty FROM inventory WHERE id=?", (item_id,))["qty"] == 4
    db.execute("DELETE FROM inventory WHERE id=?", (item_id,))


def test_medical_record_tools_setting_roundtrip(client):
    r = client.put("/api/settings", json={"assistant_medical_tools": True})
    assert r.status_code == 200
    assert client.get("/api/settings").json()["assistant_medical_tools"] is True
    client.put("/api/settings", json={"assistant_medical_tools": False})


def test_assistant_undo_record_edit_kinds(client):
    from darksec import config
    from darksec.db import Database
    import darksec.server as srv

    db = Database(config.DB_PATH)
    task_id = db.insert("tasks", {
        "title": _unique("undo task"), "detail": "after", "priority": "ROUTINE",
        "due": None, "category": "GENERAL", "recurrence": "", "done": 1,
        "ts": "2026-01-01T00:00:00+00:00",
    })
    token = srv._register_undo({
        "kind": "task_restore", "id": task_id,
        "prev": {"title": "before", "detail": "before", "priority": "PRIORITY",
                 "due": None, "category": "GENERAL", "recurrence": "", "done": 0},
    }, "task undo")
    r = client.post("/api/assistant/undo", json={"token": token["token"]})
    assert r.status_code == 200
    row = db.one("SELECT * FROM tasks WHERE id=?", (task_id,))
    assert row["title"] == "before" and row["done"] == 0
    db.execute("DELETE FROM tasks WHERE id=?", (task_id,))

    log_id = db.insert("log_entries", {
        "ts": "2026-01-01T00:00:00+00:00", "category": "AI",
        "title": _unique("undo log"), "body": "x", "tags": "sitrep",
    })
    token = srv._register_undo({"kind": "log_remove", "id": log_id}, "log remove")
    r = client.post("/api/assistant/undo", json={"token": token["token"]})
    assert r.status_code == 200
    assert db.one("SELECT count(*) c FROM log_entries WHERE id=?", (log_id,))["c"] == 0


def test_brief_markdown_and_save(client):
    r = client.get("/api/brief")
    assert r.status_code == 200 and "DARKSEC" in r.text
    r = client.get("/api/brief?format=md")
    assert r.status_code == 200
    assert r.text.lstrip().startswith("# DARKSEC")
    assert "## 1." in r.text
    r = client.get("/api/brief?download=true")
    assert "attachment;" in r.headers.get("content-disposition", "")

    before = client.get("/api/brief").text
    saved = client.post("/api/brief/save", json={"note": "test snapshot"})
    assert saved.status_code == 200
    body = saved.json()
    assert body["ok"] is True and body["id"]
    assert "SITREP" in body["title"]
    assert body.get("undo", {}).get("token")

    from darksec import config
    from darksec.db import Database
    row = Database(config.DB_PATH).one("SELECT * FROM log_entries WHERE id=?", (body["id"],))
    assert "OPERATOR NOTE: test snapshot" in row["body"]
    assert "DARKSEC" in before and "FIELD SITUATION REPORT" in row["body"]


def test_encrypted_chat_history_roundtrip(client):
    import darksec.server as srv
    from darksec import config
    from darksec.db import Database
    from darksec.security import Vault

    status = client.get("/api/vault/status").json()
    if not status.get("configured"):
        client.post("/api/vault/setup", json={"passphrase": "correct horse battery"})
    else:
        client.post("/api/vault/unlock", json={"passphrase": "correct horse battery"})

    r = client.put("/api/settings", json={"assistant_history_encrypted": True})
    assert r.status_code == 200, r.text
    assert client.get("/api/settings").json()["assistant_history_encrypted"] is True

    conv = client.post("/api/assistant/conversations", json={"title": "secret planning"}).json()
    assert conv.get("id")
    cid = conv["id"]

    db = Database(config.DB_PATH)
    raw = db.one("SELECT title, encrypted FROM assistant_conversations WHERE id=?", (cid,))
    assert raw["encrypted"] == 1 and "secret" not in raw["title"]

    v = Vault(db)
    v.unlock("correct horse battery")
    meta = srv.history_meta({"done_reason": "stop", "sources": [
        {"id": 1, "name": "WATER MANUAL.pdf", "page": 2}]})
    mid = srv.history_add_message(db, v, cid, "user", "sensitive route", "[]", "test-model", meta)
    raw_msg = db.one("SELECT content, meta, encrypted FROM assistant_messages WHERE id=?", (mid,))
    assert raw_msg["encrypted"] == 1 and "sensitive route" not in raw_msg["content"]
    assert "WATER MANUAL" not in raw_msg["meta"]

    listed = client.get("/api/assistant/conversations").json()
    assert listed["encrypted"] is True
    assert any(i["id"] == cid and i["title"] == "secret planning" for i in listed["items"])
    msgs = client.get(f"/api/assistant/conversations/{cid}/messages").json()
    assert msgs["items"][0]["content"] == "sensitive route"
    assert json.loads(msgs["items"][0]["meta"])["sources"][0]["name"] == "WATER MANUAL.pdf"

    renamed = client.patch(f"/api/assistant/conversations/{cid}", json={"title": "renamed secret"})
    assert renamed.json()["title"] == "renamed secret"
    raw = db.one("SELECT title FROM assistant_conversations WHERE id=?", (cid,))
    assert "renamed" not in raw["title"]

    client.post("/api/vault/lock")
    blocked = client.get("/api/assistant/conversations").json()
    assert blocked["locked"] is True and blocked["items"] == []
    assert client.put("/api/settings", json={"assistant_history_encrypted": True}).status_code == 200

    client.post("/api/vault/unlock", json={"passphrase": "correct horse battery"})
    r = client.put("/api/settings", json={"assistant_history_encrypted": False})
    assert r.status_code == 200, r.text
    raw = db.one("SELECT title, encrypted FROM assistant_conversations WHERE id=?", (cid,))
    assert raw["encrypted"] == 0 and raw["title"] == "renamed secret"
    raw_msg = db.one("SELECT content, meta, encrypted FROM assistant_messages WHERE id=?", (mid,))
    assert raw_msg["encrypted"] == 0 and raw_msg["content"] == "sensitive route"
    assert "WATER MANUAL" in raw_msg["meta"]

    client.post("/api/vault/lock")
    denied = client.put("/api/settings", json={"assistant_history_encrypted": True})
    assert denied.status_code == 400
    assert "Unlock the vault" in denied.json()["detail"]
    assert client.get("/api/settings").json()["assistant_history_encrypted"] is False


def test_purge_removes_chat_history(client):
    from darksec import config
    from darksec.db import Database

    conv = client.post("/api/assistant/conversations", json={"title": "purge me"}).json()
    assert conv.get("id")
    r = client.post("/api/security/purge", json={"mode": "operator", "confirm": "PURGE"})
    assert r.status_code == 200
    db = Database(config.DB_PATH)
    assert db.one("SELECT count(*) c FROM assistant_conversations")["c"] == 0
    assert db.one("SELECT count(*) c FROM assistant_messages")["c"] == 0
    assert db.get_setting("assistant_history_encrypted", False) is False


def test_plain_chat_history_default_after_purge(client):
    from darksec import config
    from darksec.db import Database

    assert client.get("/api/vault/status").json()["configured"] is False
    conv = client.post("/api/assistant/conversations", json={"title": "plain chat"}).json()
    assert conv.get("id")
    listed = client.get("/api/assistant/conversations").json()
    assert listed["encrypted"] is False
    assert any(i["id"] == conv["id"] and i["title"] == "plain chat" for i in listed["items"])
    db = Database(config.DB_PATH)
    raw = db.one("SELECT title, encrypted FROM assistant_conversations WHERE id=?", (conv["id"],))
    assert raw["title"] == "plain chat" and raw["encrypted"] == 0


def test_map_tile_falls_back_to_bundled_overview(client, monkeypatch, tmp_path):
    from darksec import config, server

    monkeypatch.setattr(config, "MAP_TILE_DIR", tmp_path)
    # z15 x5799 y11950 maps to the z5 ancestor tile 5/11.
    tile = config.MAP_TILE_DIR / "overview" / "5" / "5" / "11.png"
    tile.parent.mkdir(parents=True, exist_ok=True)
    tile.write_bytes(b"\x89PNG\r\n\x1a\n" + b"\x00" * 32)
    monkeypatch.setattr(server.tilecache, "is_online", lambda **_: False)
    try:
        r = client.get("/api/map/tiles/15/5799/11950.png")
        assert r.status_code == 200
        assert r.headers.get("x-tile-source") == "bundled-overview"
    finally:
        tile.unlink(missing_ok=True)


def _weather_payload(temp_c=7.8):
    return {"items": [{
        "id": "wx-1", "kind": "weather", "time": "2026-11-17T03:15",
        "title": "Overcast", "summary": "Overcast",
        "temperature_c": temp_c, "apparent_c": 2.8, "condition": "overcast",
        "wind_kmh": 26.0, "gust_kmh": 44.3, "precip_mm": 0.0,
        "humidity_pct": 84, "pressure_hpa": 1022.6, "lat": 39.8, "lon": -98.6,
        "forecast": [{"date": "2026-11-17", "temp_max_c": 9.9, "temp_min_c": 7.3,
                      "precip_mm": 0.0, "weather_code": 3, "condition": "overcast"}],
        "source": "Open-Meteo",
    }], "fetched_at": "2026-11-17T03:15:00+00:00"}


def _fail_weather_fetch(monkeypatch, calls):
    import requests

    from darksec import feeds

    def fake_get(*args, **kwargs):
        calls.append(kwargs.get("timeout"))
        raise requests.Timeout("Read timed out. (read timeout=30)")

    monkeypatch.setattr(feeds.requests, "get", fake_get)
    monkeypatch.setattr(feeds.time, "sleep", lambda *_: None)


def test_weather_refresh_timeout_keeps_cached_snapshot(tmp_path, monkeypatch):
    import json

    from darksec import feeds
    from darksec.db import Database

    db = Database(str(tmp_path / "weather-stale.db"))
    db.execute(
        "UPDATE feeds SET status='OK', fetched_at=?, payload=? WHERE id='open_meteo_weather'",
        ("2026-11-17T03:15:00+00:00", json.dumps(_weather_payload())),
    )
    calls = []
    _fail_weather_fetch(monkeypatch, calls)

    results = feeds.refresh(db, "open_meteo_weather")
    assert results[0]["status"] == "STALE"
    assert results[0]["cached"] is True
    # One retry for Open-Meteo, using the longer timeout.
    assert len(calls) == 2 and all(t == feeds.OPEN_METEO_TIMEOUT for t in calls)

    row = next(f for f in feeds.list_feeds(db) if f["id"] == "open_meteo_weather")
    assert row["status"] == "STALE"
    assert row["count"] == 1 and row["items"][0]["temperature_c"] == 7.8
    assert "timed out" in (row["error"] or "").lower()


def test_weather_refresh_timeout_without_cache_is_error(tmp_path, monkeypatch):
    from darksec import feeds
    from darksec.db import Database

    db = Database(str(tmp_path / "weather-empty.db"))
    db.execute("UPDATE feeds SET payload=NULL, status='NEVER' WHERE id='open_meteo_weather'")
    calls = []
    _fail_weather_fetch(monkeypatch, calls)

    results = feeds.refresh(db, "open_meteo_weather")
    assert results[0]["status"] == "ERROR"
    assert results[0]["cached"] is False


def test_cached_items_turn_feed_error_into_stale(tmp_path):
    import json

    from darksec import feeds
    from darksec.db import Database

    db = Database(str(tmp_path / "weather-display.db"))
    db.execute(
        "UPDATE feeds SET status='ERROR', error='Read timed out', "
        "fetched_at='2026-11-17T03:15:00+00:00', payload=? WHERE id='open_meteo_weather'",
        (json.dumps(_weather_payload(temp_c=3.1)),),
    )
    row = next(f for f in feeds.list_feeds(db) if f["id"] == "open_meteo_weather")
    assert row["status"] == "STALE"
    assert row["items"][0]["temperature_c"] == 3.1


def test_space_background_setting(client):
    old = client.get("/api/settings").json().get("map_space_background", True)
    try:
        assert client.put("/api/settings", json={"map_space_background": False}).json()["map_space_background"] is False
        assert client.get("/api/settings").json()["map_space_background"] is False
    finally:
        client.put("/api/settings", json={"map_space_background": old})


def test_delamain_personalities_are_selectable_and_editable(client):
    settings = client.get("/api/settings").json()
    people = settings["assistant_personalities"]
    assert isinstance(people, list) and len(people) >= 3
    names = {p["name"] for p in people}
    assert {"Field standard", "Dry wit", "Mentor"} <= names
    assert settings["assistant_personality"] in {p["id"] for p in people}

    dry = next(p for p in people if p["name"] == "Dry wit")
    switched = client.put("/api/settings", json={"assistant_personality": dry["id"]}).json()
    assert switched["assistant_system_prompt"] == dry["prompt"]

    people.append({"id": "dispatcher", "name": "Dispatcher",
                   "prompt": "Speak like a calm 1970s radio dispatcher."})
    created = client.put("/api/settings", json={
        "assistant_personalities": people,
        "assistant_personality": "dispatcher",
    }).json()
    assert created["assistant_system_prompt"] == "Speak like a calm 1970s radio dispatcher."
    assert any(p["id"] == "dispatcher" for p in created["assistant_personalities"])

    assert client.put("/api/settings", json={"assistant_personalities": []}).status_code == 400

    # Leave the shared test app on the default personality and list.
    client.put("/api/settings", json={
        "assistant_personalities": [p for p in created["assistant_personalities"]
                                    if p["id"] != "dispatcher"],
        "assistant_personality": "field",
    })


def test_pwa_manifest_icons_and_service_worker_are_served(client):
    manifest = client.get("/ui/manifest.json")
    assert manifest.status_code == 200
    data = manifest.json()
    assert data["display"] == "standalone"
    assert data["start_url"] == "/"
    assert data["theme_color"] == "#050806"
    sources = {icon["src"] for icon in data["icons"]}
    assert {"/ui/img/icon-192.png", "/ui/img/icon-512.png",
            "/ui/img/icon-maskable-512.png"} <= sources

    for src in sources:
        icon = client.get(src)
        assert icon.status_code == 200
        assert icon.headers["content-type"].startswith("image/png")

    touch = client.get("/ui/img/apple-touch-icon.png")
    assert touch.status_code == 200

    page = client.get("/").text
    assert 'rel="manifest" href="/ui/manifest.json"' in page
    assert "apple-touch-icon" in page
    assert "apple-mobile-web-app-capable" in page

    worker = client.get("/sw.js")
    assert worker.status_code == 200
    assert worker.headers.get("service-worker-allowed") == "/"
    assert "skipWaiting" in worker.text


def test_app_icon_has_transparent_round_corners(client):
    import io
    from PIL import Image

    response = client.get("/ui/img/icon-192.png")
    assert response.status_code == 200
    image = Image.open(io.BytesIO(response.content)).convert("RGBA")
    assert image.size == (192, 192)
    for point in ((0, 0), (191, 0), (0, 191), (191, 191)):
        assert image.getpixel(point)[3] == 0
    assert image.getpixel((96, 96))[3] == 255


def test_defcon_failure_marks_cached_value_stale_and_backs_off(monkeypatch):
    import time
    from darksec import defcon

    saved = dict(defcon._cache)
    cached = {
        "source": "defconlevel.com", "url": defcon.URL, "level": 3,
        "codename": "ROUND HOUSE", "readiness": "heightened readiness",
        "summary": "cached summary", "driver": "cached driver",
        "updated": "2026-11-20T20:47:28+00:00", "commands": [],
        "commands_raised": 14, "commands_total": 14, "note": defcon.NOTE,
        "fetched_at": "2026-11-20T20:48:00+00:00", "error": None, "stale": False,
    }
    calls = {"n": 0}

    def offline(*_a, **_k):
        calls["n"] += 1
        raise OSError("network down")

    try:
        defcon._cache.update({"ts": time.time() - 400, "attempt": 0.0,
                              "data": cached, "failure": None})
        monkeypatch.setattr(defcon.requests, "get", offline)

        out = defcon.fetch(force=True)
        assert out["level"] == 3
        assert out["stale"] is True
        assert "network down" in out["error"]
        assert out["cache_age_s"] >= 400
        assert calls["n"] == 1

        # The 30 s status poll must not hammer the site while it fails.
        again = defcon.fetch()
        assert calls["n"] == 1
        assert again["stale"] is True and "network down" in again["error"]
    finally:
        defcon._cache.clear()
        defcon._cache.update(saved)


def test_map_estimate_reports_label_overlays(client):
    r = client.post("/api/map/cache/estimate", json={
        "lat_min": 39.70, "lat_max": 39.71, "lon_min": -105.01, "lon_max": -105.00,
        "zoom_min": 12, "zoom_max": 12, "source": "esri_imagery",
        "include_labels": True,
    })
    assert r.status_code == 200
    data = r.json()
    assert data["include_labels"] is True
    assert set(data["sources"]) == {
        "esri_imagery", "esri_labels_places", "esri_labels_roads"}
    assert data["total"] == sum(s["total"] for s in data["sources"].values())


def test_map_download_refuses_pack_over_the_tile_limit(client):
    r = client.post("/api/map/cache/download", json={
        "lat_min": -60, "lat_max": 60, "lon_min": -120, "lon_max": 120,
        "zoom_min": 0, "zoom_max": 12, "source": "esri_imagery",
    })
    assert r.status_code == 400
    detail = r.json()["detail"]
    assert "limit" in detail and "label" in detail


def _map_view_payload(name):
    return {
        "name": name,
        "lat": 39.8283, "lon": -98.5795, "zoom": 5.5,
        "pitch": 0, "bearing": 0, "renderer": "2d",
        "thumbnail": "data:image/png;base64,AAAA",
    }


def test_saved_map_views_crud_and_pagination(client):
    created = []
    try:
        for _ in range(12):
            response = client.post("/api/map/views", json=_map_view_payload(_unique("view")))
            assert response.status_code == 200
            created.append(response.json()["item"]["id"])

        page1 = client.get("/api/map/views", params={"limit": 10, "offset": 0}).json()
        assert len(page1["items"]) == 10
        assert page1["total"] >= 12
        assert page1["max"] == 100
        assert page1["items"][0]["thumbnail"].startswith("data:image/")

        page2 = client.get("/api/map/views", params={"limit": 10, "offset": 10}).json()
        assert page2["items"]

        assert client.get("/api/map/views", params={"limit": 11}).status_code == 422
        bad = _map_view_payload(_unique("bad-view"))
        bad["thumbnail"] = ""
        assert client.post("/api/map/views", json=bad).status_code == 400

        removed_id = created.pop()
        assert client.delete(f"/api/map/views/{removed_id}").status_code == 200
        assert client.get(f"/api/map/views/{removed_id}").status_code == 404
    finally:
        for view_id in created:
            client.delete(f"/api/map/views/{view_id}")


def test_saved_map_view_requires_overwrite(client):
    name = _unique("view-dupe")
    payload = _map_view_payload(name)
    created = None
    try:
        first = client.post("/api/map/views", json=payload)
        assert first.status_code == 200
        created = first.json()["item"]["id"]
        duplicate = client.post("/api/map/views", json=payload)
        assert duplicate.status_code == 409
        assert "already exists" in duplicate.json()["detail"]
        overwrite = client.post("/api/map/views", json={**payload, "overwrite": True})
        assert overwrite.status_code == 200
        assert overwrite.json()["item"]["id"] == created
    finally:
        if created is not None:
            client.delete(f"/api/map/views/{created}")


def test_saved_map_views_clear_all(client):
    response = client.post("/api/map/views", json=_map_view_payload(_unique("clear-view")))
    assert response.status_code == 200
    cleared = client.delete("/api/map/views")
    assert cleared.status_code == 200
    assert cleared.json()["removed"] >= 1
    assert client.get("/api/map/views").json()["total"] == 0


def test_map_estimate_reports_the_pack_limit(client):
    r = client.post("/api/map/cache/estimate", json={
        "lat_min": 51.274, "lat_max": 51.726, "lon_min": -0.481, "lon_max": 0.241,
        "zoom_min": 0, "zoom_max": 16, "source": "esri_imagery",
        "include_labels": True,
    })
    assert r.status_code == 200
    data = r.json()
    assert data["limit"] == 150_000
    assert data["over_limit"] is False


def _wait_tile_job(job_id, timeout=10.0):
    """Poll a background tile job until it leaves the running state."""
    import time

    from darksec import tilecache

    deadline = time.time() + timeout
    state = None
    while time.time() < deadline:
        state = tilecache.job_status(job_id)
        if state and state["state"] != "running":
            return state
        time.sleep(0.02)
    return state


def test_map_cache_job_retry_and_dismiss_contract(client, monkeypatch):
    from darksec import tilecache

    monkeypatch.setattr(tilecache, "tiles_in_bbox", lambda *a, **k: [
        {"z": 10, "x": i + 1, "y": 1, "cached": False} for i in range(40)])
    attempts = {"n": 0}

    def fetch(*_a, **_k):
        attempts["n"] += 1
        if attempts["n"] == 1:
            raise tilecache.TileBlocked("HTTP 403 from esri_imagery")
        return b"\x00" * 200

    monkeypatch.setattr(tilecache, "fetch_tile", fetch)
    job = tilecache.start_download(39.0, -99.0, 40.0, -98.0, 10, 10, "esri_imagery")
    try:
        state = _wait_tile_job(job["id"])
        # A single provider refusal is retried in place instead of throwing
        # away the whole pack.
        assert state["state"] == "done"
        listed = client.get("/api/map/cache/jobs").json()
        assert "active" in listed
        assert any(item["id"] == job["id"] for item in listed["jobs"])

        # Only a running pack can be paused.
        assert client.post(f"/api/map/cache/job/{job['id']}/pause").status_code == 409

        retried = client.post(f"/api/map/cache/job/{job['id']}/retry")
        assert retried.status_code == 200
        assert retried.json()["attempts"] == 2
        state = _wait_tile_job(job["id"])
        assert state["state"] == "done"
        assert state["downloaded"] >= 40

        assert client.delete(f"/api/map/cache/job/{job['id']}").status_code == 200
        assert client.delete(f"/api/map/cache/job/{job['id']}").status_code == 404
        assert client.post("/api/map/cache/job/nope/retry").status_code == 404
        assert client.post("/api/map/cache/jobs/clear").status_code == 200
    finally:
        tilecache.cancel_download(job["id"])


def test_map_cache_job_pause_resume_contract(client, monkeypatch):
    import time

    from darksec import tilecache

    monkeypatch.setattr(tilecache, "tiles_in_bbox", lambda *a, **k: [
        {"z": 10, "x": i + 1, "y": 1, "cached": False} for i in range(300)])
    monkeypatch.setattr(tilecache, "JOB_PAUSE_POLL", 0.02)

    def fetch(*_a, **_k):
        time.sleep(0.004)
        return b"\x00" * 200

    monkeypatch.setattr(tilecache, "fetch_tile", fetch)
    job = tilecache.start_download(39.0, -99.0, 40.0, -98.0, 10, 10, "esri_imagery")
    try:
        assert client.post(f"/api/map/cache/job/{job['id']}/pause").status_code == 200
        deadline = time.time() + 3
        state = tilecache.job_status(job["id"])
        while time.time() < deadline and not state.get("paused"):
            time.sleep(0.01)
            state = tilecache.job_status(job["id"])
        assert state["paused"] is True

        assert client.post(f"/api/map/cache/job/{job['id']}/resume").status_code == 200
        state = _wait_tile_job(job["id"])
        assert state["state"] == "done"
    finally:
        tilecache.cancel_download(job["id"])
        tilecache.dismiss_job(job["id"])


def test_map_cache_prune_contract(client, tmp_path, monkeypatch):
    from darksec import config, tilecache

    monkeypatch.setattr(config, "MAP_TILE_DIR", tmp_path)
    deep = tilecache.tile_path(16, 1, 1, "esri_imagery")
    deep.parent.mkdir(parents=True, exist_ok=True)
    deep.write_bytes(b"\xff\xd8\xff" + b"\x00" * 160)
    shallow = tilecache.tile_path(11, 1, 1, "esri_imagery")
    shallow.parent.mkdir(parents=True, exist_ok=True)
    shallow.write_bytes(b"\xff\xd8\xff" + b"\x00" * 160)

    r = client.post("/api/map/cache/prune", json={"source": "esri_imagery", "zoom": 14})
    assert r.status_code == 200
    out = r.json()
    assert out["removed"] == 1 and out["zoom"] == 14
    assert out["freed_mb"] >= 0
    assert "generation" in out
    assert not deep.exists() and shallow.exists()

    assert client.post("/api/map/cache/prune", json={"zoom": "nope"}).status_code == 400
    assert client.post("/api/map/cache/prune", json={"zoom": 30}).status_code == 400
    assert client.post("/api/map/cache/prune",
                       json={"source": "nope", "zoom": 5}).status_code == 400


def test_map_cache_jobs_summary_has_no_logs(client):
    out = client.get("/api/map/cache/jobs", params={"summary": 1}).json()
    assert isinstance(out.get("jobs"), list)
    for job in out["jobs"]:
        assert "log" not in job
        assert "id" in job and "state" in job


# --------------------------------------------------------------- network setup
def test_network_setup_contract(client, monkeypatch):
    from darksec import server

    def fake_nmcli(args, timeout=20):
        if "wifi" in args and "list" in args:
            return "*:TestNet:82:WPA2\nTestNet:40:WPA2\nCafe:60:\n", ""
        if "radio" in args:
            return "enabled\n", ""
        if "connect" in args:
            return "Device 'wlan0' successfully activated with 'TestNet'.\n", ""
        return "wlan0:wifi:disconnected:\n", ""

    monkeypatch.setattr(server, "_nmcli", fake_nmcli)
    status = client.get("/api/network/status").json()
    assert status["available"] is True
    assert status["connected"] is False
    assert status["devices"][0]["device"] == "wlan0"

    wifi = client.get("/api/network/wifi").json()
    assert wifi["available"] is True
    assert [n["ssid"] for n in wifi["networks"]] == ["TestNet", "Cafe"]

    assert client.post("/api/network/connect", json={}).status_code == 400
    connected = client.post("/api/network/connect",
                            json={"ssid": "TestNet", "password": "secret"})
    assert connected.status_code == 200
    assert connected.json()["ok"] is True


def test_map_estimate_accepts_antimeridian_bbox(client):
    out = client.post("/api/map/cache/estimate", json={
        "lat_min": -17.0, "lat_max": -16.0, "lon_min": 179.0, "lon_max": -179.0,
        "zoom_min": 4, "zoom_max": 4, "source": "esri_imagery",
    }).json()
    assert out["total"] == 2


def test_map_download_accepts_antimeridian_bbox(client, monkeypatch):
    from darksec import tilecache

    started = {}

    def fake_start(lat_min, lon_min, lat_max, lon_max, *args, **kwargs):
        started["bbox"] = (lat_min, lon_min, lat_max, lon_max)
        return {"id": "antimeridian-test", "state": "running", "total": 2,
                "source": "esri_imagery"}

    monkeypatch.setattr(tilecache, "start_download", fake_start)
    r = client.post("/api/map/cache/download", json={
        "lat_min": -17.0, "lat_max": -16.0, "lon_min": 179.0, "lon_max": -179.0,
        "zoom_min": 4, "zoom_max": 4, "source": "esri_imagery",
    })
    assert r.status_code == 200, r.text
    assert started["bbox"] == (-17.0, 179.0, -16.0, -179.0)
    assert (r.json().get("estimate") or {}).get("total") == 2


def test_settings_normalises_legacy_tile_source(client):
    # Old installs defaulted to the non-existent provider id "local"; the map
    # fell back silently. Saving settings should normalise it to a real source.
    r = client.put("/api/settings", json={"tile_source": "local"})
    assert r.status_code == 200
    assert r.json()["tile_source"] == "esri_imagery"


def test_map_auto_resume_setting_round_trips(client):
    try:
        r = client.put("/api/settings", json={"map_auto_resume": True})
        assert r.status_code == 200
        assert r.json()["map_auto_resume"] is True
    finally:
        client.put("/api/settings", json={"map_auto_resume": False})


def test_assistant_runtime_endpoint(client):
    out = client.get("/api/assistant/runtime").json()
    assert "installed" in out
    assert isinstance(out.get("models"), list)
    assert len(out["models"]) == 4


def test_assistant_pull_rejects_bad_model(client):
    r = client.post("/api/assistant/pull", json={"model": "; rm -rf /"})
    assert r.status_code == 400


def test_assistant_pull_requires_installation(client, monkeypatch):
    from darksec import ollama_admin

    monkeypatch.setattr(ollama_admin, "_which", lambda name: None)
    r = client.post("/api/assistant/pull", json={"model": "llama3.2:3b"})
    assert r.status_code == 409


def test_assistant_install_reports_the_manual_command(client, monkeypatch):
    from darksec import ollama_admin

    monkeypatch.setattr(ollama_admin, "_install_plan", lambda: {
        "command": "echo install-ollama", "argv": None, "note": "manual"})
    r = client.post("/api/assistant/install")
    assert r.status_code == 409
    assert "echo install-ollama" in r.json()["detail"]


def test_phone_fix_auto_accept_updates_position(tmp_path):
    from darksec import server
    from darksec.db import Database

    db = Database(str(tmp_path / "phone-gps.db"))
    try:
        db.set_setting("lat", 1.0)
        db.set_setting("lon", 2.0)
        server._phone_fix_audit.update({"at": 0.0, "lat": 0.0, "lon": 0.0})
        fix = {
            "lat": 39.7392, "lon": -104.9903, "accuracy_m": 12.5,
            "timestamp": "2026-12-07T18:00:00+00:00",
            "received_at": "2026-12-07T18:00:01+00:00",
        }
        assert server._store_phone_fix(db, fix) is True
        settings = db.all_settings()
        assert abs(settings["lat"] - 39.7392) < 1e-9
        assert abs(settings["lon"] + 104.9903) < 1e-9
        assert settings["position_source"] == "phone"
        assert abs(settings["position_accuracy_m"] - 12.5) < 1e-9
        assert settings["position_mode"] == 3
        assert settings["position_fix_at"] == fix["timestamp"]
        assert db.one("SELECT count(*) c FROM audit WHERE action='PHONE_GPS_AUTO'")["c"] == 1

        db.set_setting("opsec_mode", True)
        assert server._store_phone_fix(db, fix) is False
        assert abs(db.all_settings()["lat"] - 39.7392) < 1e-9
    finally:
        db.close()


def test_map_cache_coverage_reports_cached_tile(client, tmp_path, monkeypatch):
    import math

    from darksec import config, tilecache

    monkeypatch.setattr(config, "MAP_TILE_DIR", tmp_path)
    z, x, y = 12, 100, 200
    n = 2 ** z
    tile = tilecache.tile_path(z, x, y, "esri_imagery")
    tile.parent.mkdir(parents=True, exist_ok=True)
    tile.write_bytes(b"\xff\xd8\xff" + b"\x00" * 160)
    lon0 = (x + 0.5) / n * 360 - 180
    lat = math.degrees(math.atan(math.sinh(math.pi * (1 - 2 * (y + 0.5) / n))))
    r = client.get("/api/map/cache/coverage", params={
        "lat_min": lat - 0.002, "lat_max": lat + 0.002,
        "lon_min": lon0 - 0.002, "lon_max": lon0 + 0.002,
        "z": z, "source": "esri_imagery",
    })
    assert r.status_code == 200, r.text
    out = r.json()
    assert out["total"] == 1
    assert out["cached"] == 1
    assert out["pct"] == 100.0
    assert out["tiles"] == [[x, y]]


def test_memory_records_api_and_purge(client):
    from darksec import config
    from darksec.db import Database

    created = client.post("/api/records/assistant_memory",
                          json={"text": "Spare batteries in the blue crate",
                                "source": "operator"}).json()
    assert created.get("id")
    rows = client.get("/api/records/assistant_memory").json()["items"]
    assert any(r["id"] == created["id"] for r in rows)

    updated = client.patch(f"/api/records/assistant_memory/{created['id']}",
                           json={"text": "Spare batteries in the red crate"})
    assert updated.status_code == 200
    db = Database(config.DB_PATH)
    assert db.one("SELECT text FROM assistant_memory WHERE id=?",
                  (created["id"],))["text"] == "Spare batteries in the red crate"
    db.close()

    r = client.post("/api/security/purge", json={"mode": "operator", "confirm": "PURGE"})
    assert r.status_code == 200
    db = Database(config.DB_PATH)
    assert db.one("SELECT count(*) c FROM assistant_memory")["c"] == 0
    db.close()


def test_inventory_csv_import_history_and_cache_label(client):
    csv_text = ("name,category,qty,unit,min_qty,location,barcode\n"
                "IMPORT FILTER,WATER,2,ea,1,SHELF,012345678905\n")
    out = client.post("/api/logistics/inventory/import", json={"csv": csv_text}).json()
    assert out["ok"] and out["added"] == 1

    # Merge by barcode updates the existing row instead of duplicating it.
    out = client.post("/api/logistics/inventory/import",
                      json={"csv": "name,qty,barcode\nIMPORT FILTER RENAMED,5,012345678905\n"}).json()
    assert out["updated"] == 1
    items = client.get("/api/records/inventory").json()["items"]
    matches = [i for i in items if i["barcode"] == "012345678905"]
    assert len(matches) == 1 and matches[0]["qty"] == 5
    item = matches[0]

    exported = client.get("/api/logistics/inventory/export.csv")
    assert exported.status_code == 200 and "IMPORT FILTER RENAMED" in exported.text

    hist = client.get(f"/api/logistics/inventory/{item['id']}/history").json()["items"]
    upd = next(r for r in hist if r["action"] == "UPDATE")
    assert upd["qty_before"] == 2 and upd["qty_after"] == 5 and upd["delta"] == 3

    cache = client.post("/api/records/caches",
                        json={"name": "RIDGE CACHE", "lat": 39.1, "lon": -98.2,
                              "status": "ACTIVE", "contents": "water"}).json()
    label = client.get(f"/api/logistics/cache-label/{cache['id']}.svg")
    assert label.status_code == 200
    assert "<svg" in label.text and "RIDGE CACHE" in label.text

    client.delete(f"/api/records/caches/{cache['id']}")
    client.delete(f"/api/records/inventory/{item['id']}")
