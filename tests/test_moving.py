"""Moving-target support: satellites need a ground velocity for animation."""
from __future__ import annotations

import json

TLE = {
    "norad": 25544,
    "name": "ISS (ZARYA)",
    "line1": "1 25544U 98067A   26322.30200954  .00012483  00000+0  23055-3 0  9993",
    "line2": "2 25544  51.6316 257.4339 0007387  38.9132 321.2387 15.49454822595647",
}


def test_satellite_snapshot_has_ground_velocity(tmp_path):
    from darksec import intel
    from darksec.db import Database

    db = Database(str(tmp_path / "sat.db"))
    db.execute("UPDATE feeds SET payload=? WHERE id='celestrak_tle'",
               (json.dumps({"items": [TLE]}),))
    items = intel.live_satellites(db, 39.8, -98.5, limit=5, visible_only=False)
    assert items, "expected the ISS to propagate"
    sat = items[0]
    assert sat["norad"] == 25544
    assert -85 <= sat["lat"] <= 85 and -180 <= sat["lon"] <= 180
    assert 20_000 <= sat["speed_kmh"] <= 30_000
    assert 0 <= sat["heading_deg"] < 360


def test_moving_endpoint_shape(client):
    out = client.get("/api/map/moving").json()
    assert "generated_at" in out
    assert isinstance(out["aircraft"], list)
    assert isinstance(out["satellites"], list)


def test_map_endpoints_include_adsb_spotted_aircraft(client, monkeypatch):
    """Aircraft seen by the local receiver must surface on the map.

    dump1090 reports feet, knots and a track; the map layer needs metres,
    km/h and a heading. The receiver is forced idle so the saved spot table is
    the source, mirroring a stopped receiver.
    """
    from darksec import sdr
    from darksec.db import Database, utcnow

    monkeypatch.setattr(sdr, "_adsb_feed", lambda port=None: None)
    stamp = utcnow()
    hexid = "A0C0DE"

    def insert():
        db = Database()
        try:
            db.execute("DELETE FROM adsb_spotted WHERE hex=?", (hexid,))
            db.execute(
                "INSERT INTO adsb_spotted(hex,flight,first_seen,last_seen,alt_baro,"
                "gs,track,lat,lon,messages) VALUES(?,?,?,?,?,?,?,?,?,?)",
                (hexid, "TEST123", stamp, stamp, 35000, 450, 90, 39.5, -98.2, 5),
            )
        finally:
            db.close()

    def clear():
        db = Database()
        try:
            db.execute("DELETE FROM adsb_spotted WHERE hex=?", (hexid,))
        finally:
            db.close()

    insert()
    try:
        out = client.get("/api/map/moving").json()
        ac = next(a for a in out["aircraft"] if a.get("hex") == hexid)
        assert ac["callsign"] == "TEST123"
        assert ac["source"].startswith("ADS-B")
        assert ac["lat"] == 39.5 and ac["lon"] == -98.2
        assert abs(ac["alt_m"] - 35000 * 0.3048) < 0.5
        assert abs(ac["speed_kmh"] - 450 * 1.852) < 0.5
        assert ac["heading_deg"] == 90.0

        listing = client.get("/api/intel/aircraft").json()
        assert any(a.get("hex") == hexid for a in listing["items"])

        intel = client.get("/api/map/intel").json()
        assert any(a.get("hex") == hexid for a in intel["aircraft"])
    finally:
        clear()
