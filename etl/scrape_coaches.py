import csv
from html.parser import HTMLParser
import json
import math
from pathlib import Path
import re
import unicodedata
import requests

BASE_DIR = Path(__file__).resolve().parent.parent
DATA_DIR = BASE_DIR / "data"
GEOCACHE_PATH = DATA_DIR / "intercity_geocache.json"
ROUTECACHE_PATH = DATA_DIR / "intercity_routecache.json"
MANUAL_SCHEDULES_PATH = DATA_DIR / "intercity_manual.json"
LOCAL_OSRM_URL = "http://localhost:5000"
PUBLIC_OSRM_URL = "https://router.project-osrm.org"

HEADERS = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) TransitAnalyzer/1.0",
    "Accept-Language": "ro-RO,ro;q=0.9,en;q=0.8",
}

CITY_FOLDER_ALIASES: dict[str, set[str]] = {
    "cluj": {"cluj", "cluj napoca"},
    "iasi": {"iasi"},
    "botosani": {"botosani"},
    "suceava": {"suceava"},
    "bucharest": {"bucuresti", "bucharest"},
}

KNOWN_CITY_CENTERS: dict[str, tuple[float, float]] = {
    "botosani": (47.7487, 26.6695),
    "suceava": (47.6514, 26.2556),
    "gura humorului": (47.5542, 25.8894),
    "vatra dornei": (47.3469, 25.3594),
    "bistrita": (47.1332, 24.5001),
    "dej": (47.1422, 23.8758),
    "cluj": (46.7712, 23.6236),
    "cluj napoca": (46.7712, 23.6236),
    "iasi": (47.1585, 27.6014),
    "pascani": (47.2486, 26.7272),
    "roman": (46.9228, 26.9261),
    "bacau": (46.5670, 26.9146),
    "focsani": (45.6967, 27.1833),
    "buzau": (45.1500, 26.8333),
    "bucuresti": (44.4268, 26.1025),
    "bucharest": (44.4268, 26.1025),
    "timisoara": (45.7489, 21.2087),
    "brasov": (45.6427, 25.5887),
    "sibiu": (45.7983, 24.1256),
    "oradea": (47.0465, 21.9189),
    "arad": (46.1866, 21.3123),
    "targu mures": (46.5386, 24.5575),
    "baia mare": (47.6567, 23.5850),
    "satu mare": (47.7927, 22.8859),
    "constanta": (44.1598, 28.6348),
    "galati": (45.4353, 28.0080),
}

CITY_PLATE_CODES: dict[str, str] = {
    "botosani": "BT",
    "bucuresti": "B",
    "bucharest": "B",
    "cluj": "CJ",
    "cluj napoca": "CJ",
    "iasi": "IS",
    "suceava": "SV",
    "timisoara": "TM",
    "brasov": "BV",
    "sibiu": "SB",
    "oradea": "BH",
    "arad": "AR",
    "targu mures": "MS",
    "baia mare": "MM",
    "satu mare": "SM",
    "constanta": "CT",
    "galati": "GL",
    "bacau": "BC",
    "roman": "NT",
    "focsani": "VN",
    "buzau": "BZ",
    "bistrita": "BN",
    "vatra dornei": "SV",
    "pascani": "IS",
    "dej": "CJ",
}

SEED_COACH_TRIPS = [
    {
        "operator": "Apetrans",
        "route_code": "BT-B",
        "route_name": "Botoșani - București",
        "stops": [
            {"name": "Autogara Apetrans Botoșani", "city": "Botoșani", "time": "10:00:00"},
            {"name": "Gara Suceava", "city": "Suceava", "time": "10:50:00"},
            {"name": "Autogara Roman", "city": "Roman", "time": "12:25:00"},
            {"name": "Autogara Bacău", "city": "Bacău", "time": "13:15:00"},
            {"name": "Autogara Focșani", "city": "Focșani", "time": "14:55:00"},
            {"name": "Autogara Buzău", "city": "Buzău", "time": "16:05:00"},
            {"name": "Autogara Obor București", "city": "București", "time": "18:00:00"},
        ],
    },
    {
        "operator": "Apetrans",
        "route_code": "B-BT",
        "route_name": "București - Botoșani",
        "stops": [
            {"name": "Autogara Obor București", "city": "București", "time": "09:30:00"},
            {"name": "Autogara Buzău", "city": "Buzău", "time": "11:25:00"},
            {"name": "Autogara Focșani", "city": "Focșani", "time": "12:35:00"},
            {"name": "Autogara Bacău", "city": "Bacău", "time": "14:15:00"},
            {"name": "Autogara Roman", "city": "Roman", "time": "15:05:00"},
            {"name": "Gara Suceava", "city": "Suceava", "time": "16:40:00"},
            {"name": "Autogara Apetrans Botoșani", "city": "Botoșani", "time": "17:30:00"},
        ],
    },
    {
        "operator": "Apetrans",
        "route_code": "BT-CJ",
        "route_name": "Botoșani - Cluj-Napoca",
        "stops": [
            {"name": "Autogara Apetrans Botoșani", "city": "Botoșani", "time": "07:30:00"},
            {"name": "Autogara Suceava", "city": "Suceava", "time": "08:20:00"},
            {"name": "Gura Humorului", "city": "Gura Humorului", "time": "09:05:00"},
            {"name": "Vatra Dornei", "city": "Vatra Dornei", "time": "10:25:00"},
            {"name": "Autogara Bistrița", "city": "Bistrița", "time": "11:55:00"},
            {"name": "Autogara Dej", "city": "Dej", "time": "12:55:00"},
            {"name": "Autogara Fany Cluj-Napoca", "city": "Cluj-Napoca", "time": "14:00:00"},
        ],
    },
    {
        "operator": "Apetrans",
        "route_code": "CJ-BT",
        "route_name": "Cluj-Napoca - Botoșani",
        "stops": [
            {"name": "Autogara Fany Cluj-Napoca", "city": "Cluj-Napoca", "time": "13:30:00"},
            {"name": "Autogara Dej", "city": "Dej", "time": "14:35:00"},
            {"name": "Autogara Bistrița", "city": "Bistrița", "time": "15:35:00"},
            {"name": "Vatra Dornei", "city": "Vatra Dornei", "time": "17:05:00"},
            {"name": "Gura Humorului", "city": "Gura Humorului", "time": "18:25:00"},
            {"name": "Autogara Suceava", "city": "Suceava", "time": "19:10:00"},
            {"name": "Autogara Apetrans Botoșani", "city": "Botoșani", "time": "20:00:00"},
        ],
    },
    {
        "operator": "Fany",
        "route_code": "CJ-IS",
        "route_name": "Cluj-Napoca - Iași",
        "stops": [
            {"name": "Autogara Fany Cluj-Napoca", "city": "Cluj-Napoca", "time": "08:00:00"},
            {"name": "Autogara Dej", "city": "Dej", "time": "09:05:00"},
            {"name": "Autogara Bistrița", "city": "Bistrița", "time": "10:05:00"},
            {"name": "Vatra Dornei", "city": "Vatra Dornei", "time": "11:35:00"},
            {"name": "Autogara Suceava", "city": "Suceava", "time": "13:25:00"},
            {"name": "Pașcani", "city": "Pașcani", "time": "14:25:00"},
            {"name": "Autogara Codreanu Iași", "city": "Iași", "time": "15:40:00"},
        ],
    },
    {
        "operator": "Fany",
        "route_code": "IS-CJ",
        "route_name": "Iași - Cluj-Napoca",
        "stops": [
            {"name": "Autogara Codreanu Iași", "city": "Iași", "time": "12:30:00"},
            {"name": "Pașcani", "city": "Pașcani", "time": "13:45:00"},
            {"name": "Autogara Suceava", "city": "Suceava", "time": "14:45:00"},
            {"name": "Vatra Dornei", "city": "Vatra Dornei", "time": "16:35:00"},
            {"name": "Autogara Bistrița", "city": "Bistrița", "time": "18:05:00"},
            {"name": "Autogara Dej", "city": "Dej", "time": "19:05:00"},
            {"name": "Autogara Fany Cluj-Napoca", "city": "Cluj-Napoca", "time": "20:10:00"},
        ],
    },
]


def _normalize_text(text: str) -> str:
    nfkd = unicodedata.normalize("NFKD", text or "")
    ascii_only = "".join(c for c in nfkd if not unicodedata.combining(c))
    return re.sub(r"[^a-z0-9\s]+", " ", ascii_only.lower()).strip()


def _slugify(text: str) -> str:
    norm = _normalize_text(text)
    return re.sub(r"\s+", "_", norm).strip("_") or "stop"


def _make_route_code(route_name: str, fallback_idx: int) -> str:
    parts = [p.strip() for p in re.split(r"[-–→]", route_name) if p.strip()]
    if len(parts) >= 2:
        c1 = CITY_PLATE_CODES.get(_normalize_text(parts[0]))
        c2 = CITY_PLATE_CODES.get(_normalize_text(parts[-1]))
        if c1 and c2:
            return f"{c1}-{c2}"
        w1 = re.sub(r"[^A-Z]", "", _normalize_text(parts[0]).upper())[:3]
        w2 = re.sub(r"[^A-Z]", "", _normalize_text(parts[-1]).upper())[:3]
        if w1 and w2:
            return f"{w1}-{w2}"
    return f"IC-{fallback_idx}"


def _haversine_km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    r = 6371.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * r * math.asin(math.sqrt(a))


def _is_valid_for_city(lat: float, lon: float, city_hint: str) -> bool:
    if not (43.5 <= lat <= 48.4 and 20.1 <= lon <= 29.8):
        return False
    norm_city = _normalize_text(city_hint)
    center = KNOWN_CITY_CENTERS.get(norm_city)
    if center:
        return _haversine_km(lat, lon, center[0], center[1]) <= 45.0
    return False


class _TextExtractor(HTMLParser):
    def __init__(self):
        super().__init__()
        self.chunks: list[str] = []
        self._skip = False

    def handle_starttag(self, tag, attrs):
        if tag in ("script", "style", "noscript"):
            self._skip = True
        elif tag in ("br", "p", "div", "tr", "li", "h1", "h2", "h3", "h4", "td"):
            self.chunks.append("\n")

    def handle_endtag(self, tag):
        if tag in ("script", "style", "noscript"):
            self._skip = False

    def handle_data(self, data):
        if not self._skip:
            self.chunks.append(data)

    def get_lines(self) -> list[str]:
        raw = "".join(self.chunks)
        return [re.sub(r"\s+", " ", line).strip() for line in raw.splitlines() if line.strip()]


def _load_local_city_stops_by_city() -> dict[str, dict[str, tuple[float, float]]]:
    by_city: dict[str, dict[str, tuple[float, float]]] = {}
    raw_root = DATA_DIR / "raw"
    if not raw_root.exists():
        return by_city

    for city_dir in raw_root.iterdir():
        if not city_dir.is_dir() or city_dir.name == "intercity":
            continue
        stops_file = city_dir / "stops.txt"
        if not stops_file.exists():
            continue
        city_map: dict[str, tuple[float, float]] = {}
        try:
            with open(stops_file, "r", encoding="utf-8-sig") as f:
                for row in csv.DictReader(f):
                    name = _normalize_text(row.get("stop_name", ""))
                    lat_s = row.get("stop_lat", "")
                    lon_s = row.get("stop_lon", "")
                    if name and lat_s and lon_s:
                        city_map[name] = (float(lat_s), float(lon_s))
        except Exception:
            continue
        by_city[city_dir.name.lower()] = city_map
    return by_city


def _load_json(path: Path) -> dict:
    if path.exists():
        try:
            return json.loads(path.read_text(encoding="utf-8"))
        except Exception:
            return {}
    return {}


def _save_json(path: Path, data: dict):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, indent=2, ensure_ascii=False), encoding="utf-8")


def resolve_station_coords(
    station_name: str,
    city_hint: str,
    local_by_city: dict[str, dict[str, tuple[float, float]]],
    geocache: dict[str, list[float]],
) -> tuple[float, float] | None:
    norm_city = _normalize_text(city_hint)
    norm_station = _normalize_text(station_name)
    if norm_city not in KNOWN_CITY_CENTERS:
        return None

    cache_key = f"v4:{norm_station}|{norm_city}"

    if cache_key in geocache:
        lat, lon = geocache[cache_key]
        if _is_valid_for_city(lat, lon, city_hint):
            return lat, lon

    # 1. Check local stops ONLY inside the matching city folder
    for folder_name, aliases in CITY_FOLDER_ALIASES.items():
        if norm_city in aliases and folder_name in local_by_city:
            city_stops = local_by_city[folder_name]
            if norm_station in city_stops:
                lat, lon = city_stops[norm_station]
                if _is_valid_for_city(lat, lon, city_hint):
                    geocache[cache_key] = [lat, lon]
                    return lat, lon

            for keyword in ("autogara", "gara"):
                if keyword in norm_station:
                    for s_name, (lat, lon) in city_stops.items():
                        if keyword in s_name and _is_valid_for_city(lat, lon, city_hint):
                            geocache[cache_key] = [lat, lon]
                            return lat, lon

    # 2. Fast offline lookup for known Romanian cities
    lat, lon = KNOWN_CITY_CENTERS[norm_city]
    geocache[cache_key] = [lat, lon]
    return lat, lon


def scrape_apetrans() -> list[dict]:
    """Scrapes route timetables from https://apetrans.ro/curse/."""
    print("[intercity] Scraping Apetrans timetables...", flush=True)
    trips: list[dict] = []
    try:
        resp = requests.get("https://apetrans.ro/curse/", headers=HEADERS, timeout=7)
        if resp.status_code != 200:
            return trips

        parser = _TextExtractor()
        parser.feed(resp.text)
        lines = parser.get_lines()

        route_header_re = re.compile(r"^([A-Za-zĂÂÎȘȚăâîșț\s\-]+)\s*[-–]\s*([A-Za-zĂÂÎȘȚăâîșț\s\-]+)$")
        stop_time_re = re.compile(r"^(\d{1,2}:\d{2})\s+(.+)$")

        current_route: str | None = None
        current_origin_city: str = ""
        current_dest_city: str = ""
        current_stops: list[dict] = []

        def _flush():
            if not current_route or len(current_stops) < 2:
                return
            code = _make_route_code(current_route, len(trips) + 1)
            trips.append({
                "operator": "Apetrans",
                "route_code": code,
                "route_name": current_route,
                "stops": list(current_stops),
            })

        for line in lines:
            m_stop = stop_time_re.match(line)
            if m_stop and current_route:
                hh_mm, raw_place = m_stop.groups()
                hh, mm = map(int, hh_mm.split(":"))
                parts = [p.strip() for p in re.split(r"[-–]", raw_place) if p.strip()]
                norm_first = _normalize_text(parts[0])
                norm_raw = _normalize_text(raw_place)

                if norm_first in KNOWN_CITY_CENTERS:
                    city_hint = parts[0]
                    station_name = parts[-1] if len(parts) > 1 else parts[0]
                elif len(current_stops) == 0:
                    city_hint = current_origin_city
                    station_name = f"Autogara Apetrans {current_origin_city}"
                elif "sosire" in norm_raw or "autogara" in norm_raw:
                    city_hint = current_dest_city
                    station_name = f"Autogara {current_dest_city}"
                else:
                    continue

                station_clean = station_name[0].upper() + station_name[1:] if station_name else city_hint
                current_stops.append({
                    "name": station_clean,
                    "city": city_hint,
                    "time": f"{hh:02d}:{mm:02d}:00",
                })
                continue

            m_route = route_header_re.match(line)
            if m_route and len(line) < 60:
                _flush()
                orig_c = m_route.group(1).strip()
                dest_c = m_route.group(2).strip()
                if _normalize_text(orig_c) in KNOWN_CITY_CENTERS and _normalize_text(dest_c) in KNOWN_CITY_CENTERS:
                    current_route = f"{orig_c} - {dest_c}"
                    current_origin_city = orig_c
                    current_dest_city = dest_c
                    current_stops = []
                else:
                    current_route = None
                    current_origin_city = ""
                    current_dest_city = ""
                    current_stops = []

        _flush()
    except Exception as e:
        print(f"[intercity] Apetrans scrape skipped ({e})", flush=True)

    return trips


def scrape_fany() -> list[dict]:
    """Scrapes route timetables from https://fany.autogari.ro/."""
    print("[intercity] Scraping Fany timetables...", flush=True)
    trips: list[dict] = []
    try:
        resp = requests.get("https://fany.autogari.ro/", headers=HEADERS, timeout=7)
        if resp.status_code != 200:
            return trips

        parser = _TextExtractor()
        parser.feed(resp.text)
        lines = parser.get_lines()

        pair_re = re.compile(r"^([A-Za-zĂÂÎȘȚăâîșț\s]+)\s*[-–]\s*([A-Za-zĂÂÎȘȚăâîșț\s]+)$")
        times_re = re.compile(r"\b(\d{1,2}:\d{2})\b")

        last_pair = None
        for line in lines:
            m_pair = pair_re.match(line)
            if m_pair and len(line) < 55:
                c1, c2 = m_pair.group(1).strip(), m_pair.group(2).strip()
                if _normalize_text(c1) in KNOWN_CITY_CENTERS and _normalize_text(c2) in KNOWN_CITY_CENTERS:
                    last_pair = (c1, c2)
                else:
                    last_pair = None
                continue

            found_times = times_re.findall(line)
            if last_pair and len(found_times) >= 2:
                dep_h, dep_m = map(int, found_times[0].split(":"))
                arr_h, arr_m = map(int, found_times[1].split(":"))
                route_title = f"{last_pair[0]} - {last_pair[1]}"
                code = _make_route_code(route_title, len(trips) + 1)
                trips.append({
                    "operator": "Fany",
                    "route_code": code,
                    "route_name": route_title,
                    "stops": [
                        {"name": f"Autogara {last_pair[0]}", "city": last_pair[0], "time": f"{dep_h:02d}:{dep_m:02d}:00"},
                        {"name": f"Autogara {last_pair[1]}", "city": last_pair[1], "time": f"{arr_h:02d}:{arr_m:02d}:00"},
                    ],
                })
    except Exception as e:
        print(f"[intercity] Fany scrape skipped ({e})", flush=True)

    return trips


class _OsrmResolver:
    def __init__(self, routecache: dict[str, list[list[float]]]):
        self.routecache = routecache
        self.local_alive = True
        self.public_alive = True

    def get_polyline(self, coords: list[tuple[float, float]]) -> list[list[float]]:
        if len(coords) < 2:
            return [[c[0], c[1]] for c in coords]

        coord_str = ";".join(f"{lon:.5f},{lat:.5f}" for lat, lon in coords)
        if coord_str in self.routecache and len(self.routecache[coord_str]) >= 2:
            return self.routecache[coord_str]

        if self.local_alive:
            try:
                url = f"{LOCAL_OSRM_URL}/route/v1/driving/{coord_str}?overview=simplified&geometries=geojson"
                resp = requests.get(url, timeout=2)
                if resp.status_code == 200:
                    routes = resp.json().get("routes", [])
                    if routes and routes[0].get("geometry", {}).get("coordinates"):
                        pts = [[pt[1], pt[0]] for pt in routes[0]["geometry"]["coordinates"]]
                        if len(pts) >= 2:
                            self.routecache[coord_str] = pts
                            return pts
                else:
                    self.local_alive = False
            except Exception:
                self.local_alive = False

        if self.public_alive:
            try:
                url = f"{PUBLIC_OSRM_URL}/route/v1/driving/{coord_str}?overview=simplified&geometries=geojson"
                resp = requests.get(url, headers=HEADERS, timeout=6)
                if resp.status_code == 200:
                    routes = resp.json().get("routes", [])
                    if routes and routes[0].get("geometry", {}).get("coordinates"):
                        pts = [[pt[1], pt[0]] for pt in routes[0]["geometry"]["coordinates"]]
                        if len(pts) >= 2:
                            self.routecache[coord_str] = pts
                            return pts
                elif resp.status_code == 429:
                    self.public_alive = False
            except Exception:
                self.public_alive = False

        return [[lat, lon] for lat, lon in coords]


def collect_coach_gtfs_data() -> dict:
    """Scrapes Apetrans/Fany + manual schedules, geocodes stops, and builds GTFS tables."""
    scraped = []
    scraped.extend(scrape_apetrans())
    scraped.extend(scrape_fany())

    if MANUAL_SCHEDULES_PATH.exists():
        try:
            manual = json.loads(MANUAL_SCHEDULES_PATH.read_text(encoding="utf-8"))
            if isinstance(manual, list):
                scraped.extend(manual)
        except Exception as e:
            print(f"[intercity] Failed reading {MANUAL_SCHEDULES_PATH}: {e}", flush=True)

    existing_keys = {(t["operator"], _normalize_text(t["route_name"]), t["stops"][0]["time"]) for t in scraped if t.get("stops")}
    for seed in SEED_COACH_TRIPS:
        s_key = (seed["operator"], _normalize_text(seed["route_name"]), seed["stops"][0]["time"])
        if s_key not in existing_keys:
            scraped.append(seed)

    print(f"[intercity] Geocoding & building highway geometries for {len(scraped)} coach trips...", flush=True)
    local_by_city = _load_local_city_stops_by_city()
    geocache = _load_json(GEOCACHE_PATH)
    routecache = _load_json(ROUTECACHE_PATH)
    osrm = _OsrmResolver(routecache)

    routes_rows = {}
    stops_rows = {}
    trips_rows = []
    stop_times_rows = []
    shapes_rows = []

    for idx, trip in enumerate(scraped):
        operator = trip.get("operator", "Coach")
        route_name = trip.get("route_name", "Intercity Coach")
        route_code = trip.get("route_code") or _make_route_code(route_name, idx + 1)
        route_id = f"coach_{_slugify(operator)}_{_slugify(route_code)}"

        resolved_stops = []
        for st in trip.get("stops", []):
            coords = resolve_station_coords(st["name"], st.get("city", ""), local_by_city, geocache)
            if not coords:
                continue
            stop_id = f"ic_bus_{_slugify(st['name'])}_{_slugify(st.get('city', ''))}"
            stops_rows[stop_id] = {
                "stop_id": stop_id,
                "stop_name": f"{st['name']} ({operator})",
                "stop_lat": coords[0],
                "stop_lon": coords[1],
            }
            resolved_stops.append({
                "stop_id": stop_id,
                "lat": coords[0],
                "lon": coords[1],
                "time": st["time"],
            })

        if len(resolved_stops) < 2:
            continue

        prev_sec = -1
        for st in resolved_stops:
            h, m, s = map(int, st["time"].split(":"))
            sec = h * 3600 + m * 60 + s
            if sec < prev_sec:
                sec += 86400
            prev_sec = sec
            st["gtfs_time"] = f"{sec // 3600:02d}:{(sec % 3600) // 60:02d}:{sec % 60:02d}"

        routes_rows[route_id] = {
            "route_id": route_id,
            "route_short_name": route_code,
            "route_long_name": f"[{operator}] {route_name}",
            "route_type": 200,
        }

        shape_id = f"shape_{route_id}_{idx + 1}"
        poly = osrm.get_polyline([(s["lat"], s["lon"]) for s in resolved_stops])
        for seq, (lat, lon) in enumerate(poly, start=1):
            shapes_rows.append({
                "shape_id": shape_id,
                "shape_pt_lat": lat,
                "shape_pt_lon": lon,
                "shape_pt_sequence": seq,
            })

        trip_id = f"{route_id}_trip_{idx + 1}"
        trips_rows.append({
            "trip_id": trip_id,
            "route_id": route_id,
            "shape_id": shape_id,
            "direction_id": 0,
        })

        for seq, st in enumerate(resolved_stops, start=1):
            stop_times_rows.append({
                "trip_id": trip_id,
                "arrival_time": st["gtfs_time"],
                "departure_time": st["gtfs_time"],
                "stop_id": st["stop_id"],
                "stop_sequence": seq,
            })

    _save_json(GEOCACHE_PATH, geocache)
    _save_json(ROUTECACHE_PATH, routecache)
    print(f"[intercity] Prepared {len(routes_rows)} coach routes, {len(stops_rows)} stops, {len(trips_rows)} trips.", flush=True)
    return {
        "routes": list(routes_rows.values()),
        "stops": list(stops_rows.values()),
        "trips": trips_rows,
        "stop_times": stop_times_rows,
        "shapes": shapes_rows,
    }


if __name__ == "__main__":
    collect_coach_gtfs_data()