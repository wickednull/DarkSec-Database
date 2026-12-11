"""Local system status, hardware detection and operational readiness.

These functions are pure read-only views over the local machine, the database
and the cached feed/intel layers. They are kept out of the FastAPI factory so
they can be tested and reused without starting the server.
"""
from __future__ import annotations

import math
import os
import socket
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import psutil

from . import config, defcon, feeds, intel, sdr, sitrep
from .db import Database, utcnow




def local_weather_snapshot(db: Database) -> dict | None:
    """Cached Open-Meteo conditions for the operator's configured position."""
    try:
        rows = feeds.list_feeds(db, item_limit=8)
        row = next((f for f in rows if f.get("id") == "open_meteo_weather"), None)
    except Exception:
        return None
    if not row:
        return None
    items = row.get("items") or []
    if not items:
        return None
    w = items[0]
    s = db.all_settings()
    try:
        lat = float(s.get("lat"))
        lon = float(s.get("lon"))
    except (TypeError, ValueError):
        lat = lon = None
    wlat, wlon = w.get("lat"), w.get("lon")
    location_mismatch = False
    distance_km = None
    try:
        if lat is not None and lon is not None and wlat is not None and wlon is not None:
            rlat1, rlon1 = math.radians(lat), math.radians(lon)
            rlat2, rlon2 = math.radians(float(wlat)), math.radians(float(wlon))
            a = (math.sin((rlat2 - rlat1) / 2) ** 2
                 + math.cos(rlat1) * math.cos(rlat2) * math.sin((rlon2 - rlon1) / 2) ** 2)
            distance_km = 6371 * 2 * math.asin(math.sqrt(a))
            location_mismatch = distance_km > 25
    except (TypeError, ValueError):
        pass
    return {
        "status": row.get("status"),
        "age_seconds": row.get("age_seconds"),
        "data_age_seconds": row.get("data_age_seconds"),
        "time": w.get("time"),
        "temp_c": w.get("temperature_c"),
        "apparent_c": w.get("apparent_c"),
        "condition": w.get("condition"),
        "wind_kmh": w.get("wind_kmh"),
        "gust_kmh": w.get("gust_kmh"),
        "precip_mm": w.get("precip_mm"),
        "humidity_pct": w.get("humidity_pct"),
        "pressure_hpa": w.get("pressure_hpa"),
        "forecast": (w.get("forecast") or [])[:3],
        "lat": wlat,
        "lon": wlon,
        "location_mismatch": location_mismatch,
        "distance_km": distance_km,
        "source": "Open-Meteo",
    }


# --------------------------------------------------------------------------
# Hardware cache
# --------------------------------------------------------------------------

_hw_cache: dict[str, Any] = {"ts": 0.0, "data": None}


def hardware(force: bool = False) -> dict:
    now = time.time()
    if not force and _hw_cache["data"] and now - _hw_cache["ts"] < 60:
        return _hw_cache["data"]
    data = sdr.detect(force=force)
    _hw_cache.update(ts=now, data=data)
    return data


def system_info() -> dict:
    vm = psutil.virtual_memory()
    du = psutil.disk_usage(str(config.DATA_DIR))
    try:
        battery = psutil.sensors_battery()
    except Exception:
        battery = None
    try:
        boot = datetime.fromtimestamp(psutil.boot_time(), tz=timezone.utc).isoformat()
    except Exception:
        boot = None
    return {
        "hostname": socket.gethostname(),
        "platform": sys.platform,
        "python": sys.version.split()[0],
        "cpu_count": psutil.cpu_count(logical=True),
        "load_1m": round(os.getloadavg()[0], 2) if hasattr(os, "getloadavg") else None,
        "memory_total": vm.total,
        "memory_used": vm.used,
        "memory_pct": vm.percent,
        "disk_total": du.total,
        "disk_used": du.used,
        "disk_free": du.free,
        "disk_pct": round(du.used / du.total * 100, 1) if du.total else None,
        "battery_pct": round(battery.percent, 1) if battery else None,
        "battery_plugged": battery.power_plugged if battery else None,
        "boot_time": boot,
        "uptime_s": int(time.time() - psutil.boot_time()) if boot else None,
        "data_dir": str(config.DATA_DIR),
        "db_bytes": config.DB_PATH.stat().st_size if config.DB_PATH.exists() else 0,
        "recordings_bytes": sum(p.stat().st_size for p in Path(config.RECORDING_DIR).glob("*") if p.is_file()),
    }


# --------------------------------------------------------------------------
# SITREP
# --------------------------------------------------------------------------

def readiness(db: Database, include_defcon: bool = True) -> dict:
    """Automated operational readiness derived from local state and cached intel.

    Readiness is scored as 100 minus capped operational risk across:
      THREATS      - open incidents + location-weighted cached threat signals
      SUSTAINMENT - low/expiring supplies
      INTEL        - feed coverage and freshness (not event severity)
      POSITION     - fix validity for location-scoped decisions

    This is a transparent estimate, not a forecast.
    """
    s = db.all_settings()
    now = datetime.now(timezone.utc)
    try:
        lat = float(s.get("lat")) if s.get("lat") is not None else None
        lon = float(s.get("lon")) if s.get("lon") is not None else None
    except (TypeError, ValueError):
        lat = lon = None
    have_position = lat is not None and lon is not None and -90.0 <= lat <= 90.0 and -180.0 <= lon <= 180.0

    incidents = [dict(r) for r in db.query("SELECT * FROM incidents WHERE resolved=0")]
    crit_inc = [i for i in incidents if str(i.get("severity") or "").upper() in ("CRITICAL", "SEVERE", "EXTREME")]
    warn_inc = [i for i in incidents if str(i.get("severity") or "").upper() in ("WARNING", "ALERT")]

    local_threat = {}
    crit_events: list[dict] = []
    try:
        if have_position:
            local_threat = intel.threat_index(db, lat=lat, lon=lon)
            crit_events = [e for e in (local_threat.get("top_events") or [])
                           if str(e.get("severity") or "").upper() in ("CRITICAL", "SEVERE", "EXTREME")
                           and (e.get("distance_km") is None or float(e.get("distance_km") or 9999) <= 150)]
        else:
            local_threat = intel.threat_index(db)
    except Exception:
        local_threat = {}
        crit_events = []
        if have_position:
            try:
                crit_events = [e for e in sitrep.events_near(db, lat, lon, radius_km=100.0, limit=50)
                               if str(e.get("severity") or "").upper() in ("CRITICAL", "SEVERE", "EXTREME")]
            except Exception:
                crit_events = []

    try:
        feed_summary = feeds.summary(db)
        critical_intel_count = int(feed_summary.get("critical_count") or 0)
    except Exception:
        feed_summary = {"feeds": []}
        critical_intel_count = 0
    feed_rows = [f for f in (feed_summary.get("feeds") or [])
                 if f.get("kind") not in ("opensky", "celestrak")]
    stale_feeds = sum(1 for f in feed_rows if f.get("status") == "STALE")
    cached_feeds = sum(1 for f in feed_rows if f.get("status") in ("OK", "STALE"))
    feed_coverage = (cached_feeds / len(feed_rows)) if feed_rows else 1.0

    # DEFCON: advisory OSINT alert level published by defconlevel.com.
    # Callers that must avoid network I/O (assistant tools) can skip it.
    defcon_data = {}
    if include_defcon:
        try:
            defcon_data = defcon.fetch() or {}
        except Exception:
            defcon_data = {}

    # Count critical cached events within the operator-configured radius so
    # distant global headlines do not inflate the dashboard alert strip.
    try:
        critical_radius_km = float(s.get("critical_radius_km") or 2000)
    except (TypeError, ValueError):
        critical_radius_km = 2000.0
    critical_radius_km = max(100.0, min(10000.0, critical_radius_km))
    nearby_critical = 0
    try:
        if have_position:
            latf, lonf = float(lat), float(lon)
            import math
            for ev in intel.live_events(db, limit=250):
                sev = str(ev.get("severity") or "INFO").upper()
                if sev not in ("CRITICAL", "SEVERE", "EXTREME"):
                    continue
                if ev.get("lat") is None or ev.get("lon") is None:
                    continue
                rlat1, rlon1 = math.radians(latf), math.radians(lonf)
                rlat2, rlon2 = math.radians(float(ev["lat"])), math.radians(float(ev["lon"]))
                dlat = rlat2 - rlat1; dlon = rlon2 - rlon1
                a = math.sin(dlat/2)**2 + math.cos(rlat1)*math.cos(rlat2)*math.sin(dlon/2)**2
                dist = 6371*2*math.asin(math.sqrt(a))
                if dist <= critical_radius_km:
                    nearby_critical += 1
    except Exception:
        nearby_critical = 0

    low_stock = [dict(r) for r in db.query("SELECT * FROM inventory WHERE min_qty > 0 AND qty <= min_qty ORDER BY (qty-min_qty) LIMIT 20")]
    expiring: list[dict] = []
    for row in db.query("SELECT * FROM inventory ORDER BY name LIMIT 24"):
        it = dict(row)
        exp = it.get("expires")
        if not exp:
            continue
        try:
            t = datetime.fromisoformat(str(exp))
            if t.tzinfo is None:
                t = t.replace(tzinfo=timezone.utc)
            days = (t - now).days
            if 0 <= days <= 14:
                expiring.append(dict(it, _days=days))
        except Exception:
            continue

    source = str(s.get("position_source") or "unverified").lower()
    fix_at = s.get("position_fix_at") or s.get("position_updated_at")
    accepted_at = s.get("position_accepted_at")
    age_seconds = None
    basis = None
    for value in (fix_at, accepted_at):
        if not value:
            continue
        try:
            dt = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            if basis is None or dt > basis:
                basis = dt
        except (TypeError, ValueError):
            continue
    if basis is not None:
        age_seconds = max(0, int((now - basis).total_seconds()))
    try:
        stale_hours = float(s.get("position_stale_hours") or 6)
    except (TypeError, ValueError):
        stale_hours = 6.0
    stale_hours = max(0.1, min(168.0, stale_hours))
    # A manual or geocoded coordinate is usable but not a verified fix; a live
    # GPS/phone fix is only trusted while it is reasonably fresh. An operator
    # acceptance resets the freshness clock without pretending it was a new fix.
    gps_stale = source in ("gpsd", "phone") and (
        age_seconds is None or age_seconds > stale_hours * 3600
    )
    if not have_position:
        position_risk = 8.0
    elif source == "unverified":
        position_risk = 4.0
    elif gps_stale:
        position_risk = 4.0
    elif source in ("manual", "geocoded"):
        position_risk = 2.0
    else:
        position_risk = 0.0

    # THREATS: combine operator incidents with location-weighted cached intel.
    local_threat_score = float(local_threat.get("score") or 0.0)
    local_crit = int(local_threat.get("local_critical_count") or 0)
    threat_from_intel = min(8.0, local_threat_score * 0.08) if local_threat.get("events_scoped") else min(4.0, local_threat_score * 0.04)
    threat_risk = min(30.0, 18.0 * len(crit_inc) + 14.0 * local_crit + 8.0 * len(crit_events[:3]) + threat_from_intel)
    threat_risk += min(10.0, 5.0 * len(warn_inc))
    # If the weighted index could not scope any events, keep a small fallback
    # signal for cached critical feed items. When the index did scope them they
    # are already counted above, so this avoids double-counting the same event.
    if not local_threat.get("events_scoped"):
        threat_risk += min(6.0, 1.5 * min(4, critical_intel_count))
    threat_risk = min(35.0, threat_risk)

    # DEFCON advisory signal: lower numbers mean higher readiness. DEFCON 5
    # is nominal; 1-3 add progressively more threat risk.
    defcon_level = defcon_data.get("level")
    if isinstance(defcon_level, int):
        if defcon_level <= 1:
            threat_risk = min(35.0, threat_risk + 25.0)
        elif defcon_level == 2:
            threat_risk = min(35.0, threat_risk + 16.0)
        elif defcon_level == 3:
            threat_risk = min(35.0, threat_risk + 7.0)
        elif defcon_level == 4:
            threat_risk = min(35.0, threat_risk + 3.0)

    supply_risk = min(25.0, 7.0 * len(low_stock) + 4.0 * len(expiring))
    # INTEL measures coverage and freshness, not event severity. Critical
    # events are a THREATS concern; counting them here double-penalised the
    # operator for the same cached headline.
    intel_risk = min(15.0, 4.0 * (1.0 - feed_coverage) + 0.5 * min(5, stale_feeds))
    if feed_rows and cached_feeds == 0:
        intel_risk = max(intel_risk, 3.0)
    if local_threat.get("factors", {}).get("position_used") is False and have_position is False:
        intel_risk = min(15.0, intel_risk + 2.0)

    # Normalize the four categories onto a 100-point risk envelope.
    threat_risk = min(40.0, threat_risk * (40.0 / 35.0))
    supply_risk = min(30.0, supply_risk * (30.0 / 25.0))
    intel_risk = min(15.0, intel_risk)
    position_risk = min(15.0, position_risk)
    total_risk = threat_risk + supply_risk + intel_risk + position_risk
    score = round(max(0.0, min(100.0, 100.0 - total_risk)), 0)
    band = "NOMINAL" if score >= 80 else "DEGRADED" if score >= 60 else "ELEVATED" if score >= 40 else "CRITICAL"

    categories = [
        {"category": "THREATS", "weight": 40.0, "risk": round(threat_risk, 1), "score": round(max(0.0, 100.0 - threat_risk * (100.0 / 40.0)), 1), "source": "automated"},
        {"category": "SUSTAINMENT", "weight": 30.0, "risk": round(supply_risk, 1), "score": round(max(0.0, 100.0 - supply_risk * (100.0 / 30.0)), 1), "source": "automated"},
        {"category": "INTEL", "weight": 15.0, "risk": round(intel_risk, 1), "score": round(max(0.0, 100.0 - intel_risk * (100.0 / 15.0)), 1), "source": "automated"},
        {"category": "POSITION", "weight": 15.0, "risk": round(position_risk, 1), "score": round(max(0.0, 100.0 - position_risk * (100.0 / 15.0)), 1), "source": "automated"},
    ]
    categories = sorted(categories, key=lambda c: c["score"])

    signals: list[dict] = []
    for i in crit_inc[:3]:
        signals.append({"category": "THREATS", "text": f"Open critical incident: {i.get('title')} ({i.get('ts')})"})
    if local_threat.get("events_scoped"):
        if local_crit:
            signals.append({"category": "THREATS", "text": f"{local_crit} critical cached event(s) near position (weighted threat {int(local_threat_score)}/100)"})
        elif local_threat_score >= 45 and (local_crit or crit_events):
            signals.append({"category": "THREATS", "text": f"Location-weighted cached threat elevated ({int(local_threat_score)}/100, {local_threat.get('band')})"})
    for e in crit_events[:3]:
        d = e.get("distance_km")
        dtxt = f" - {d} km away" if d is not None else ""
        signals.append({"category": "THREATS", "text": f"Critical nearby intel: {e.get('title')}{dtxt}"})
    for it in low_stock[:5]:
        signals.append({"category": "SUSTAINMENT", "text": f"Low stock: {it.get('name')} {it.get('qty')}/{it.get('min_qty')}"})
    for it in expiring[:3]:
        signals.append({"category": "SUSTAINMENT", "text": f"Supply expiring soon: {it.get('name')} in {it.get('_days')} days"})
    if critical_intel_count and not local_threat.get("events_scoped"):
        signals.append({"category": "THREATS",
                        "text": f"{critical_intel_count} critical cached feed item(s); confirm with official sources"})
    if stale_feeds >= 8:
        signals.append({"category": "INTEL", "text": f"{stale_feeds} intel feeds are stale; refresh when safe/networked"})
    if feed_rows and feed_coverage < 0.5:
        signals.append({"category": "INTEL",
                        "text": f"Only {cached_feeds}/{len(feed_rows)} intel feeds cached; run SYNC NOW when networked"})
    if isinstance(defcon_level, int) and defcon_level <= 3:
        detail = defcon_data.get("driver") or defcon_data.get("readiness") or ""
        codename = defcon_data.get("codename") or ""
        label = f"DEFCON {defcon_level}" + (f" ({codename})" if codename else "")
        signals.append({"category": "THREATS",
                        "text": f"{label}{': ' + detail if detail else ''} (OSINT estimate, defconlevel.com)"})
    if not have_position:
        signals.append({"category": "POSITION", "text": "No position set; location-scoped threat and map results are unavailable"})
    elif source == "unverified":
        signals.append({"category": "POSITION",
                        "text": "Position source is unverified; location-scoped results may be inaccurate"})
    elif gps_stale:
        signals.append({"category": "POSITION",
                        "text": f"{source} fix is stale; re-acquire before relying on location-scoped results"})
    elif source in ("manual", "geocoded"):
        signals.append({"category": "POSITION",
                        "text": f"Position is {source} (no GPS accuracy guarantee); verify against terrain and a paper map"})

    return {
        "score": int(score),
        "band": band,
        "source": "automated",
        "signals": signals,
        "categories": categories,
        "threat": {"score": int(local_threat_score), "band": local_threat.get("band"), "events_scoped": bool(local_threat.get("events_scoped"))},
        "defcon": {
            "level": defcon_level,
            "codename": defcon_data.get("codename", ""),
            "readiness": defcon_data.get("readiness", ""),
            "driver": defcon_data.get("driver", ""),
            "updated": defcon_data.get("updated"),
            "changed": defcon_data.get("changed", ""),
            "commands_raised": defcon_data.get("commands_raised"),
            "commands_total": defcon_data.get("commands_total"),
            "fetched_at": defcon_data.get("fetched_at"),
            "cache_age_s": defcon_data.get("cache_age_s"),
            "stale": bool(defcon_data.get("stale")),
            "error": defcon_data.get("error"),
        },
        "nearby_critical_count": nearby_critical,
        "critical_radius_km": int(round(critical_radius_km)),
        "updated": utcnow(),
    }
