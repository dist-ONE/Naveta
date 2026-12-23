from bisect import bisect_left
from collections import defaultdict
from dataclasses import dataclass, field

from backend.core.config import MAX_WALK_DISTANCE_M
from backend.data.gtfs import Network, Timetables, normalize_frequency_stops
from backend.utils.geo import fast_distance

DAY_SEC = 86400
INTERCITY_TRANSFER_RADIUS_M = 5000.0
WALK_SPEED_M_S = 1.3
MIN_HEADWAY_SEC = 120


@dataclass
class Pattern:
    route_name: str
    service_id: str
    stops: tuple[str, ...]
    departures: list[list[int]] = field(default_factory=list)
    arrivals: list[list[int]] = field(default_factory=list)

    def next_trip(self, position: int, ready_sec: float, days: list[int]) -> tuple[int, int] | None:
        times = self.departures[position]
        best: tuple[int, int] | None = None
        best_departure = float("inf")
        for day in days:
            offset = day * DAY_SEC
            trip = bisect_left(times, ready_sec - offset)
            if trip < len(times) and times[trip] + offset < best_departure:
                best_departure = times[trip] + offset
                best = (trip, day)
        return best


@dataclass(frozen=True)
class DepartureIndex:
    patterns: list[Pattern]
    by_stop: dict[str, list[tuple[int, int]]]
    footpaths: dict[str, list[tuple[str, float]]]


def _monotonic(stops: list[dict]) -> tuple[list[int], list[int]]:
    arrivals, departures = [], []
    previous, shift = None, 0
    for stop in stops:
        arrival, departure = stop["arr_sec"] + shift, stop["dep_sec"] + shift
        if previous is not None and arrival < previous - DAY_SEC // 2:
            shift += DAY_SEC
            arrival, departure = arrival + DAY_SEC, departure + DAY_SEC
        if previous is not None:
            arrival = max(arrival, previous)
        previous = max(arrival, departure)
        arrivals.append(arrival)
        departures.append(previous)
    return arrivals, departures


def _expand(trip_id: str, stops: list[dict], timetables: Timetables, is_intercity: bool):
    windows = timetables.frequencies.get(trip_id)
    if not windows:
        yield _monotonic(stops)
        return
    arrivals, departures = _monotonic(normalize_frequency_stops(stops, is_intercity))
    for window in windows:
        headway = max(MIN_HEADWAY_SEC, window["headway_sec"])
        for start in range(window["start_sec"], window["end_sec"] + 1, headway):
            yield [t + start for t in arrivals], [t + start for t in departures]


def _split_overtaking(trips: list[tuple[list[int], list[int]]]) -> list[list[tuple[list[int], list[int]]]]:
    groups: list[list[tuple[list[int], list[int]]]] = []
    for trip in sorted(trips, key=lambda t: (t[1], t[0])):
        for group in groups:
            last = group[-1]
            if all(a <= b for a, b in zip(last[1], trip[1])) and all(a <= b for a, b in zip(last[0], trip[0])):
                group.append(trip)
                break
        else:
            groups.append([trip])
    return groups


def _build_footpaths(stops: dict[str, dict], radius_m: float) -> dict[str, list[tuple[str, float]]]:
    lat_step = radius_m / 111000.0 * 1.15
    lon_step = radius_m / 75000.0 * 1.15
    located = {
        stop_id: (stop["lat"], stop["lon"]) for stop_id, stop in stops.items() if stop["lat"] and stop["lon"]
    }
    cells: dict[tuple[int, int], list[str]] = defaultdict(list)
    for stop_id, (lat, lon) in located.items():
        cells[(int(lat / lat_step), int(lon / lon_step))].append(stop_id)

    footpaths: dict[str, list[tuple[str, float]]] = {}
    for stop_id, (lat, lon) in located.items():
        row, col = int(lat / lat_step), int(lon / lon_step)
        nearby = []
        for r in range(row - 1, row + 2):
            for c in range(col - 1, col + 2):
                for other in cells.get((r, c), ()):
                    if other == stop_id:
                        continue
                    distance = fast_distance((lat, lon), located[other])
                    if distance <= radius_m:
                        nearby.append((other, walk_seconds(distance)))
        footpaths[stop_id] = sorted(nearby, key=lambda entry: entry[1])
    return footpaths


def walk_seconds(distance_m: float) -> float:
    return max(15.0, distance_m / WALK_SPEED_M_S)


def build_departure_index(network: Network, timetables: Timetables, is_intercity: bool) -> DepartureIndex:
    grouped: dict[tuple[str, str, tuple[str, ...]], list[tuple[list[int], list[int]]]] = defaultdict(list)
    for trip_id, stops in timetables.trips.items():
        key = (
            network.route_name_for_trip(trip_id),
            network.trip_services.get(trip_id, ""),
            tuple(stop["stop_id"] for stop in stops),
        )
        grouped[key].extend(_expand(trip_id, stops, timetables, is_intercity))

    patterns: list[Pattern] = []
    by_stop: dict[str, list[tuple[int, int]]] = defaultdict(list)
    for (route_name, service_id, stops), trips in grouped.items():
        for group in _split_overtaking(trips):
            for position, stop_id in enumerate(stops):
                by_stop[stop_id].append((len(patterns), position))
            patterns.append(Pattern(
                route_name=route_name,
                service_id=service_id,
                stops=stops,
                arrivals=[list(times) for times in zip(*(arrivals for arrivals, _ in group))],
                departures=[list(times) for times in zip(*(departures for _, departures in group))],
            ))

    radius = INTERCITY_TRANSFER_RADIUS_M if is_intercity else MAX_WALK_DISTANCE_M
    return DepartureIndex(patterns, dict(by_stop), _build_footpaths(network.stops, radius))
