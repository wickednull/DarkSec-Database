"""Phone GPS bridge auto-accept callback (no HTTPS listener needed)."""
from __future__ import annotations

import time

from darksec import phonegps


def test_receive_invokes_fix_callback_and_marks_accepted():
    bridge = phonegps.PhoneGpsBridge()
    seen = []
    bridge.set_fix_callback(lambda fix: seen.append(fix) or True)
    now = time.time()
    bridge._session = {
        "token": "tok", "id": "session", "url": "https://192.0.2.1/",
        "expires_epoch": now + 60,
        "expires_at": "2026-12-07T19:00:00+00:00",
    }
    bridge._touch_locked = lambda: None
    bridge._last_receive = 0.0
    fix = bridge.receive("tok", {
        "lat": 39.7, "lon": -105.0, "accuracy_m": 8.0,
        "timestamp_ms": int(now * 1000),
    })
    assert seen and seen[0]["lat"] == 39.7
    assert fix["accepted"] is True
    assert fix.get("accepted_at")
    status = bridge.status()
    assert status["latest_fix"]["accepted"] is True

    # A failing callback must not break the phone update or claim acceptance.
    bridge._last_receive = 0.0
    bridge.set_fix_callback(lambda fix: (_ for _ in ()).throw(RuntimeError("db down")))
    again = bridge.receive("tok", {
        "lat": 39.8, "lon": -105.1, "accuracy_m": 9.0,
        "timestamp_ms": int(now * 1000),
    })
    assert again["accepted"] is False


def test_rapid_fix_is_coalesced_instead_of_rejected():
    bridge = phonegps.PhoneGpsBridge()
    now = time.time()
    bridge._session = {
        "token": "tok", "id": "session", "url": "https://192.0.2.1/",
        "expires_epoch": now + 60,
        "expires_at": "2026-12-07T19:00:00+00:00",
    }
    bridge._touch_locked = lambda: None
    bridge._last_receive = now
    bridge._latest_fix = {
        "lat": 1.0, "lon": 2.0, "accuracy_m": 5.0,
        "received_at": "2026-12-07T18:59:59+00:00", "received_epoch": now,
        "accepted": True,
    }
    calls = []
    bridge.set_fix_callback(lambda fix: calls.append(fix) or True)
    out = bridge.receive("tok", {
        "lat": 39.7, "lon": -105.0, "accuracy_m": 8.0,
        "timestamp_ms": int(now * 1000),
    })
    assert out["lat"] == 1.0          # previous fix returned as success
    assert calls == []                # no duplicate accept/write
