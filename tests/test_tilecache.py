"""Offline tile cache: source consistency, ancestor overzoom and repair."""
from __future__ import annotations

import time
from pathlib import Path

from test_mbtiles import PNG, make_mbtiles

JPEG = b"\xff\xd8\xff\xe0" + b"\x00" * 160


def use_tmp_cache(monkeypatch, tmp_path: Path) -> None:
    from darksec import config

    monkeypatch.setattr(config, "MAP_TILE_DIR", tmp_path)


def test_cached_parent_tile_is_used_for_offline_overzoom(tmp_path, monkeypatch):
    from darksec import tilecache

    use_tmp_cache(monkeypatch, tmp_path)
    parent = tilecache.tile_path(9, 123 >> 1, 456 >> 1, "esri_imagery")
    parent.parent.mkdir(parents=True, exist_ok=True)
    parent.write_bytes(JPEG)

    hit = tilecache.find_cached_ancestor(10, 123, 456, "esri_imagery")
    assert hit and hit[0] == "esri_imagery" and hit[1] == JPEG
    # A different source must not leak into the active source's map.
    assert tilecache.find_cached_ancestor(10, 123, 456, "usgs_topo") is None


def test_corrupt_cached_tile_is_deleted_on_read(tmp_path, monkeypatch):
    from darksec import tilecache

    use_tmp_cache(monkeypatch, tmp_path)
    bad = tilecache.tile_path(12, 10, 20, "esri_imagery")
    bad.parent.mkdir(parents=True, exist_ok=True)
    bad.write_bytes(b"<html>Access blocked</html>")

    assert tilecache.get_cached(12, 10, 20, "esri_imagery") is None
    assert not bad.exists()


def test_verify_cache_removes_error_files_and_partials(tmp_path, monkeypatch):
    from darksec import tilecache

    use_tmp_cache(monkeypatch, tmp_path)
    good = tilecache.tile_path(5, 1, 2, "esri_imagery")
    good.parent.mkdir(parents=True, exist_ok=True)
    good.write_bytes(JPEG)
    bad = tilecache.tile_path(5, 3, 4, "esri_imagery")
    bad.parent.mkdir(parents=True, exist_ok=True)
    bad.write_bytes(b"not an image")
    part = tilecache.cache_root() / "esri_imagery" / "5" / "1" / "2.jpg.part"
    part.write_bytes(b"partial")

    result = tilecache.verify_cache("esri_imagery", fix=True)
    assert result["checked"] == 2
    assert result["invalid"] == 1
    assert result["removed"] == 2
    assert good.exists()
    assert not bad.exists()
    assert not part.exists()


def test_verify_endpoint(client, tmp_path, monkeypatch):
    from darksec import tilecache

    use_tmp_cache(monkeypatch, tmp_path)
    bad = tilecache.tile_path(6, 1, 1, "esri_imagery")
    bad.parent.mkdir(parents=True, exist_ok=True)
    bad.write_bytes(b"<html>blocked</html>")

    out = client.post("/api/map/cache/verify", json={"source": "esri_imagery"}).json()
    assert out["removed"] == 1
    assert out["invalid"] == 1


def test_mbtiles_parent_tile_is_used_for_overzoom(tmp_path):
    from darksec import mbtiles

    archive = make_mbtiles(tmp_path / "raster.mbtiles", tiles={(8, 3, 5): PNG})
    hit = mbtiles.lookup_tile_ancestor(10, 3 << 2, 5 << 2, raw=str(archive))
    assert hit and hit[0] == PNG
    assert mbtiles.lookup_tile_ancestor(10, 1 << 2, 1 << 2, raw=str(archive)) is None


def test_basemap_prefers_active_source_over_bundled(tmp_path, monkeypatch, client):
    from darksec import tilecache

    use_tmp_cache(monkeypatch, tmp_path)
    # Bundled overview tile at the same coordinates, as a different provider.
    bundled = tmp_path / "overview" / "10" / "1" / "1.jpg"
    bundled.parent.mkdir(parents=True, exist_ok=True)
    bundled.write_bytes(JPEG)
    cached = tilecache.tile_path(10, 1, 1, "usgs_topo")
    cached.parent.mkdir(parents=True, exist_ok=True)
    cached.write_bytes(PNG)
    monkeypatch.setattr(tilecache, "is_online", lambda **_: False)
    try:
        assert client.put("/api/settings", json={"tile_source": "usgs_topo"}).status_code == 200
        r = client.get("/api/map/tiles/10/1/1.png")
        assert r.status_code == 200
        assert r.headers.get("x-tile-source") == "usgs_topo"

        # No exact active-source tile: overzoom the active source's parent,
        # not the unrelated bundled overview.
        r = client.get("/api/map/tiles/11/3/3.png")
        assert r.headers.get("x-tile-source") == "usgs_topo-overzoom"
    finally:
        client.put("/api/settings", json={"tile_source": "esri_imagery"})


def test_basemap_overzooms_active_source_parent(tmp_path, monkeypatch, client):
    from darksec import tilecache

    use_tmp_cache(monkeypatch, tmp_path)
    parent = tilecache.tile_path(9, 1, 1, "usgs_topo")
    parent.parent.mkdir(parents=True, exist_ok=True)
    parent.write_bytes(JPEG)
    monkeypatch.setattr(tilecache, "is_online", lambda **_: False)
    try:
        assert client.put("/api/settings", json={"tile_source": "usgs_topo"}).status_code == 200
        r = client.get("/api/map/tiles/10/2/2.png")
        assert r.status_code == 200
        assert r.headers.get("x-tile-source") == "usgs_topo-overzoom"
    finally:
        client.put("/api/settings", json={"tile_source": "esri_imagery"})


def test_overzoom_tile_is_cropped_not_repeated(tmp_path, monkeypatch, client):
    import io

    from PIL import Image, ImageDraw

    from darksec import tilecache

    use_tmp_cache(monkeypatch, tmp_path)
    parent_img = Image.new("RGB", (256, 256))
    draw = ImageDraw.Draw(parent_img)
    draw.rectangle((0, 0, 127, 127), fill=(255, 0, 0))
    draw.rectangle((128, 0, 255, 127), fill=(0, 255, 0))
    draw.rectangle((0, 128, 127, 255), fill=(0, 0, 255))
    draw.rectangle((128, 128, 255, 255), fill=(255, 255, 0))
    buf = io.BytesIO()
    parent_img.save(buf, format="PNG")
    parent = tilecache.tile_path(9, 1, 1, "usgs_topo")
    parent.parent.mkdir(parents=True, exist_ok=True)
    parent.write_bytes(buf.getvalue())
    monkeypatch.setattr(tilecache, "is_online", lambda **_: False)
    try:
        assert client.put("/api/settings", json={"tile_source": "usgs_topo"}).status_code == 200
        # Each child tile must show only its quadrant of the parent, not the
        # whole parent image repeated in every tile slot.
        top_left = client.get("/api/map/tiles/10/2/2.png")
        assert top_left.headers.get("x-tile-source") == "usgs_topo-overzoom"
        img = Image.open(io.BytesIO(top_left.content))
        assert img.size == (128, 128)
        assert img.getpixel((10, 10)) == (255, 0, 0)

        bottom_right = client.get("/api/map/tiles/10/3/3.png")
        img = Image.open(io.BytesIO(bottom_right.content))
        assert img.getpixel((10, 10)) == (255, 255, 0)
    finally:
        client.put("/api/settings", json={"tile_source": "esri_imagery"})


def test_cache_clear_bumps_browser_generation(client, tmp_path, monkeypatch):
    use_tmp_cache(monkeypatch, tmp_path)
    first = client.get("/api/map/layers").json()["cacheGeneration"]
    client.post("/api/map/cache/clear", json={})
    second = client.get("/api/map/layers").json()["cacheGeneration"]
    assert second == first + 1


def test_map_layers_exposes_cached_source_while_stats_pending(client, monkeypatch):
    from darksec import tilecache

    # The map must open without waiting for a full USB cache count: layers
    # come from the cheap directory check and counts fill in later.
    monkeypatch.setattr(tilecache, "cache_stats", lambda *a, **k: {
        "tile_count": 0, "total_bytes": 0, "total_mb": 0,
        "disk_bytes": 0, "disk_mb": 0, "sources": [], "pending": True,
    })
    monkeypatch.setattr(tilecache, "source_has_tiles", lambda src: src == "esri_imagery")

    data = client.get("/api/map/layers").json()
    assert data["cache"]["pending"] is True
    assert "esri_imagery" in [layer["id"] for layer in data["raster"]]


def test_fetched_tile_is_stored_under_lookup_extension(tmp_path, monkeypatch):
    from darksec import tilecache

    use_tmp_cache(monkeypatch, tmp_path)
    monkeypatch.setattr(tilecache, "_source_offline_until", {})
    monkeypatch.setattr(tilecache, "MIN_REQUEST_INTERVAL", 0)
    monkeypatch.setattr(tilecache, "_last_request_at", 0.0)

    payload = b"\x89PNG\r\n\x1a\n" + b"\x00" * 300

    class Resp:
        status_code = 200
        headers = {"content-type": "image/png"}
        content = payload

    monkeypatch.setattr(tilecache.requests, "get", lambda *a, **k: Resp())
    data = tilecache.fetch_tile(11, 5, 6, "esri_imagery")
    assert data == payload
    # esri_imagery is configured as .jpg, but the actual tile was a PNG; the
    # cache lookup must still find it.
    assert tilecache.get_cached(11, 5, 6, "esri_imagery") == payload
    assert tilecache.tile_path(11, 5, 6, "esri_imagery").exists()


def test_cache_path_setting_and_check(client, tmp_path, monkeypatch):
    from darksec import tilecache

    usb = tmp_path / "USB" / "DarkSec-Tiles"
    try:
        r = client.put("/api/settings", json={"map_cache_path": str(usb)})
        assert r.status_code == 200
        assert r.json()["map_cache_path"] == str(usb.resolve())
        assert usb.is_dir()
        tilecache.invalidate_cache_path(str(usb.resolve()))
        assert tilecache.cache_root() == usb.resolve()

        check = client.get("/api/map/cache/check", params={"path": str(usb)}).json()
        assert check["ok"] is True and check["writable"] is True
    finally:
        client.put("/api/settings", json={"map_cache_path": ""})
        tilecache.invalidate_cache_path("")


def test_relocate_copies_existing_tiles(tmp_path, monkeypatch):
    from darksec import tilecache

    src = tmp_path / "old-cache"
    old = src / "esri_imagery" / "9" / "1" / "2.jpg"
    old.parent.mkdir(parents=True)
    old.write_bytes(JPEG)
    (src / "esri_imagery" / "9" / "1" / "2.jpg.part").write_bytes(b"partial")
    dest = tmp_path / "usb" / "DarkSec-Tiles"

    monkeypatch.setattr(tilecache, "cache_root", lambda: src)
    monkeypatch.setattr(tilecache, "_downloads_running", lambda: False)
    job = tilecache.start_relocate(str(dest))
    for _ in range(100):
        state = tilecache.relocate_status(job["id"])
        if state["state"] != "running":
            break
        import time
        time.sleep(0.02)
    assert state["state"] == "done"
    assert state["verified"] == 1
    assert (dest / "esri_imagery" / "9" / "1" / "2.jpg").read_bytes() == JPEG
    assert not (dest / "esri_imagery" / "9" / "1" / "2.jpg.part").exists()


def test_relocate_overwrites_stale_same_size_destination(tmp_path, monkeypatch):
    import os
    import time

    from darksec import tilecache

    src = tmp_path / "old-cache"
    rel = Path("esri_imagery") / "9" / "1" / "2.jpg"
    source_file = src / rel
    source_file.parent.mkdir(parents=True)
    source_file.write_bytes(JPEG)
    dest = tmp_path / "usb" / "DarkSec-Tiles"
    dest_file = dest / rel
    dest_file.parent.mkdir(parents=True)
    dest_file.write_bytes(b"X" * len(JPEG))  # same size, wrong content
    old_ts = time.time() - 30
    os.utime(dest_file, (old_ts, old_ts))

    monkeypatch.setattr(tilecache, "cache_root", lambda: src)
    monkeypatch.setattr(tilecache, "_downloads_running", lambda: False)
    job = tilecache.start_relocate(str(dest), remove_source=True, switch_cache=False)
    for _ in range(100):
        state = tilecache.relocate_status(job["id"])
        if state["state"] != "running":
            break
        time.sleep(0.02)
    assert state["state"] == "done", state
    assert state["verified"] == 1
    assert dest_file.read_bytes() == JPEG
    assert not source_file.exists()


def test_usgs_imagery_uses_the_live_service():
    from darksec import tilecache

    url = tilecache.TILE_SOURCES["usgs_imagery"]["url_template"]
    assert "USGSImageryOnly" in url
    assert "USGSImageryTopo" not in url


def test_download_job_logs_progress_and_can_be_cancelled(tmp_path, monkeypatch):
    import time

    from darksec import tilecache

    use_tmp_cache(monkeypatch, tmp_path)
    def slow_fetch(*args, **kwargs):
        time.sleep(0.01)
        return b"\x00" * 200

    monkeypatch.setattr(tilecache, "fetch_tile", slow_fetch)
    monkeypatch.setattr(tilecache, "tiles_in_bbox", lambda *a, **k: [
        {"z": 10, "x": 100 + i, "y": 200, "cached": False} for i in range(200)
    ])
    job = tilecache.start_download(39.0, -99.0, 40.0, -98.0, 10, 10,
                                   "esri_imagery", label="manual")
    assert job["label"] == "manual"
    deadline = time.time() + 3
    while time.time() < deadline and tilecache.job_status(job["id"])["state"] == "running":
        time.sleep(0.01)
    state = tilecache.job_status(job["id"])
    assert state["state"] == "done"
    assert state["log"]
    assert any("Finished" in line["message"] for line in state["log"])
    assert any(item["id"] == job["id"] for item in tilecache.list_jobs())

    # A fresh job can be cancelled mid-flight.
    job2 = tilecache.start_download(39.0, -99.0, 40.0, -98.0, 10, 10, "esri_imagery")
    tilecache.cancel_download(job2["id"])
    deadline = time.time() + 3
    while time.time() < deadline and tilecache.job_status(job2["id"])["state"] == "running":
        time.sleep(0.01)
    cancelled = tilecache.job_status(job2["id"])
    assert cancelled["state"] == "cancelled"
    assert any("Cancel" in line["message"] for line in cancelled["log"])


def test_relocate_to_usb_moves_tiles_and_switches_cache(tmp_path, monkeypatch, client):
    from darksec import config, tilecache
    from darksec.db import Database

    src = tmp_path / "internal"
    old = src / "esri_imagery" / "9" / "1" / "2.jpg"
    old.parent.mkdir(parents=True)
    old.write_bytes(JPEG)
    dest = tmp_path / "usb" / "DarkSec-Tiles"
    monkeypatch.setattr(tilecache, "cache_root", lambda: src)
    monkeypatch.setattr(tilecache, "_downloads_running", lambda: False)
    try:
        job = tilecache.start_relocate(str(dest), remove_source=True, switch_cache=True)
        for _ in range(100):
            state = tilecache.relocate_status(job["id"])
            if state["state"] != "running":
                break
            import time
            time.sleep(0.02)
        assert state["state"] == "done", state
        assert (dest / "esri_imagery" / "9" / "1" / "2.jpg").read_bytes() == JPEG
        assert not old.exists()
        assert Database(config.DB_PATH).get_setting("map_cache_path") == str(dest.resolve())
    finally:
        client.put("/api/settings", json={"map_cache_path": ""})
        tilecache.invalidate_cache_path("")


def test_offline_pack_from_another_source_is_used_as_fallback(tmp_path, monkeypatch, client):
    from darksec import tilecache

    use_tmp_cache(monkeypatch, tmp_path)
    tile = tilecache.tile_path(8, 57, 97, "esri_street")
    tile.parent.mkdir(parents=True, exist_ok=True)
    tile.write_bytes(JPEG)
    monkeypatch.setattr(tilecache, "is_online", lambda **_: False)
    try:
        client.put("/api/settings", json={"tile_source": "usgs_topo"})
        r = client.get("/api/map/tiles/8/57/97.png")
        assert r.status_code == 200
        assert r.headers.get("x-tile-source") == "esri_street"
    finally:
        client.put("/api/settings", json={"tile_source": "esri_imagery"})


def test_label_overlay_is_never_a_basemap_fallback(tmp_path, monkeypatch):
    from darksec import tilecache

    use_tmp_cache(monkeypatch, tmp_path)
    label = tilecache.tile_path(8, 57, 97, "esri_labels_roads")
    label.parent.mkdir(parents=True, exist_ok=True)
    label.write_bytes(JPEG)
    assert tilecache.find_cached(8, 57, 97) is None
    assert tilecache.get_cached(8, 57, 97, "esri_labels_roads") == JPEG


def test_tile_bytes_are_memoised_in_ram(tmp_path, monkeypatch):
    from darksec import config, tilecache

    monkeypatch.setattr(config, "MAP_TILE_DIR", tmp_path)
    path = tilecache.tile_path(9, 7, 8, "esri_imagery")
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(JPEG)
    assert tilecache.get_cached(9, 7, 8, "esri_imagery") == JPEG
    path.unlink()  # the second read must come from RAM
    assert tilecache.get_cached(9, 7, 8, "esri_imagery") == JPEG


def test_warm_tile_queues_in_the_background(tmp_path, monkeypatch):
    import time
    from darksec import config, tilecache

    monkeypatch.setattr(config, "MAP_TILE_DIR", tmp_path)
    monkeypatch.setattr(tilecache, "is_online", lambda block=True: True)
    calls = []

    def slow_fetch(z, x, y, source="esri_imagery"):
        calls.append((z, x, y))
        time.sleep(0.05)
        path = tilecache.tile_path(z, x, y, source)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(JPEG)
        return JPEG

    monkeypatch.setattr(tilecache, "fetch_tile", slow_fetch)
    started = time.perf_counter()
    assert tilecache.warm_tile(12, 40, 50, "esri_imagery", wait=0.0) is None
    assert time.perf_counter() - started < 0.1

    deadline = time.time() + 3
    while time.time() < deadline and not tilecache.is_cached(12, 40, 50, "esri_imagery"):
        time.sleep(0.02)
    assert calls == [(12, 40, 50)]
    assert tilecache.get_cached(12, 40, 50, "esri_imagery") == JPEG


def test_offline_probe_never_blocks_tile_requests(monkeypatch):
    import time
    from darksec import tilecache

    tilecache.reset_runtime_caches()

    def slow_head(*_a, **_k):
        time.sleep(0.4)
        raise OSError("offline")

    monkeypatch.setattr(tilecache.requests, "head", slow_head)
    started = time.perf_counter()
    assert tilecache.is_online(block=False) is False
    assert time.perf_counter() - started < 0.2
    time.sleep(0.6)
    assert tilecache.is_online(block=False) is False


def test_tile_route_does_not_wait_for_a_stalled_provider(tmp_path, monkeypatch, client):
    import time
    from darksec import config, tilecache

    monkeypatch.setattr(config, "MAP_TILE_DIR", tmp_path)
    monkeypatch.setattr(tilecache, "TILE_FETCH_WAIT", 0.05)
    monkeypatch.setattr(tilecache, "is_online", lambda block=True: True)

    def stalled(*_a, **_k):
        time.sleep(3)
        return None

    monkeypatch.setattr(tilecache, "fetch_tile", stalled)
    started = time.perf_counter()
    response = client.get("/api/map/tiles/11/1801/901.png")
    assert time.perf_counter() - started < 1.0
    assert response.status_code in (200, 404)


def test_estimate_can_include_label_overlays():
    from darksec import tilecache

    base = tilecache.estimate_tiles(39.70, -105.01, 39.71, -105.00, 12, 12, "esri_imagery")
    with_labels = tilecache.estimate_tiles(39.70, -105.01, 39.71, -105.00, 12, 12,
                                           "esri_imagery", include_labels=True)
    assert with_labels["total"] == base["total"] * 3
    assert set(with_labels["sources"]) == {
        "esri_imagery", "esri_labels_places", "esri_labels_roads"}
    assert with_labels["include_labels"] is True


def test_download_job_fetches_label_overlays(monkeypatch, tmp_path):
    from darksec import config, tilecache

    monkeypatch.setattr(config, "MAP_TILE_DIR", tmp_path)
    monkeypatch.setattr(tilecache, "is_online", lambda **_: True)
    seen = []

    def fake_fetch(z, x, y, source="esri_imagery"):
        seen.append((z, x, y, source))
        return b""

    monkeypatch.setattr(tilecache, "fetch_tile", fake_fetch)
    job = {
        "id": "test", "state": "running", "source": "esri_imagery",
        "sources": ["esri_imagery", "esri_labels_places", "esri_labels_roads"],
        "bbox": [39.70, -105.00, 39.705, -104.995], "zoom_range": [12, 12],
        "total": 0, "completed": 0, "downloaded": 0, "already_cached": 0,
        "failed": 0, "bytes_added": 0, "blocked": None, "error": None,
        "cancel": False, "current": None, "log": [], "started": 0,
        "finished": None, "label": "test",
    }
    tilecache._run_job(job)
    assert {src for _, _, _, src in seen} == {
        "esri_imagery", "esri_labels_places", "esri_labels_roads"}
    assert job["state"] == "done"
    assert job["total"] == len(seen)


def test_pack_limit_allows_a_25km_radius_with_labels():
    """A 25 km / z16 pack with labels is ~70k tiles: the old 40k cap refused it."""
    from darksec import tilecache

    # Same bbox the map builds for a 25 km radius at 51.5 N.
    est = tilecache.estimate_tiles(51.274, -0.481, 51.726, 0.241, 0, 16,
                                   "esri_imagery", include_labels=True)
    assert est["total"] > 40000
    assert est["limit"] == tilecache.MAX_DOWNLOAD_TILES
    assert est["over_limit"] is False


def test_pack_limit_still_refuses_a_continent_scale_job():
    from darksec import tilecache

    est = tilecache.estimate_tiles(-60, -120, 60, 120, 0, 12, "esri_imagery")
    assert est["total"] > tilecache.MAX_DOWNLOAD_TILES
    assert est["over_limit"] is True


def test_cache_stats_nowait_counts_in_background(monkeypatch, tmp_path):
    from darksec import config, tilecache

    monkeypatch.setattr(config, "MAP_TILE_DIR", tmp_path)
    tilecache._invalidate_stats()
    img = tmp_path / "cache" / "esri_imagery" / "10" / "3" / "4.png"
    img.parent.mkdir(parents=True)
    img.write_bytes(b"\x89PNG\r\n\x1a\n" + b"z" * 64)

    first = tilecache.cache_stats(wait=False)
    assert first.get("pending") is True
    assert first["tile_count"] == 0
    assert first.get("has_tiles") is True
    assert "progress" in first

    deadline = time.monotonic() + 5
    stats = first
    while time.monotonic() < deadline:
        stats = tilecache.cache_stats(wait=False)
        if not stats.get("pending"):
            break
        time.sleep(0.02)
    assert not stats.get("pending")
    assert stats["tile_count"] == 1
    assert stats["total_bytes"] > 0

    tilecache._invalidate_stats()


def test_cache_stats_reports_disk_bytes_and_unknown_dirs(monkeypatch, tmp_path):
    from darksec import config, tilecache

    monkeypatch.setattr(config, "MAP_TILE_DIR", tmp_path)
    tilecache._invalidate_stats()

    cache = tmp_path / "cache"
    known = cache / "esri_imagery" / "10" / "512" / "384.png"
    known.parent.mkdir(parents=True)
    known.write_bytes(b"\x89PNG\r\n\x1a\n" + b"x" * 256)
    unknown = cache / "custom_legacy" / "5" / "1" / "2.jpg"
    unknown.parent.mkdir(parents=True)
    unknown.write_bytes(b"\xff\xd8\xff" + b"y" * 128)

    stats = tilecache.cache_stats()
    assert stats["tile_count"] == 2
    assert stats["total_bytes"] > 0
    assert stats["disk_bytes"] >= stats["total_bytes"]
    assert stats["disk_mb"] >= 0
    sources = {s["source"]: s for s in stats["sources"]}
    assert "esri_imagery" in sources
    assert "custom_legacy" in sources
    assert sources["custom_legacy"]["tile_count"] == 1
    assert sources["custom_legacy"]["disk_bytes"] >= sources["custom_legacy"]["total_bytes"]

    tilecache._invalidate_stats()


def _wait_job(job_id, timeout=8.0):
    deadline = time.time() + timeout
    state = None
    while time.time() < deadline:
        state = tilecache_job(job_id)
        if state and state["state"] != "running":
            return state
        time.sleep(0.02)
    return state


def tilecache_job(job_id):
    from darksec import tilecache

    return tilecache.job_status(job_id)


def test_download_job_pauses_while_source_cools_down(tmp_path, monkeypatch):
    """A 60 s provider cooldown must hold the pack, not burn the remaining tiles."""
    from darksec import config, tilecache

    monkeypatch.setattr(config, "MAP_TILE_DIR", tmp_path)
    monkeypatch.setattr(tilecache, "tiles_in_bbox", lambda *a, **k: [
        {"z": 10, "x": 1 + i, "y": 1, "cached": False} for i in range(5)
    ])
    monkeypatch.setattr(tilecache, "JOB_PAUSE_POLL", 0.02)
    calls = []

    def fetch(*_a, **_k):
        calls.append(1)
        return b"\x00" * 200

    monkeypatch.setattr(tilecache, "fetch_tile", fetch)
    tilecache._mark_source_failure("esri_imagery", OSError("boom"))
    job = tilecache.start_download(39.0, -99.0, 40.0, -98.0, 10, 10, "esri_imagery")
    try:
        deadline = time.time() + 3
        state = tilecache.job_status(job["id"])
        while time.time() < deadline and not state.get("paused"):
            time.sleep(0.01)
            state = tilecache.job_status(job["id"])
        assert state["state"] == "running"
        assert state["paused"] is True
        assert state["pause_kind"] == "source"
        assert state["failed"] == 0      # paused tiles are not failures
        assert state["downloaded"] == 0
        assert calls == []               # the provider was not contacted at all

        tilecache._clear_source_failure("esri_imagery")
        state = _wait_job(job["id"])
        assert state["state"] == "done"
        assert state["downloaded"] == 5
        assert state["paused"] is False
    finally:
        tilecache._clear_source_failure("esri_imagery")
        tilecache.cancel_download(job["id"])


def test_download_job_can_be_paused_and_resumed(tmp_path, monkeypatch):
    from darksec import config, tilecache

    monkeypatch.setattr(config, "MAP_TILE_DIR", tmp_path)
    monkeypatch.setattr(tilecache, "tiles_in_bbox", lambda *a, **k: [
        {"z": 10, "x": 1 + i, "y": 1, "cached": False} for i in range(200)
    ])
    monkeypatch.setattr(tilecache, "JOB_PAUSE_POLL", 0.02)

    def fetch(*_a, **_k):
        time.sleep(0.005)
        return b"\x00" * 200

    monkeypatch.setattr(tilecache, "fetch_tile", fetch)
    job = tilecache.start_download(39.0, -99.0, 40.0, -98.0, 10, 10, "esri_imagery")
    try:
        tilecache.pause_download(job["id"])
        deadline = time.time() + 3
        state = tilecache.job_status(job["id"])
        while time.time() < deadline and not state.get("paused"):
            time.sleep(0.01)
            state = tilecache.job_status(job["id"])
        assert state["paused"] is True and state["pause_kind"] == "operator"
        held = state["completed"]
        time.sleep(0.15)
        assert tilecache.job_status(job["id"])["completed"] == held

        tilecache.resume_download(job["id"])
        state = _wait_job(job["id"])
        assert state["state"] == "done"
        assert state["downloaded"] == 200
    finally:
        tilecache.cancel_download(job["id"])


def test_transient_provider_block_is_retried_in_place(tmp_path, monkeypatch):
    from darksec import config, tilecache

    monkeypatch.setattr(config, "MAP_TILE_DIR", tmp_path)
    monkeypatch.setattr(tilecache, "tiles_in_bbox", lambda *a, **k: [
        {"z": 10, "x": 1, "y": 1, "cached": False}
    ])
    attempts = {"n": 0}

    def fetch(*_a, **_k):
        attempts["n"] += 1
        if attempts["n"] == 1:
            raise tilecache.TileBlocked("HTTP 403 from esri_imagery")
        return b"\x00" * 200

    monkeypatch.setattr(tilecache, "fetch_tile", fetch)
    job = tilecache.start_download(39.0, -99.0, 40.0, -98.0, 10, 10, "esri_imagery")
    try:
        state = _wait_job(job["id"])
        # One provider refusal must not throw away a long pack; the same tile
        # is retried after the block clears.
        assert state["state"] == "done"
        assert attempts["n"] >= 2
        assert state["downloaded"] == 1
        assert state["failed"] == 0
        assert any(item["id"] == job["id"] for item in tilecache.list_jobs())
    finally:
        tilecache.cancel_download(job["id"])
        tilecache.dismiss_job(job["id"])


def test_download_history_survives_restart(tmp_path, monkeypatch):
    from darksec import config, tilecache
    from darksec.db import Database

    monkeypatch.setattr(config, "MAP_TILE_DIR", tmp_path)
    monkeypatch.setattr(tilecache, "tiles_in_bbox", lambda *a, **k: [])
    job = tilecache.start_download(39.0, -99.0, 40.0, -98.0, 10, 10, "esri_imagery")
    try:
        state = _wait_job(job["id"])
        assert state["state"] == "done"
        tilecache._persist_job(tilecache.job_status(job["id"]), force=True)

        # Simulate an app restart: the in-memory table is gone.
        with tilecache._jobs_lock:
            tilecache._jobs.clear()
        tilecache._jobs_loaded = False
        found = next((j for j in tilecache.list_jobs() if j["id"] == job["id"]), None)
        assert found is not None and found["state"] == "done"

        # A pack that was mid-download when the app died comes back paused.
        d = Database(config.DB_PATH)
        try:
            d.execute("UPDATE tile_jobs SET state='running' WHERE id=?", (job["id"],))
        finally:
            d.close()
        with tilecache._jobs_lock:
            tilecache._jobs.pop(job["id"], None)
        tilecache._jobs_loaded = False
        found = next((j for j in tilecache.list_jobs() if j["id"] == job["id"]), None)
        assert found is not None
        assert found["state"] == "paused"
        assert "restart" in (found["pause_reason"] or "").lower()

        assert tilecache.dismiss_job("missing-job") is False
    finally:
        tilecache.cancel_download(job["id"])
        tilecache.dismiss_job(job["id"])


def test_finished_jobs_can_be_dismissed_and_cleared(tmp_path, monkeypatch):
    from darksec import config, tilecache

    monkeypatch.setattr(config, "MAP_TILE_DIR", tmp_path)
    monkeypatch.setattr(tilecache, "tiles_in_bbox", lambda *a, **k: [])

    first = tilecache.start_download(39.0, -99.0, 40.0, -98.0, 10, 10, "esri_imagery")
    second = tilecache.start_download(39.0, -99.0, 40.0, -98.0, 10, 10, "esri_imagery")
    _wait_job(first["id"])
    _wait_job(second["id"])

    assert tilecache.dismiss_job(first["id"]) is True
    assert tilecache.job_status(first["id"]) is None
    assert tilecache.clear_finished_jobs() >= 1
    assert tilecache.job_status(second["id"]) is None
    assert tilecache.dismiss_job("not-a-job") is False


def test_prune_cache_above_zoom_keeps_regional_tiles(tmp_path, monkeypatch):
    import pytest

    from darksec import config, tilecache

    monkeypatch.setattr(config, "MAP_TILE_DIR", tmp_path)
    deep = tilecache.tile_path(16, 3, 4, "esri_imagery")
    deep.parent.mkdir(parents=True, exist_ok=True)
    deep.write_bytes(JPEG)
    shallow = tilecache.tile_path(10, 1, 2, "esri_imagery")
    shallow.parent.mkdir(parents=True, exist_ok=True)
    shallow.write_bytes(JPEG)
    other = tilecache.tile_path(16, 5, 6, "usgs_topo")
    other.parent.mkdir(parents=True, exist_ok=True)
    other.write_bytes(JPEG)

    result = tilecache.prune_cache_above(12, "esri_imagery")
    assert result["removed"] == 1
    assert result["freed_bytes"] == len(JPEG)
    assert result["zoom"] == 12
    assert not deep.exists()
    assert shallow.exists()
    assert other.exists()                       # other sources are untouched
    assert not deep.parent.parent.exists()      # empty z16 tree is gone

    result = tilecache.prune_cache_above(15)    # every source
    assert result["removed"] == 1
    assert not other.exists()
    with pytest.raises(ValueError):
        tilecache.prune_cache_above(23)


def test_antimeridian_bbox_wraps_instead_of_failing():
    from darksec import tilecache

    # 179°E → 179°W is two columns at z4 (x=15 then x=0), not an empty job.
    tiles = tilecache.tiles_in_bbox(-17.0, 179.0, -16.0, -179.0, 4, 4, "esri_imagery")
    assert sorted({t["x"] for t in tiles}) == [0, 15]
    est = tilecache.estimate_tiles(-17.0, 179.0, -16.0, -179.0, 4, 4, "esri_imagery")
    assert est["total"] == len(tiles) == 2

    # A bbox ending exactly at 180° must stay inside the tile matrix.
    edge = tilecache.tiles_in_bbox(-17.0, 179.9, -16.0, 180.0, 4, 4, "esri_imagery")
    assert sorted({t["x"] for t in edge}) == [15]

    # Ordinary west-of-the-date-line spans still count correctly.
    west = tilecache.tiles_in_bbox(-17.0, -179.0, -16.0, -170.0, 6, 6, "esri_imagery")
    assert sorted({t["x"] for t in west}) == [0, 1]
    assert tilecache.estimate_tiles(-17.0, -179.0, -16.0, -170.0, 6, 6,
                                    "esri_imagery")["total"] == len(west)


def test_bulk_clear_and_verify_include_legacy_source_dirs(tmp_path, monkeypatch):
    from darksec import config, tilecache

    monkeypatch.setattr(config, "MAP_TILE_DIR", tmp_path)
    legacy = tilecache.cache_root() / "custom_legacy" / "5" / "1" / "2.jpg"
    legacy.parent.mkdir(parents=True, exist_ok=True)
    legacy.write_bytes(JPEG)
    bad = tilecache.cache_root() / "custom_legacy" / "5" / "1" / "3.jpg"
    bad.write_bytes(b"not an image")
    known = tilecache.tile_path(5, 1, 2, "esri_imagery")
    known.parent.mkdir(parents=True, exist_ok=True)
    known.write_bytes(JPEG)

    # "Verify all" must look at a legacy folder too, not just TILE_SOURCES.
    result = tilecache.verify_cache(fix=True)
    assert result["checked"] >= 2
    assert result["removed"] >= 1
    assert not bad.exists()

    # "Clear all" must remove it, otherwise the stats panel keeps counting it.
    out = tilecache.clear_cache()
    assert out["removed"] >= 2
    assert not legacy.exists()
    assert not known.exists()


def test_estimate_uses_source_specific_tile_sizes():
    from darksec import tilecache

    topo = tilecache.estimate_tiles(0.0, 0.0, 10.0, 10.0, 12, 12, "opentopomap")
    dark = tilecache.estimate_tiles(0.0, 0.0, 10.0, 10.0, 12, 12, "carto_dark")
    assert topo["total"] == dark["total"] > 4000  # approximate branch
    assert topo["est_bytes"] > dark["est_bytes"] * 4
    assert topo["est_mb"] == round(topo["est_bytes"] / (1024 * 1024), 1)
    assert topo["sources"]["opentopomap"]["est_kb"] == tilecache.ESTIMATED_TILE_KB["opentopomap"]


def test_download_job_pauses_when_the_cache_is_unavailable(tmp_path, monkeypatch):
    from darksec import config, tilecache

    monkeypatch.setattr(config, "MAP_TILE_DIR", tmp_path)
    monkeypatch.setattr(tilecache, "tiles_in_bbox", lambda *a, **k: [
        {"z": 10, "x": 1, "y": 1, "cached": False}])
    monkeypatch.setattr(tilecache, "JOB_PAUSE_POLL", 0.02)
    state = {"blocked": True, "calls": 0}

    def fetch(*_a, **_k):
        state["calls"] += 1
        if state["blocked"]:
            raise tilecache.TileCacheUnavailable("read-only", full=False)
        return b"\x00" * 200

    monkeypatch.setattr(tilecache, "fetch_tile", fetch)
    monkeypatch.setattr(tilecache, "_cache_blocked",
                        lambda: ("cache", "simulated") if state["blocked"] else (None, None))
    job = tilecache.start_download(39.0, -99.0, 40.0, -98.0, 10, 10, "esri_imagery")
    try:
        deadline = time.time() + 3
        st = tilecache.job_status(job["id"])
        while time.time() < deadline and st.get("pause_kind") != "cache":
            time.sleep(0.01)
            st = tilecache.job_status(job["id"])
        assert st["pause_kind"] == "cache"
        assert st["state"] == "running"
        assert st["failed"] == 0        # cache failures are not tile failures
        assert st["completed"] == 0     # cursor stays on the unwritable tile
        calls = state["calls"]
        time.sleep(0.15)
        assert state["calls"] == calls  # held, not retrying in a tight loop

        state["blocked"] = False
        st = _wait_job(job["id"])
        assert st["state"] == "done"
        assert st["downloaded"] == 1
        assert st["cache_hold"] is False
    finally:
        tilecache.cancel_download(job["id"])


def test_cache_stats_reports_zoom_breakdown_and_overhead(tmp_path, monkeypatch):
    from darksec import config, tilecache

    monkeypatch.setattr(config, "MAP_TILE_DIR", tmp_path)
    tilecache._invalidate_stats()
    for z in (5, 12):
        p = tilecache.tile_path(z, 1, 1, "esri_imagery")
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(JPEG)

    stats = tilecache.cache_stats()
    zs = {z["z"]: z for z in stats["zoom_breakdown"]}
    assert set(zs) == {5, 12}
    assert zs[5]["tile_count"] == 1 and zs[12]["tile_count"] == 1
    assert stats["overhead_bytes"] >= 0
    assert stats["overhead_pct"] >= 0
    src = next(s for s in stats["sources"] if s["source"] == "esri_imagery")
    assert {z["z"] for z in src["zooms"]} == {5, 12}
    tilecache._invalidate_stats()


def test_provider_403_marks_a_temporary_cooldown(monkeypatch):
    from darksec import tilecache

    class Response:
        status_code = 403
        headers = {}
        content = b""

    monkeypatch.setattr(tilecache.requests, "get", lambda *a, **k: Response())
    tilecache._clear_source_block("esri_imagery")
    try:
        try:
            tilecache.fetch_tile(5, 8, 12, "esri_imagery")
            assert False, "403 should raise TileBlocked"
        except tilecache.TileBlocked as exc:
            assert exc.source == "esri_imagery"
            assert exc.retry_after and exc.retry_after >= 10
        assert tilecache._source_in_cooldown("esri_imagery")
        assert "blocked" in (tilecache._source_cooldown_reason("esri_imagery") or "")
    finally:
        tilecache._clear_source_block("esri_imagery")


def test_source_health_exposes_temporary_block_to_the_map():
    from darksec import tilecache

    tilecache._clear_source_block("esri_imagery")
    try:
        tilecache._mark_source_blocked("esri_imagery", 30, "HTTP 403")
        health = tilecache.source_health("esri_imagery")
        assert 0 < health["blocked_seconds"] <= 30
        assert "blocked" in health["cooldown_reason"].lower()
        info = next(item for item in tilecache.sources_info(stats={}, wait=False)
                    if item["id"] == "esri_imagery")
        assert info["blocked_seconds"] > 0
        assert info["cooldown_seconds"] > 0
    finally:
        tilecache._clear_source_block("esri_imagery")
