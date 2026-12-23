from datetime import datetime
import json
import re
import threading
import time
import pytz
import requests

from backend.data.cache import get_city_cache
from backend.services.transit import _bearing_deg, _coord_at_shape_distance
from backend.utils.geo import fast_distance

INFOFER_MAP_URL = "https://bilete.infofer.ro/ro-RO/Trains/LoadMapPartial"
LIVE_REFRESH_INTERVAL_SEC = 30.0

# train_digits -> {"lat": float | None, "lon": float | None, "delay_min": int, "speed_kmh": float | None}
_live_rail_state: dict[str, dict] = {}
_last_poll_ts = 0.0
_poll_lock = threading.Lock()
_is_polling = False


def _extract_train_digits(label: str) -> str:
    m = re.search(r"(\d{2,5})", str(label or ""))
    return m.group(1) if m else ""


def _parse_infofer_payload(raw_text: str) -> dict[str, dict]:
    """Extracts live train coordinates and delays from Informatica Feroviara's LoadMapPartial response."""
    parsed: dict[str, dict] = {}

    # 1. Try direct JSON or embedded JSON array inside HTML script tags
    json_blobs = []
    stripped = raw_text.strip()
    if stripped.startswith(("{", "[")):
        json_blobs.append(stripped)
    else:
        for m in re.finditer(r"(\[\s*\{.*?\}\s*\])", raw_text, re.DOTALL):
            if any(k in m.group(1) for k in ("Lat", "lat", "NrTren", "TrainNumber", "Intarziere")):
                json_blobs.append(m.group(1))

    for blob in json_blobs:
        try:
            data = json.loads(blob)
            items = data if isinstance(data, list) else (data.get("trains") or data.get("Trains") or data.get("data") or [])
            if not isinstance(items, list):
                continue
            for item in items:
                if not isinstance(item, dict):
                    continue
                raw_num = (
                    item.get("NrTren")
                    or item.get("TrainNumber")
                    or item.get("trainNumber")
                    or item.get("numar")
                    or item.get("number")
                    or ""
                )
                digits = _extract_train_digits(str(raw_num))
                if not digits:
                    continue

                lat = item.get("Lat") or item.get("Latitude") or item.get("lat")
                lon = item.get("Lng") or item.get("Lon") or item.get("Longitude") or item.get("lon") or item.get("lng")
                delay = item.get("Intarziere") or item.get("Delay") or item.get("delay") or 0
                speed = item.get("Viteza") or item.get("Speed") or item.get("speed")

                try:
                    lat_f = float(lat) if lat is not None else None
                    lon_f = float(lon) if lon is not None else None
                    if lat_f is not None and lon_f is not None and not (43.5 <= lat_f <= 48.5 and 20.0 <= lon_f <= 30.0):
                        lat_f, lon_f = None, None
                except (ValueError, TypeError):
                    lat_f, lon_f = None, None

                try:
                    delay_i = max(0, int(float(delay)))
                except (ValueError, TypeError):
                    delay_i = 0

                parsed[digits] = {
                    "lat": lat_f,
                    "lon": lon_f,
                    "delay_min": delay_i,
                    "speed_kmh": float(speed) if speed is not None else None,
                }
        except Exception:
            continue

    return parsed


def _poll_infofer_worker():
    global _live_rail_state, _last_poll_ts, _is_polling
    try:
        resp = requests.get(
            INFOFER_MAP_URL,
            timeout=10,
            headers={
                "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) TransitAnalyzer/1.0",
                "X-Requested-With": "XMLHttpRequest",
            },
        )
        if resp.status_code == 200 and resp.text:
            records = _parse_infofer_payload(resp.text)
            if records:
                _live_rail_state = records
    except Exception:
        pass
    finally:
        with _poll_lock:
            _last_poll_ts = time.time()
            _is_polling = False


def _trigger_background_rail_poll():
    global _is_polling
    now = time.time()
    with _poll_lock:
        if _is_polling or (now - _last_poll_ts) < LIVE_REFRESH_INTERVAL_SEC:
            return
        _is_polling = True
    threading.Thread(target=_poll_infofer_worker, daemon=True).start()


def get_intercity_vehicles() -> list[dict]:
    """Returns active intercity trains (with live Infofer positions/delays when available) and coaches."""
    cache = get_city_cache("intercity")
    if not cache.config.graph_path.exists():
        return []

    if not cache.timetables.trips:
        return []

    _trigger_background_rail_poll()

    tz = pytz.timezone(cache.config.timezone)
    now_dt = datetime.now(tz)
    now_sec = now_dt.hour * 3600 + now_dt.minute * 60 + now_dt.second
    unix_now = int(time.time())

    vehicles: list[dict] = []
    seen_departures: set[tuple[str, int, int]] = set()

    for trip_id, stops_seq in cache.timetables.trips.items():
        trip_data = cache.network.trips.get(trip_id, {})
        route_id = trip_data.get("route_id", "")
        route_name = cache.network.route_names.get(route_id, route_id) or "Intercity"
        meta = cache.network.routes_by_name.get(route_name.upper(), {})
        route_type = int(meta.get("route_type") or 200)
        is_train = route_type == 2

        train_digits = _extract_train_digits(route_name) if is_train else ""
        live_info = _live_rail_state.get(train_digits) if train_digits else None
        delay_min = live_info["delay_min"] if live_info else 0
        effective_sec = now_sec - (delay_min * 60)

        first_dep = stops_seq[0]["dep_sec"]
        last_arr = stops_seq[-1]["arr_sec"]

        if last_arr > 86400 and effective_sec < 14400:
            effective_sec += 86400

        if not (first_dep <= effective_sec <= last_arr):
            continue

        direction_id = int(trip_data.get("direction_id") or 0)
        dedup_key = (route_name.upper(), direction_id, first_dep)
        if dedup_key in seen_departures:
            continue
        seen_departures.add(dedup_key)

        seg_idx = 0
        for i in range(len(stops_seq) - 1):
            if stops_seq[i]["arr_sec"] <= effective_sec <= stops_seq[i + 1]["arr_sec"]:
                seg_idx = i
                break

        s_curr = stops_seq[seg_idx]
        s_next = stops_seq[min(seg_idx + 1, len(stops_seq) - 1)]
        shape_id = trip_data.get("shape_id", "")
        shape_data = cache.network.shapes.get(shape_id)

        has_live_coords = bool(live_info and live_info.get("lat") is not None and live_info.get("lon") is not None)

        if has_live_coords:
            lat = live_info["lat"] # type: ignore
            lon = live_info["lon"] # type: ignore
            bearing = _bearing_deg(lat, lon, s_next["lat"], s_next["lon"])
            raw_kmh = live_info.get("speed_kmh") # type: ignore
            speed_m_s = (raw_kmh / 3.6) if raw_kmh is not None else 18.0
            active_stop_id = s_next["stop_id"]
            eta_next_ms = max(1000, (s_next["arr_sec"] - effective_sec) * 1000)
        elif effective_sec <= s_curr["dep_sec"]:
            lat, lon = s_curr["lat"], s_curr["lon"]
            bearing = _bearing_deg(s_curr["lat"], s_curr["lon"], s_next["lat"], s_next["lon"])
            speed_m_s = 0.0
            active_stop_id = s_curr["stop_id"]
            eta_next_ms = max(1000, (s_next["arr_sec"] - effective_sec) * 1000)
        else:
            travel_span = max(1, s_next["arr_sec"] - s_curr["dep_sec"])
            progress = max(0.0, min(1.0, (effective_sec - s_curr["dep_sec"]) / travel_span))
            active_stop_id = s_next["stop_id"]
            eta_next_ms = max(1000, (s_next["arr_sec"] - effective_sec) * 1000)

            if (
                shape_data
                and s_curr["dist_1d"] is not None
                and s_next["dist_1d"] is not None
                and s_next["dist_1d"] >= s_curr["dist_1d"]
            ):
                seg_meters = s_next["dist_1d"] - s_curr["dist_1d"]
                target_dist = s_curr["dist_1d"] + (seg_meters * progress)
                lat, lon, bearing = _coord_at_shape_distance(
                    shape_data["points"], shape_data["distances"], target_dist
                )
                speed_m_s = max(5.0, min(38.0, seg_meters / travel_span))
            else:
                lat = s_curr["lat"] + (s_next["lat"] - s_curr["lat"]) * progress
                lon = s_curr["lon"] + (s_next["lon"] - s_curr["lon"]) * progress
                bearing = _bearing_deg(s_curr["lat"], s_curr["lon"], s_next["lat"], s_next["lon"])
                seg_meters = fast_distance((s_curr["lat"], s_curr["lon"]), (s_next["lat"], s_next["lon"]))
                speed_m_s = max(5.0, min(38.0, seg_meters / travel_span))

        vehicles.append({
            "trip_id": trip_id,
            "vehicle_id": f"ic-{trip_id}",
            "vehicle_label": meta.get("long_name") or route_name,
            "raw_route_id": route_id,
            "route_name": route_name,
            "route_type": route_type,
            "shape_id": shape_id,
            "direction_id": direction_id,
            "lat": lat,
            "lon": lon,
            "speed_m_s": speed_m_s,
            "bearing": bearing,
            "stop_id": active_stop_id,
            "timestamp": unix_now,
            "time_to_next_stop_ms": eta_next_ms,
            "delay_minutes": delay_min,
            "is_simulated": not bool(live_info),
            "is_intercity": True,
        })

    return vehicles