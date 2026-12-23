import argparse
import csv
from datetime import datetime
import io
import json
from pathlib import Path
import zipfile
import pytz
import requests

try:
    from etl.publish import build_and_publish
    from etl.scrape_coaches import collect_coach_gtfs_data
except ImportError:
    from publish import build_and_publish
    from scrape_coaches import collect_coach_gtfs_data

BASE_DIR = Path(__file__).resolve().parent.parent
CITIES_CONFIG_PATH = BASE_DIR / "cities.json"
RAW_INTERCITY_DIR = BASE_DIR / "data" / "raw" / "intercity"
CACHED_RAIL_ZIP = RAW_INTERCITY_DIR / "ro-railway.gtfs.zip"
DEFAULT_RAIL_GTFS_URL = "https://jbb.ghsq.de/gtfs/ro-railway.gtfs.zip"

WEEKDAY_COLS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]
HEADERS = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) TransitAnalyzer/1.0"}


def _get_default_rail_url() -> str:
    if CITIES_CONFIG_PATH.exists():
        try:
            cfg = json.loads(CITIES_CONFIG_PATH.read_text(encoding="utf-8"))
            url = cfg.get("intercity", {}).get("rail_gtfs_url", "")
            if url:
                return url
        except Exception:
            pass
    return DEFAULT_RAIL_GTFS_URL


def _get_active_service_ids(zf: zipfile.ZipFile) -> set[str] | None:
    """Evaluates calendar.txt and calendar_dates.txt for today's date in Europe/Bucharest."""
    names = set(zf.namelist())
    if "calendar.txt" not in names and "calendar_dates.txt" not in names:
        return None

    now = datetime.now(pytz.timezone("Europe/Bucharest"))
    today_str = now.strftime("%Y%m%d")
    weekday_col = WEEKDAY_COLS[now.weekday()]
    active: set[str] = set()

    if "calendar.txt" in names:
        text = zf.read("calendar.txt").decode("utf-8-sig")
        for row in csv.DictReader(io.StringIO(text)):
            sid = row.get("service_id", "").strip()
            start = row.get("start_date", "").strip()
            end = row.get("end_date", "").strip()
            if sid and start <= today_str <= end and row.get(weekday_col, "").strip() == "1":
                active.add(sid)

    if "calendar_dates.txt" in names:
        text = zf.read("calendar_dates.txt").decode("utf-8-sig")
        for row in csv.DictReader(io.StringIO(text)):
            if row.get("date", "").strip() != today_str:
                continue
            sid = row.get("service_id", "").strip()
            exc = row.get("exception_type", "").strip()
            if exc == "1":
                active.add(sid)
            elif exc == "2":
                active.discard(sid)

    return active if active else None


def _read_gtfs_zip_tables(zip_source: str, force_download: bool = False) -> dict[str, list[dict]]:
    RAW_INTERCITY_DIR.mkdir(parents=True, exist_ok=True)
    p = Path(zip_source)

    if p.exists():
        print(f"[intercity] Reading local rail GTFS from {p}...", flush=True)
        raw_bytes = p.read_bytes()
    elif CACHED_RAIL_ZIP.exists() and not force_download:
        print(f"[intercity] Using cached rail GTFS at {CACHED_RAIL_ZIP}...", flush=True)
        raw_bytes = CACHED_RAIL_ZIP.read_bytes()
    else:
        print(f"[intercity] Downloading railway GTFS from {zip_source}...", flush=True)
        resp = requests.get(zip_source, headers=HEADERS, timeout=30)
        resp.raise_for_status()
        raw_bytes = resp.content
        CACHED_RAIL_ZIP.write_bytes(raw_bytes)
        print(f"[intercity] Downloaded {len(raw_bytes) / (1024 * 1024):.1f} MB.", flush=True)

    tables: dict[str, list[dict]] = {
        "routes": [],
        "stops": [],
        "trips": [],
        "stop_times": [],
        "shapes": [],
    }
    with zipfile.ZipFile(io.BytesIO(raw_bytes)) as zf:
        active_services = _get_active_service_ids(zf)
        for name in tables:
            filename = f"{name}.txt"
            if filename in zf.namelist():
                text = zf.read(filename).decode("utf-8-sig")
                tables[name] = list(csv.DictReader(io.StringIO(text)))

    if active_services is not None:
        filtered_trips = [t for t in tables["trips"] if t.get("service_id", "").strip() in active_services]
        if filtered_trips:
            tables["trips"] = filtered_trips

    valid_trip_ids = {t["trip_id"].strip() for t in tables["trips"] if t.get("trip_id")}
    tables["stop_times"] = [st for st in tables["stop_times"] if st.get("trip_id", "").strip() in valid_trip_ids]

    valid_route_ids = {t["route_id"].strip() for t in tables["trips"] if t.get("route_id")}
    tables["routes"] = [r for r in tables["routes"] if r.get("route_id", "").strip() in valid_route_ids]

    stop_lookup: dict[str, dict] = {}
    for s in tables["stops"]:
        raw_sid = s["stop_id"].strip()
        s["stop_id"] = f"rail_{raw_sid}"
        s["stop_name"] = s.get("stop_name", "").strip()
        stop_lookup[s["stop_id"]] = s

    st_by_trip: dict[str, list[dict]] = {}
    for st in tables["stop_times"]:
        st["trip_id"] = f"rail_{st['trip_id'].strip()}"
        st["stop_id"] = f"rail_{st['stop_id'].strip()}"
        st_by_trip.setdefault(st["trip_id"], []).append(st)

    for trip_list in st_by_trip.values():
        trip_list.sort(key=lambda x: int(x.get("stop_sequence", 0) or 0))

    has_existing_shapes = len(tables["shapes"]) > 0
    for sh in tables["shapes"]:
        sh["shape_id"] = f"rail_{sh['shape_id'].strip()}"

    route_endpoints: dict[str, tuple[str, str]] = {}
    generated_shapes: list[dict] = []

    for t in tables["trips"]:
        raw_tid = t["trip_id"].strip()
        raw_rid = t["route_id"].strip()
        t["trip_id"] = f"rail_{raw_tid}"
        t["route_id"] = f"rail_{raw_rid}"

        seq_stops = st_by_trip.get(t["trip_id"], [])
        if len(seq_stops) >= 2:
            first_s = stop_lookup.get(seq_stops[0]["stop_id"])
            last_s = stop_lookup.get(seq_stops[-1]["stop_id"])
            if first_s and last_s and t["route_id"] not in route_endpoints:
                route_endpoints[t["route_id"]] = (first_s["stop_name"], last_s["stop_name"])

        if t.get("shape_id") and has_existing_shapes:
            t["shape_id"] = f"rail_{t['shape_id'].strip()}"
        elif len(seq_stops) >= 2:
            gen_shape_id = f"rail_shape_{raw_tid}"
            t["shape_id"] = gen_shape_id
            for seq_idx, st in enumerate(seq_stops, start=1):
                s_obj = stop_lookup.get(st["stop_id"])
                if s_obj and s_obj.get("stop_lat") and s_obj.get("stop_lon"):
                    generated_shapes.append({
                        "shape_id": gen_shape_id,
                        "shape_pt_lat": s_obj["stop_lat"],
                        "shape_pt_lon": s_obj["stop_lon"],
                        "shape_pt_sequence": seq_idx,
                    })

    if not has_existing_shapes:
        tables["shapes"] = generated_shapes

    for r in tables["routes"]:
        raw_rid = r["route_id"].strip()
        prefixed_rid = f"rail_{raw_rid}"
        short_name = (r.get("route_short_name") or raw_rid).strip()
        long_name = (r.get("route_long_name") or "").strip()
        if not long_name and prefixed_rid in route_endpoints:
            o_name, d_name = route_endpoints[prefixed_rid]
            long_name = f"{o_name} - {d_name}"

        r["route_id"] = prefixed_rid
        r["route_short_name"] = short_name
        r["route_long_name"] = long_name or f"Train {short_name}"
        r["route_type"] = "2"

    return tables


def _write_csv(path: Path, fieldnames: list[str], rows: list[dict]):
    with open(path, "w", encoding="utf-8", newline="") as f:
        writer = csv.DictWriter(f, fieldnames=fieldnames, extrasaction="ignore")
        writer.writeheader()
        writer.writerows(rows)


def build_intercity_pipeline(rail_gtfs_source: str | None = None, force_download: bool = False):
    RAW_INTERCITY_DIR.mkdir(parents=True, exist_ok=True)
    print("[intercity] Starting intercity ETL pipeline...", flush=True)

    coach_tables = collect_coach_gtfs_data()
    rail_tables = {"routes": [], "stops": [], "trips": [], "stop_times": [], "shapes": []}

    if rail_gtfs_source:
        try:
            rail_tables = _read_gtfs_zip_tables(rail_gtfs_source, force_download=force_download)
            print(
                f"[intercity] Loaded {len(rail_tables['routes'])} rail routes, "
                f"{len(rail_tables['stops'])} stations, and {len(rail_tables['trips'])} active trips.",
                flush=True,
            )
        except Exception as e:
            print(f"[intercity] Rail GTFS download/parse failed ({e}) — continuing with coaches.", flush=True)

    merged_routes = coach_tables["routes"] + rail_tables["routes"]
    merged_stops = coach_tables["stops"] + rail_tables["stops"]
    merged_trips = coach_tables["trips"] + rail_tables["trips"]
    merged_stop_times = coach_tables["stop_times"] + rail_tables["stop_times"]
    merged_shapes = coach_tables["shapes"] + rail_tables["shapes"]

    print("[intercity] Writing merged GTFS CSV files...", flush=True)
    _write_csv(RAW_INTERCITY_DIR / "routes.txt", ["route_id", "route_short_name", "route_long_name", "route_type"], merged_routes)
    _write_csv(RAW_INTERCITY_DIR / "stops.txt", ["stop_id", "stop_name", "stop_lat", "stop_lon"], merged_stops)
    _write_csv(RAW_INTERCITY_DIR / "trips.txt", ["trip_id", "route_id", "shape_id", "direction_id"], merged_trips)
    _write_csv(RAW_INTERCITY_DIR / "stop_times.txt", ["trip_id", "arrival_time", "departure_time", "stop_id", "stop_sequence"], merged_stop_times)
    _write_csv(RAW_INTERCITY_DIR / "shapes.txt", ["shape_id", "shape_pt_lat", "shape_pt_lon", "shape_pt_sequence"], merged_shapes)

    layout = build_and_publish("intercity", RAW_INTERCITY_DIR)
    print(f"[intercity] Completed build {layout.build_id}.", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--rail-zip",
        default=_get_default_rail_url(),
        help="Path or URL to Romanian Rail GTFS .zip (defaults to rail_gtfs_url in cities.json)",
    )
    parser.add_argument(
        "--no-rail",
        action="store_true",
        help="Build intercity coaches only without downloading railway GTFS",
    )
    parser.add_argument(
        "--refresh-rail",
        action="store_true",
        help="Re-download ro-railway.gtfs.zip even if cached locally",
    )
    args = parser.parse_args()
    source = None if args.no_rail else args.rail_zip
    build_intercity_pipeline(rail_gtfs_source=source, force_download=args.refresh_rail)