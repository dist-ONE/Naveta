import bisect
from datetime import datetime
import math
import re
import sqlite3
import time
import pytz
import requests
from google.transit import gtfs_realtime_pb2

from backend.core.config import DEFAULT_CITY
from backend.data.cache import CityCache, get_city_cache
from backend.data.gtfs import normalize_frequency_stops
from backend.utils.geo import fast_distance, get_1d_route_position, infer_actual_direction


def _bearing_deg(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    if abs(lat1 - lat2) < 1e-7 and abs(lon1 - lon2) < 1e-7:
        return 0.0
    phi1, phi2 = math.radians(lat1), math.radians(lat2)
    dlon = math.radians(lon2 - lon1)
    y = math.sin(dlon) * math.cos(phi2)
    x = math.cos(phi1) * math.sin(phi2) - math.sin(phi1) * math.cos(phi2) * math.cos(dlon)
    return (math.degrees(math.atan2(y, x)) + 360.0) % 360.0


def _coord_at_shape_distance(points: list[list[float]], distances: list[float], target_dist: float) -> tuple[float, float, float]:
    if not points:
        return 0.0, 0.0, 0.0
    if len(points) == 1 or target_dist <= 0.0:
        b = _bearing_deg(points[0][0], points[0][1], points[1][0], points[1][1]) if len(points) > 1 else 0.0
        return points[0][0], points[0][1], b
    if target_dist >= distances[-1]:
        b = _bearing_deg(points[-2][0], points[-2][1], points[-1][0], points[-1][1])
        return points[-1][0], points[-1][1], b

    idx = bisect.bisect_right(distances, target_dist) - 1
    idx = max(0, min(idx, len(points) - 2))
    seg_start = distances[idx]
    seg_len = distances[idx + 1] - seg_start
    alpha = (target_dist - seg_start) / seg_len if seg_len > 0 else 0.0

    p1, p2 = points[idx], points[idx + 1]
    lat = p1[0] + (p2[0] - p1[0]) * alpha
    lon = p1[1] + (p2[1] - p1[1]) * alpha
    return lat, lon, _bearing_deg(p1[0], p1[1], p2[0], p2[1])


def _pick_closest_shape(cache: CityCache, route_id: str, route_name: str, lat: float, lon: float, bearing) -> str:
    candidate_ids = list(cache.network.route_shapes.get(route_id, []))
    if not candidate_ids and route_name:
        target_upper = route_name.strip().upper()
        for r_id, r_short in cache.network.route_names.items():
            if r_short.strip().upper() == target_upper:
                for s_id in cache.network.route_shapes.get(r_id, []):
                    if s_id not in candidate_ids:
                        candidate_ids.append(s_id)

    if not candidate_ids:
        return ""
    if len(candidate_ids) == 1:
        return candidate_ids[0]

    best_shape = candidate_ids[0]
    best_dist = float("inf")
    for s_id in candidate_ids:
        s_data = cache.network.shapes.get(s_id)
        if not s_data:
            continue
        _, dist_to_route = get_1d_route_position(
            s_data["points"], s_data["distances"], lat, lon, bearing
        )
        if dist_to_route < best_dist:
            best_dist = dist_to_route
            best_shape = s_id
    return best_shape


def _resolve_route(
    cache: CityCache,
    trip_id: str,
    raw_v_route: str,
    vehicle_id: str,
    vehicle_label: str,
    tu_routes: dict,
    tu_vehicle_routes: dict,
) -> tuple[str, str]:
    trip_data = cache.network.trips.get(trip_id, {})
    raw_t_route = str(trip_data.get("route_id", "")).strip()
    raw_tu_route = tu_routes.get(trip_id, "")
    raw_tu_veh_route = tu_vehicle_routes.get(vehicle_id, "")
    trip_tokens = [tok.strip() for tok in re.split(r"[_\-:]", trip_id) if tok.strip()]

    candidates = [raw_t_route, raw_v_route, raw_tu_route, raw_tu_veh_route, *trip_tokens]

    for cand in candidates:
        if cand and cand in cache.network.route_names:
            return cand, cache.network.route_names[cand]

    for cand in candidates:
        if cand:
            meta = cache.network.routes_by_name.get(cand.upper())
            if meta:
                return meta["route_id"], meta["name"]

    if vehicle_label:
        for tok in re.split(r"[\s_\-:;/]+", vehicle_label.strip()):
            meta = cache.network.routes_by_name.get(tok.upper())
            if meta:
                return meta["route_id"], meta["name"]

    fallback = raw_v_route or raw_t_route or raw_tu_route or raw_tu_veh_route or trip_id or "Unknown"
    return fallback, fallback


def _build_pseudo_bus_dict(
    cache: CityCache,
    trip_id: str,
    vehicle_id: str,
    stops_seq: list[dict],
    eval_sec: int,
    unix_now: int,
) -> dict | None:
    seg_idx = 0
    for i in range(len(stops_seq) - 1):
        if stops_seq[i]["arr_sec"] <= eval_sec <= stops_seq[i + 1]["arr_sec"]:
            seg_idx = i
            break

    s_curr = stops_seq[seg_idx]
    s_next = stops_seq[min(seg_idx + 1, len(stops_seq) - 1)]

    # Reject corrupt urban stop-to-stop spans (> 45 min between consecutive city stops)
    if not cache.config.is_intercity and (s_next["arr_sec"] - s_curr["dep_sec"]) > 2700:
        return None

    trip_data = cache.network.trips.get(trip_id, {})
    route_id = trip_data.get("route_id", "")
    route_name = cache.network.route_names.get(route_id, route_id) or "Unknown"
    direction_id = int(trip_data.get("direction_id") or 0)
    shape_id = trip_data.get("shape_id", "")
    shape_data = cache.network.shapes.get(shape_id)

    if eval_sec <= s_curr["dep_sec"]:
        lat, lon = s_curr["lat"], s_curr["lon"]
        bearing = _bearing_deg(s_curr["lat"], s_curr["lon"], s_next["lat"], s_next["lon"])
        speed_m_s = 0.0
        active_stop_id = s_curr["stop_id"]
        eta_next_ms = max(1000, (s_next["arr_sec"] - eval_sec) * 1000)
    else:
        travel_span = max(1, s_next["arr_sec"] - s_curr["dep_sec"])
        progress = max(0.0, min(1.0, (eval_sec - s_curr["dep_sec"]) / travel_span))
        active_stop_id = s_next["stop_id"]
        eta_next_ms = max(1000, (s_next["arr_sec"] - eval_sec) * 1000)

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
            speed_m_s = max(2.0, min(18.0, seg_meters / travel_span))
        else:
            lat = s_curr["lat"] + (s_next["lat"] - s_curr["lat"]) * progress
            lon = s_curr["lon"] + (s_next["lon"] - s_curr["lon"]) * progress
            bearing = _bearing_deg(s_curr["lat"], s_curr["lon"], s_next["lat"], s_next["lon"])
            seg_meters = fast_distance((s_curr["lat"], s_curr["lon"]), (s_next["lat"], s_next["lon"]))
            speed_m_s = max(2.0, min(18.0, seg_meters / travel_span))

    return {
        "trip_id": trip_id,
        "vehicle_id": vehicle_id,
        "vehicle_label": "Scheduled",
        "raw_route_id": route_id,
        "route_name": route_name,
        "shape_id": shape_id,
        "direction_id": direction_id,
        "lat": lat,
        "lon": lon,
        "speed_m_s": speed_m_s,
        "bearing": bearing,
        "stop_id": active_stop_id,
        "timestamp": unix_now,
        "time_to_next_stop_ms": eta_next_ms,
        "is_simulated": True,
    }


def get_scheduled_pseudo_buses(city: str = DEFAULT_CITY) -> list[dict]:
    """Generates simulated vehicles along GTFS shapes using frequencies.txt and stop_times.txt."""
    cache = get_city_cache(city)

    if not cache.timetables.trips:
        return []

    tz = pytz.timezone(cache.config.timezone)
    now_dt = datetime.now(tz)
    active_services = cache.calendar.active_service_ids(now_dt)
    now_sec = now_dt.hour * 3600 + now_dt.minute * 60 + now_dt.second
    unix_now = int(time.time())

    # Deduplicate by (route_name, direction_id, 3-minute departure bucket)
    seen_buckets: set[tuple[str, int, int]] = set()
    pseudo_buses: list[dict] = []

    # 1. Expand headway-based frequency trips (e.g., Metrorex M1-M5)
    seen_freq_windows: set[tuple[str, int, int, int]] = set()
    for trip_id, windows in cache.timetables.frequencies.items():
        stops_seq = cache.timetables.trips.get(trip_id)
        if not stops_seq:
            continue
        if active_services is not None:
            svc_id = cache.network.trip_services.get(trip_id, "")
            if svc_id and svc_id not in active_services:
                continue

        trip_data = cache.network.trips.get(trip_id, {})
        route_id = trip_data.get("route_id", "")
        route_name = cache.network.route_names.get(route_id, route_id) or "Unknown"
        direction_id = int(trip_data.get("direction_id") or 0)

        rel_stops = normalize_frequency_stops(stops_seq, cache.config.is_intercity)
        trip_dur = rel_stops[-1]["arr_sec"]

        for win in windows:
            start_sec = win["start_sec"]
            end_sec = win["end_sec"]
            headway_sec = max(120, win["headway_sec"])

            win_key = (route_name.upper(), direction_id, start_sec, end_sec)
            if win_key in seen_freq_windows:
                continue

            eval_sec = now_sec
            if end_sec > 86400 and now_sec < 14400:
                eval_sec = now_sec + 86400

            if not (start_sec <= eval_sec <= end_sec + trip_dur):
                continue

            seen_freq_windows.add(win_key)

            first_k = max(0, (eval_sec - trip_dur - start_sec) // headway_sec)
            last_k = min((end_sec - start_sec) // headway_sec, (eval_sec - start_sec) // headway_sec)

            for k in range(first_k, last_k + 1):
                virt_dep = start_sec + k * headway_sec
                rel_eval = eval_sec - virt_dep
                if not (0 <= rel_eval <= trip_dur):
                    continue

                bucket_key = (route_name.upper(), direction_id, virt_dep // 180)
                if bucket_key in seen_buckets:
                    continue
                seen_buckets.add(bucket_key)

                bus_obj = _build_pseudo_bus_dict(
                    cache,
                    trip_id,
                    f"sched-{trip_id}-{virt_dep}",
                    rel_stops,
                    rel_eval,
                    unix_now,
                )
                if bus_obj:
                    pseudo_buses.append(bus_obj)

    # 2. Evaluate fixed-timetable trips (skipping template trip_ids handled by frequencies.txt)
    for trip_id, stops_seq in cache.timetables.trips.items():
        if trip_id in cache.timetables.frequencies:
            continue

        if active_services is not None:
            svc_id = cache.network.trip_services.get(trip_id, "")
            if svc_id and svc_id not in active_services:
                continue

        first_dep = stops_seq[0]["dep_sec"]
        last_arr = stops_seq[-1]["arr_sec"]

        eval_sec = now_sec
        if last_arr > 86400 and now_sec < 14400:
            eval_sec = now_sec + 86400

        if not (first_dep <= eval_sec <= last_arr):
            continue

        trip_data = cache.network.trips.get(trip_id, {})
        route_id = trip_data.get("route_id", "")
        route_name = cache.network.route_names.get(route_id, route_id) or "Unknown"
        direction_id = int(trip_data.get("direction_id") or 0)

        bucket_key = (route_name.upper(), direction_id, first_dep // 180)
        if bucket_key in seen_buckets:
            continue

        bus_obj = _build_pseudo_bus_dict(
            cache,
            trip_id,
            f"sched-{trip_id}",
            stops_seq,
            eval_sec,
            unix_now,
        )
        if bus_obj:
            seen_buckets.add(bucket_key)
            pseudo_buses.append(bus_obj)

    return pseudo_buses


def get_line_details(route_name: str, city: str = DEFAULT_CITY):
    cache = get_city_cache(city)
    r_lower = str(route_name).strip().lower()
    stop_ids = cache.timetables.route_stops.get(r_lower, [])

    stops_list = []
    timetables_by_stop = {}

    for idx, s_id in enumerate(stop_ids):
        info = cache.network.stops.get(str(s_id), {
            "id": str(s_id),
            "name": f"Station {s_id}",
            "lat": None,
            "lon": None,
        })
        stops_list.append({
            "id": str(s_id),
            "name": info["name"],
            "lat": info["lat"],
            "lon": info["lon"],
            "sequence": idx + 1,
        })
        sched = cache.timetables.schedules.get((r_lower, str(s_id)), [])
        if sched:
            timetables_by_stop[str(s_id)] = sched

    return {
        "route_name": route_name,
        "stops": stops_list,
        "timetables": timetables_by_stop,
    }


def get_live_buses(city: str = DEFAULT_CITY):
    if city == "intercity":
        from backend.services.intercity_live import get_intercity_vehicles
        return get_intercity_vehicles()

    cache = get_city_cache(city)
    vp_url = cache.config.vehicle_positions_url
    tu_url = cache.config.trip_updates_url

    if not vp_url:
        return get_scheduled_pseudo_buses(city)


    try:
        response = requests.get(vp_url, timeout=10)
        if response.status_code != 200:
            return get_scheduled_pseudo_buses(city)

        feed = gtfs_realtime_pb2.FeedMessage()
        feed.ParseFromString(response.content)

        trip_etas = {}
        tu_routes = {}
        tu_vehicle_routes = {}
        if tu_url:
            try:
                tu_resp = requests.get(tu_url, timeout=10)
                if tu_resp.status_code == 200:
                    tu_feed = gtfs_realtime_pb2.FeedMessage()
                    tu_feed.ParseFromString(tu_resp.content)
                    current_time = int(time.time())

                    for entity in tu_feed.entity:
                        if entity.HasField("trip_update"):
                            tu = entity.trip_update
                            t_id = str(tu.trip.trip_id).strip() if tu.trip.trip_id else ""
                            r_id = str(tu.trip.route_id).strip() if tu.trip.route_id else ""
                            v_id = str(tu.vehicle.id).strip() if tu.HasField("vehicle") and tu.vehicle.id else ""

                            if t_id and r_id:
                                tu_routes[t_id] = r_id
                            if v_id and r_id:
                                tu_vehicle_routes[v_id] = r_id

                            for stop_update in tu.stop_time_update:
                                if stop_update.HasField("arrival") and stop_update.arrival.HasField("time"):
                                    eta_seconds = stop_update.arrival.time - current_time
                                    if eta_seconds > 0 and t_id:
                                        trip_etas[t_id] = eta_seconds * 1000
                                        break
            except Exception as e:
                print(f"[{city}] Failed to fetch TripUpdates for live sync: {e}")

        live_buses = []
        for entity in feed.entity:
            if entity.HasField("vehicle"):
                vehicle = entity.vehicle
                trip_id = str(vehicle.trip.trip_id).strip() if vehicle.trip.trip_id else ""
                raw_v_route = str(vehicle.trip.route_id).strip() if vehicle.trip.route_id else ""
                vehicle_id = str(vehicle.vehicle.id).strip() if vehicle.HasField("vehicle") and vehicle.vehicle.id else ""
                vehicle_label = str(vehicle.vehicle.label).strip() if vehicle.HasField("vehicle") and vehicle.vehicle.label else ""

                route_id, route_name = _resolve_route(
                    cache, trip_id, raw_v_route, vehicle_id, vehicle_label, tu_routes, tu_vehicle_routes
                )

                trip_data = cache.network.trips.get(trip_id, {})
                time_to_next_stop_ms = trip_etas.get(trip_id, 16000)
                lat = vehicle.position.latitude
                lon = vehicle.position.longitude
                bearing = vehicle.position.bearing

                shape_id = trip_data.get("shape_id") or ""
                if not shape_id or shape_id not in cache.network.shapes:
                    shape_id = _pick_closest_shape(cache, route_id, route_name, lat, lon, bearing)

                raw_direction = trip_data.get("direction_id")
                if raw_direction is None and vehicle.trip.HasField("direction_id"):
                    raw_direction = int(vehicle.trip.direction_id)
                if raw_direction is None and shape_id in cache.network.shape_directions:
                    raw_direction = cache.network.shape_directions[shape_id]

                if raw_direction is not None:
                    try:
                        static_direction = int(raw_direction)
                    except (ValueError, TypeError):
                        static_direction = 0
                elif shape_id in cache.network.shapes:
                    static_direction = infer_actual_direction(
                        lat,
                        lon,
                        cache.network.shapes[shape_id]["points"],
                    )
                else:
                    static_direction = 0

                live_buses.append({
                    "trip_id": trip_id,
                    "vehicle_id": vehicle_id,
                    "vehicle_label": vehicle_label,
                    "raw_route_id": raw_v_route,
                    "route_name": route_name,
                    "shape_id": shape_id,
                    "direction_id": static_direction,
                    "lat": lat,
                    "lon": lon,
                    "speed_m_s": vehicle.position.speed,
                    "bearing": bearing,
                    "stop_id": str(vehicle.stop_id) if vehicle.stop_id else "",
                    "timestamp": vehicle.timestamp,
                    "time_to_next_stop_ms": time_to_next_stop_ms,
                    "is_simulated": False,
                })

        if not live_buses:
            return get_scheduled_pseudo_buses(city)

        # Fill in Scheduled vehicles for lines with 0 live-tracked vehicles that should be active now
        live_route_names = {
            str(b.get("route_name", "")).strip().upper()
            for b in live_buses
            if b.get("route_name") and str(b.get("route_name")).strip().upper() != "UNKNOWN"
        }
        scheduled_candidates = get_scheduled_pseudo_buses(city)
        for sb in scheduled_candidates:
            sb_route = str(sb.get("route_name", "")).strip().upper()
            if sb_route and sb_route not in live_route_names:
                live_buses.append(sb)

        return live_buses
    except Exception as e:
        print(f"[{city}] Error fetching live data: {e}")
        return get_scheduled_pseudo_buses(city)


def get_etas_for_stop(target_stop_id: str, city: str = DEFAULT_CITY):
    cache = get_city_cache(city)
    target_stop_id = str(target_stop_id).strip()
    upcoming_buses = []

    tu_url = cache.config.trip_updates_url
    if tu_url:
        try:
            response = requests.get(tu_url, timeout=10)
            if response.status_code == 200:
                feed = gtfs_realtime_pb2.FeedMessage()
                feed.ParseFromString(response.content)
                current_time = int(time.time())

                for entity in feed.entity:
                    if entity.HasField("trip_update"):
                        tu = entity.trip_update
                        trip = tu.trip
                        trip_id = str(trip.trip_id).strip() if trip.trip_id else ""
                        raw_v_route = str(trip.route_id).strip() if trip.route_id else ""
                        v_id = str(tu.vehicle.id).strip() if tu.HasField("vehicle") and tu.vehicle.id else ""
                        v_label = str(tu.vehicle.label).strip() if tu.HasField("vehicle") and tu.vehicle.label else ""

                        trip_data = cache.network.trips.get(trip_id, {})
                        raw_dir = trip_data.get("direction_id")
                        if raw_dir is None and trip.HasField("direction_id"):
                            raw_dir = int(trip.direction_id)
                        direction_id = int(raw_dir) if raw_dir is not None else None

                        for stop_update in tu.stop_time_update:
                            if str(stop_update.stop_id).strip() == target_stop_id:
                                if stop_update.HasField("arrival") and stop_update.arrival.HasField("time"):
                                    arrival_timestamp = stop_update.arrival.time
                                    eta_seconds = arrival_timestamp - current_time

                                    if eta_seconds > 0:
                                        _, route_name = _resolve_route(
                                            cache, trip_id, raw_v_route, v_id, v_label, {}, {}
                                        )
                                        upcoming_buses.append({
                                            "route_name": route_name or "Unknown",
                                            "trip_id": trip_id,
                                            "direction_id": direction_id,
                                            "eta_minutes": round(eta_seconds / 60),
                                            "eta_seconds": eta_seconds,
                                            "is_simulated": False,
                                        })
        except Exception as e:
            print(f"[{city}] Error fetching live trip updates: {e}")

    upcoming_buses.sort(key=lambda x: x["eta_seconds"])
    final_buses = []
    known_buses = [b for b in upcoming_buses if b["route_name"] != "Unknown"]
    unknown_buses = [b for b in upcoming_buses if b["route_name"] == "Unknown"]

    final_buses.extend(known_buses)

    for unk in unknown_buses:
        is_duplicate = False
        for known in known_buses:
            if abs(unk["eta_seconds"] - known["eta_seconds"]) < 60:
                is_duplicate = True
                break
        if not is_duplicate:
            final_buses.append(unk)

    static_routes = cache.timetables.stop_routes.get(target_stop_id, set())
    live_routes = {b["route_name"] for b in final_buses}

    tz = pytz.timezone(cache.config.timezone)
    now_dt = datetime.now(tz)
    now_minutes = now_dt.hour * 60 + now_dt.minute

    for r in sorted(static_routes):
        if r not in live_routes:
            mins_list = cache.timetables.minutes.get((r.lower(), target_stop_id), [])
            idx = bisect.bisect_left(mins_list, now_minutes)
            if idx < len(mins_list):
                wait_min = mins_list[idx] - now_minutes
                final_buses.append({
                    "route_name": r,
                    "trip_id": None,
                    "direction_id": None,
                    "eta_minutes": wait_min,
                    "eta_seconds": wait_min * 60,
                    "is_simulated": True,
                })
            else:
                final_buses.append({
                    "route_name": r,
                    "trip_id": None,
                    "direction_id": None,
                    "eta_minutes": "Scheduled",
                    "eta_seconds": 999999,
                    "is_simulated": True,
                })

    final_buses.sort(key=lambda x: x["eta_seconds"])
    return final_buses


def slice_shape_for_stops(route_name: str, leg_stops: list, city: str = DEFAULT_CITY):
    cache = get_city_cache(city)
    fallback_pts = [[s["lat"], s["lon"]] for s in leg_stops if s.get("lat") is not None and s.get("lon") is not None]
    if not leg_stops or len(leg_stops) < 2:
        return fallback_pts

    candidate_shapes = []
    try:
        if cache.config.db_path.exists():
            with sqlite3.connect(cache.config.db_path, timeout=15.0) as conn:
                cursor = conn.cursor()
                cursor.execute("""
                    SELECT DISTINCT t.shape_id
                    FROM routes r
                    JOIN trips t ON r.route_id = t.route_id
                    WHERE LOWER(COALESCE(NULLIF(TRIM(r.route_short_name), ''), r.route_long_name)) = ?
                """, (str(route_name).strip().lower(),))
                for (s_id,) in cursor.fetchall():
                    if s_id in cache.network.shapes and len(cache.network.shapes[s_id]["points"]) >= 2:
                        candidate_shapes.append(cache.network.shapes[s_id]["points"])
    except Exception as e:
        print(f"[{city}] Error querying shapes for {route_name}: {e}")

    start_s = leg_stops[0]
    end_s = leg_stops[-1]
    if not candidate_shapes or start_s.get("lat") is None or end_s.get("lat") is None:
        return fallback_pts

    best_slice = None
    best_score = float("inf")

    for pts in candidate_shapes:
        idx_start = min(range(len(pts)), key=lambda i: (pts[i][0] - start_s["lat"]) ** 2 + (pts[i][1] - start_s["lon"]) ** 2)
        idx_end = min(range(len(pts)), key=lambda i: (pts[i][0] - end_s["lat"]) ** 2 + (pts[i][1] - end_s["lon"]) ** 2)

        d_start = math.hypot(pts[idx_start][0] - start_s["lat"], pts[idx_start][1] - start_s["lon"])
        d_end = math.hypot(pts[idx_end][0] - end_s["lat"], pts[idx_end][1] - end_s["lon"])

        mid_penalty = 0.0
        if len(leg_stops) > 2:
            mid_s = leg_stops[len(leg_stops) // 2]
            idx_mid = min(range(len(pts)), key=lambda i: (pts[i][0] - mid_s["lat"]) ** 2 + (pts[i][1] - mid_s["lon"]) ** 2)
            if not (idx_start <= idx_mid <= idx_end):
                mid_penalty = 0.05

        score = d_start + d_end + mid_penalty

        if idx_start <= idx_end:
            sliced = pts[idx_start:idx_end + 1]
        else:
            score += 0.05
            sliced = list(reversed(pts[idx_end:idx_start + 1]))

        if score < best_score and len(sliced) >= 2:
            best_score = score
            best_slice = sliced

    if not best_slice:
        return fallback_pts

    return [[start_s["lat"], start_s["lon"]]] + best_slice + [[end_s["lat"], end_s["lon"]]]


def get_route_shapes_from_db(route_name: str, city: str = DEFAULT_CITY):
    cache = get_city_cache(city)
    if not cache.config.db_path.exists():
        return []
    try:
        with sqlite3.connect(cache.config.db_path) as conn:
            cursor = conn.cursor()
            cursor.execute("""
                SELECT DISTINCT t.shape_id, t.direction_id 
                FROM routes r
                JOIN trips t ON r.route_id = t.route_id
                WHERE LOWER(COALESCE(NULLIF(TRIM(r.route_short_name), ''), r.route_long_name)) = ?
            """, (route_name.lower(),))

            result = []
            for s_id, dir_id in cursor.fetchall():
                if s_id in cache.network.shapes:
                    result.append({
                        "shape": cache.network.shapes[s_id]["points"],
                        "direction_id": int(dir_id) if dir_id is not None else 0,
                    })
        return result
    except Exception as e:
        print(f"[{city}] Database query error: {e}")
        return []