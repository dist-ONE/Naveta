from contextlib import closing
import csv
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
import sqlite3
from typing import Any
import networkx as nx

from backend.core.config import CityConfig
from backend.utils.geo import fast_distance, get_1d_route_position

WEEKDAY_COLS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]


@dataclass(frozen=True)
class Network:
    stops: dict[str, dict] = field(default_factory=dict)
    route_names: dict[str, str] = field(default_factory=dict)
    routes_by_name: dict[str, dict] = field(default_factory=dict)
    trips: dict[str, dict] = field(default_factory=dict)
    trip_services: dict[str, str] = field(default_factory=dict)
    route_shapes: dict[str, list[str]] = field(default_factory=dict)
    shape_directions: dict[str, int] = field(default_factory=dict)
    shapes: dict[str, dict] = field(default_factory=dict)

    def route_name_for_trip(self, trip_id: str) -> str:
        trip = self.trips.get(trip_id)
        route_id = trip["route_id"] if trip else trip_id.split("_")[0]
        return self.route_names.get(route_id, route_id).strip()


@dataclass(frozen=True)
class Timetables:
    trips: dict[str, list[dict[str, Any]]] = field(default_factory=dict)
    frequencies: dict[str, list[dict[str, int]]] = field(default_factory=dict)
    stop_routes: dict[str, set[str]] = field(default_factory=dict)
    route_stops: dict[str, list[str]] = field(default_factory=dict)
    schedules: dict[tuple[str, str], list[str]] = field(default_factory=dict)
    minutes: dict[tuple[str, str], list[int]] = field(default_factory=dict)


@dataclass(frozen=True)
class ServiceCalendar:
    weekly: list[dict] = field(default_factory=list)
    added: dict[str, set[str]] = field(default_factory=dict)
    removed: dict[str, set[str]] = field(default_factory=dict)

    def active_service_ids(self, now: datetime) -> set[str] | None:
        if not (self.weekly or self.added or self.removed):
            return None

        today = now.strftime("%Y%m%d")
        weekday_col = WEEKDAY_COLS[now.weekday()]

        runs_today = [row for row in self.weekly if row[weekday_col] == "1"]
        in_range = {
            row["service_id"] for row in runs_today
            if (not row["start_date"] or row["start_date"] <= today)
            and (not row["end_date"] or today <= row["end_date"])
        }
        active = in_range or {row["service_id"] for row in runs_today}

        if today in self.added or today in self.removed:
            active = (active | self.added.get(today, set())) - self.removed.get(today, set())
        elif not active and self.added:
            dates = sorted(self.added)
            same_weekday = [d for d in dates if _weekday(d) == now.weekday()]
            active = set(self.added[(same_weekday or dates)[-1]])

        return active


def _weekday(date: str) -> int | None:
    try:
        return datetime.strptime(date, "%Y%m%d").weekday()
    except ValueError:
        return None


def _parse_seconds(raw_time: str) -> int | None:
    parts = raw_time.strip().split(":")
    if len(parts) != 3:
        return None
    try:
        h, m, s = map(int, parts)
        return h * 3600 + m * 60 + s
    except ValueError:
        return None


def _connect(config: CityConfig):
    return closing(sqlite3.connect(config.db_path, timeout=15.0))


def _rows(conn: sqlite3.Connection, gtfs_dir: Path, table: str, columns: list[str]) -> list[dict]:
    present = {row[1] for row in conn.execute(f"PRAGMA table_info({table})")}
    if present.issuperset(columns):
        cursor = conn.execute(f"SELECT {', '.join(columns)} FROM {table}")
        return [dict(zip(columns, (str(v or "").strip() for v in row))) for row in cursor]

    # Databases built before these columns existed: fall back to the raw feed until the next ETL run.
    path = gtfs_dir / f"{table}.txt"
    if not path.exists():
        return []
    with open(path, "r", encoding="utf-8-sig") as f:
        return [{c: str(row.get(c) or "").strip() for c in columns} for row in csv.DictReader(f)]


def load_network(config: CityConfig, graph: nx.DiGraph) -> Network:
    network = Network(stops={
        stop_id: {
            "id": stop_id,
            "name": node.get("name", f"Station {stop_id}"),
            "lat": node.get("lat"),
            "lon": node.get("lon"),
        }
        for stop_id, node in graph.nodes(data=True)
    })
    if not config.db_path.exists():
        return network

    with _connect(config) as conn:
        for route_id, short_name, long_name, route_type in conn.execute(
            "SELECT route_id, route_short_name, route_long_name, route_type FROM routes"
        ):
            route_id = str(route_id).strip()
            name = str(short_name or "").strip() or str(long_name or "").strip()
            network.route_names[route_id] = name
            if name:
                network.routes_by_name.setdefault(name.upper(), {
                    "route_id": route_id,
                    "name": name,
                    "long_name": str(long_name or "").strip(),
                    "route_type": route_type,
                })

        for trip_id, route_id, shape_id, direction_id in conn.execute(
            "SELECT trip_id, route_id, shape_id, direction_id FROM trips"
        ):
            route_id = str(route_id).strip()
            shape_id = str(shape_id or "").strip()
            direction = int(direction_id) if direction_id is not None else 0
            network.trips[str(trip_id).strip()] = {
                "shape_id": shape_id,
                "direction_id": direction,
                "route_id": route_id,
            }
            if shape_id:
                route_shapes = network.route_shapes.setdefault(route_id, [])
                if shape_id not in route_shapes:
                    route_shapes.append(shape_id)
                network.shape_directions.setdefault(shape_id, direction)

        for row in _rows(conn, config.gtfs_dir, "trips", ["trip_id", "service_id"]):
            if row["trip_id"] and row["service_id"]:
                network.trip_services[row["trip_id"]] = row["service_id"]

        points_by_shape: dict[str, list[list[float]]] = {}
        for shape_id, lat, lon in conn.execute(
            "SELECT shape_id, shape_pt_lat, shape_pt_lon FROM shapes ORDER BY shape_id, shape_pt_sequence"
        ):
            points_by_shape.setdefault(str(shape_id).strip(), []).append([lat, lon])

    for shape_id, points in points_by_shape.items():
        distances = [0.0]
        for a, b in zip(points, points[1:]):
            distances.append(distances[-1] + fast_distance(a, b))
        network.shapes[shape_id] = {"points": points, "distances": distances, "total_length": distances[-1]}

    return network


def load_calendar(config: CityConfig) -> ServiceCalendar:
    calendar = ServiceCalendar()
    if not config.db_path.exists():
        return calendar

    with _connect(config) as conn:
        weekly = _rows(
            conn, config.gtfs_dir, "calendar", ["service_id", *WEEKDAY_COLS, "start_date", "end_date"]
        )
        exceptions = _rows(conn, config.gtfs_dir, "calendar_dates", ["service_id", "date", "exception_type"])

    calendar.weekly.extend(row for row in weekly if row["service_id"])
    for row in exceptions:
        if row["service_id"] and row["date"]:
            by_date = {"1": calendar.added, "2": calendar.removed}.get(row["exception_type"])
            if by_date is not None:
                by_date.setdefault(row["date"], set()).add(row["service_id"])
    return calendar


def _load_frequencies(conn: sqlite3.Connection, gtfs_dir: Path) -> dict[str, list[dict[str, int]]]:
    frequencies: dict[str, list[dict[str, int]]] = {}
    for row in _rows(conn, gtfs_dir, "frequencies", ["trip_id", "start_time", "end_time", "headway_secs"]):
        start_sec = _parse_seconds(row["start_time"])
        end_sec = _parse_seconds(row["end_time"])
        try:
            headway_sec = int(float(row["headway_secs"]))
        except ValueError:
            continue
        if row["trip_id"] and start_sec is not None and end_sec is not None and headway_sec > 0:
            frequencies.setdefault(row["trip_id"], []).append({
                "start_sec": start_sec,
                "end_sec": end_sec,
                "headway_sec": headway_sec,
            })
    return frequencies


def _timetable_stops(network: Network, trip_id: str, sequence: list[tuple], projections: dict) -> list[dict[str, Any]]:
    shape_id = network.trips.get(trip_id, {}).get("shape_id", "")
    shape = network.shapes.get(shape_id)
    result: list[dict[str, Any]] = []
    last_sec: int | None = None

    for _, stop_id, arr_sec, dep_sec in sequence:
        stop = network.stops.get(stop_id)
        if not stop or stop["lat"] is None or stop["lon"] is None:
            continue

        if arr_sec is None and last_sec is not None:
            arr_sec = last_sec + 45
        if dep_sec is None:
            dep_sec = arr_sec
        if arr_sec is None or dep_sec is None:
            continue
        last_sec = dep_sec

        dist_1d = None
        if shape:
            key = (shape_id, stop_id)
            if key not in projections:
                position, offset = get_1d_route_position(
                    shape["points"], shape["distances"], stop["lat"], stop["lon"]
                )
                projections[key] = position if offset <= 120.0 else None
            dist_1d = projections[key]

        result.append({
            "stop_id": stop_id,
            "lat": float(stop["lat"]),
            "lon": float(stop["lon"]),
            "arr_sec": arr_sec,
            "dep_sec": dep_sec,
            "dist_1d": dist_1d,
        })
    return result


def normalize_frequency_stops(stops_seq: list[dict], is_intercity: bool) -> list[dict]:
    """Ensures frequency-template trips have clean, realistic monotonic stop offsets."""
    base_dep = stops_seq[0]["dep_sec"]
    raw_total = stops_seq[-1]["arr_sec"] - base_dep
    max_sane_total = 43200 if is_intercity else 7200

    # If template timestamps are all identical (00:00:00) or span the whole day (e.g. 05:00..23:30),
    # synthesize realistic 120s-per-stop progression
    if raw_total <= 0 or raw_total > max_sane_total:
        normalized = []
        for idx, st in enumerate(stops_seq):
            arr = idx * 120
            dep = arr + (15 if 0 < idx < len(stops_seq) - 1 else 0)
            normalized.append({**st, "arr_sec": arr, "dep_sec": dep})
        return normalized

    normalized = []
    for st in stops_seq:
        normalized.append({
            **st,
            "arr_sec": max(0, st["arr_sec"] - base_dep),
            "dep_sec": max(0, st["dep_sec"] - base_dep),
        })
    return normalized


def load_timetables(config: CityConfig, network: Network) -> Timetables:
    if not config.db_path.exists():
        return Timetables()

    sequences: dict[str, list[tuple[int, str, int | None, int | None]]] = {}
    stop_routes: dict[str, set[str]] = {}
    minutes: dict[tuple[str, str], set[int]] = {}

    with _connect(config) as conn:
        frequencies = _load_frequencies(conn, config.gtfs_dir)
        for trip_id, arrival, departure, stop_id, sequence in conn.execute(
            "SELECT trip_id, arrival_time, departure_time, stop_id, stop_sequence FROM stop_times"
        ):
            route_name = network.route_name_for_trip(trip_id) if trip_id else ""
            if not stop_id or not route_name:
                continue

            stop_routes.setdefault(stop_id, set()).add(route_name)
            arr_sec = _parse_seconds(arrival or departure or "")
            dep_sec = _parse_seconds(departure or arrival or "")
            if dep_sec is not None:
                minutes.setdefault((route_name.lower(), stop_id), set()).add(dep_sec // 60 % 1440)
            sequences.setdefault(trip_id, []).append((sequence, stop_id, arr_sec, dep_sec))

    trips: dict[str, list[dict[str, Any]]] = {}
    longest_trip: dict[str, list[tuple]] = {}
    projections: dict[tuple[str, str], float | None] = {}

    for trip_id, sequence in sequences.items():
        sequence.sort(key=lambda entry: entry[0])
        route_name = network.route_name_for_trip(trip_id)

        stops = _timetable_stops(network, trip_id, sequence, projections)
        if len(stops) >= 2:
            trips[trip_id] = stops

        key = route_name.lower()
        if len(sequence) > len(longest_trip.get(key, [])):
            longest_trip[key] = sequence

    sorted_minutes = {key: sorted(values) for key, values in minutes.items()}
    return Timetables(
        trips=trips,
        frequencies=frequencies,
        stop_routes=stop_routes,
        route_stops={
            route: list(dict.fromkeys(stop_id for _, stop_id, _, _ in sequence))
            for route, sequence in longest_trip.items()
        },
        schedules={
            key: [f"{m // 60:02d}:{m % 60:02d}" for m in values] for key, values in sorted_minutes.items()
        },
        minutes=sorted_minutes,
    )
