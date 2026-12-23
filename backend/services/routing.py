from datetime import datetime
from typing import Any
import pytz

from backend.core.config import DEFAULT_CITY, TRANSFER_PENALTY_SEC, WALK_PENALTY_FACTOR
from backend.data.cache import CityCache, get_city_cache
from backend.services.journeys import Journey, JourneySearch, Ride, Walk
from backend.services.transit import slice_shape_for_stops

MAX_OPTIONS = 6
MAX_EXTRA_ARRIVAL_SEC = 5400
ALTERNATIVE_LINE_WINDOW_SEC = 1800


def _format_hhmm(seconds: float) -> str:
    minutes = int(seconds) % 86400 // 60
    return f"{minutes // 60:02d}:{minutes % 60:02d}"


def _is_next_day(seconds: float) -> bool:
    return seconds >= 86400


def _minutes(seconds: float) -> int:
    return max(1, round(seconds / 60.0))


def _score(journey: Journey) -> float:
    transfers = max(0, len(journey.rides) - 1)
    return journey.arrival + transfers * TRANSFER_PENALTY_SEC + journey.walk_seconds * (WALK_PENALTY_FACTOR - 1.0)


def _lines(journey: Journey) -> tuple[str, ...]:
    return tuple(ride.pattern.route_name for ride in journey.rides)


def _find_journeys(cache: CityCache, search: JourneySearch, origin: str, destination: str) -> list[Journey]:
    fastest = search.fastest(origin, destination)
    found = [*search.direct(origin, destination), *fastest]
    if walk := search.walk_only(origin, destination):
        found.append(walk)
    if fastest:
        found.extend(search.fastest(origin, destination, avoid=frozenset(_lines(min(fastest, key=_score)))))
    if not found:
        return []

    by_lines: dict[tuple[str, ...], Journey] = {}
    for journey in sorted(found, key=_score):
        by_lines.setdefault(_lines(journey), journey)
    ranked = list(by_lines.values())
    if not cache.config.is_intercity:
        latest = min(journey.arrival for journey in ranked) + MAX_EXTRA_ARRIVAL_SEC
        ranked = [journey for journey in ranked if journey.arrival <= latest]
    return ranked[:MAX_OPTIONS]


def _alternative_lines(cache: CityCache, search: JourneySearch, ride: Ride) -> list[str]:
    stops = ride.pattern.stops
    alight_stop = stops[ride.alight]
    departures: dict[str, float] = {}
    for pattern_id, board in cache.departures.by_stop.get(stops[ride.board], ()):
        pattern = cache.departures.patterns[pattern_id]
        name = pattern.route_name
        if name == ride.pattern.route_name or alight_stop not in pattern.stops[board + 1:]:
            continue
        other = search.next_ride(pattern, board, pattern.stops.index(alight_stop, board + 1), ride.departure)
        if other and other.departure <= ride.departure + ALTERNATIVE_LINE_WINDOW_SEC:
            departures[name] = min(other.departure, departures.get(name, float("inf")))
    return sorted(departures, key=lambda name: (departures[name], name))[:3]


def _walk_leg(cache: CityCache, walk: Walk, start_sec: float) -> dict[str, Any]:
    stops = [dict(cache.network.stops[stop_id]) for stop_id in (walk.from_stop, walk.to_stop)]
    return {
        "type": "walk",
        "route_name": "Walk",
        "alternative_lines": [],
        "stops": stops,
        "shape": [[s["lat"], s["lon"]] for s in stops],
        "departure_time": _format_hhmm(start_sec),
        "arrival_time": _format_hhmm(start_sec + walk.seconds),
        "duration_minutes": _minutes(walk.seconds),
        "is_next_day": _is_next_day(start_sec),
    }


def _ride_leg(cache: CityCache, search: JourneySearch, ride: Ride, city: str) -> dict[str, Any]:
    name = ride.pattern.route_name
    stops = [dict(cache.network.stops[stop_id]) for stop_id in ride.pattern.stops[ride.board:ride.alight + 1]]
    return {
        "type": "bus",
        "route_name": name,
        "alternative_lines": [name, *_alternative_lines(cache, search, ride)],
        "stops": stops,
        "shape": slice_shape_for_stops(name, stops, city=city),
        "departure_time": _format_hhmm(ride.departure),
        "arrival_time": _format_hhmm(ride.arrival),
        "duration_minutes": _minutes(ride.arrival - ride.departure),
        "is_next_day": _is_next_day(ride.departure),
    }


def _to_option(cache: CityCache, search: JourneySearch, journey: Journey, city: str) -> dict[str, Any]:
    legs: list[dict[str, Any]] = []
    route: list[str] = []
    clock = journey.departure
    for leg in journey.legs:
        if isinstance(leg, Walk):
            legs.append(_walk_leg(cache, leg, clock))
            clock += leg.seconds
        else:
            legs.append(_ride_leg(cache, search, leg, city))
            clock = leg.arrival
        ids = [stop["id"] for stop in legs[-1]["stops"]]
        route.extend(ids[1:] if route and route[-1] == ids[0] else ids)

    transfers = max(0, len(journey.rides) - 1)
    return {
        "route": route,
        "legs": legs,
        "ml_eta_minutes": _minutes(journey.arrival - journey.departure),
        "departure_time": _format_hhmm(journey.departure),
        "arrival_time": _format_hhmm(journey.arrival),
        "departure_at": round(search.epoch(journey.departure)),
        "arrival_at": round(search.epoch(journey.arrival)),
        "is_next_day": _is_next_day(journey.departure),
        "wait_minutes": max(0, round((journey.departure - search.now_sec) / 60.0)),
        "transfers_count": transfers,
        "is_direct": transfers == 0,
    }


def find_optimal_transit_route(
    start_stop: str, end_stop: str, city: str = DEFAULT_CITY,
    depart_at: float | None = None, arrive_by: float | None = None,
):
    cache = get_city_cache(city)
    origin = str(start_stop).strip()
    destination = str(end_stop).strip()
    stops = cache.network.stops
    if origin not in stops or destination not in stops or origin == destination:
        return None

    now = datetime.now(pytz.timezone(cache.config.timezone))
    search = JourneySearch(cache.departures, cache.calendar, cache.live.traffic, now, depart_at, arrive_by)
    deadline = search.seconds(arrive_by) if arrive_by else float("inf")
    if arrive_by and not search.start_latest(origin, destination, deadline):
        return None
    options = [
        _to_option(cache, search, journey, city)
        for journey in _find_journeys(cache, search, origin, destination)
        if journey.arrival <= deadline
    ]
    return {**options[0], "options": options} if options else None
