from bisect import bisect_right
from dataclasses import dataclass
from datetime import datetime, timedelta

from backend.data.departures import DAY_SEC, DepartureIndex, Pattern
from backend.data.gtfs import ServiceCalendar
from backend.data.traffic import Traffic

MAX_RIDES = 6
TRANSFER_BUFFER_SEC = 120
MIN_RIDE_FACTOR = 0.4


@dataclass(frozen=True)
class Walk:
    from_stop: str
    to_stop: str
    seconds: float


@dataclass(frozen=True)
class Ride:
    pattern: Pattern
    trip: int
    day: int
    board: int
    alight: int
    departure: float
    arrival: float


@dataclass(frozen=True)
class Journey:
    legs: list[Walk | Ride]
    departure: float
    arrival: float

    @property
    def rides(self) -> list[Ride]:
        return [leg for leg in self.legs if isinstance(leg, Ride)]

    @property
    def walk_seconds(self) -> float:
        return sum(leg.seconds for leg in self.legs if isinstance(leg, Walk))


class JourneySearch:
    def __init__(
        self, index: DepartureIndex, calendar: ServiceCalendar, traffic: Traffic, now: datetime,
        start_at: float | None = None, until: float | None = None,
    ):
        self.index = index
        self.traffic = traffic
        self.now_epoch = now.timestamp()
        self.now_sec = now.hour * 3600 + now.minute * 60 + now.second
        self.start_sec = max(self.now_sec, self.seconds(start_at)) if start_at else self.now_sec
        last_day = int(max(self.start_sec, self.seconds(until or 0))) // DAY_SEC + 1
        self._active = {
            day: calendar.active_service_ids(now + timedelta(days=day)) for day in range(-1, last_day + 1)
        }
        self._days_by_service: dict[str, list[int]] = {}

    def seconds(self, epoch: float) -> float:
        return epoch - self.now_epoch + self.now_sec

    def epoch(self, seconds: float) -> float:
        return seconds - self.now_sec + self.now_epoch

    def start_latest(self, origin: str, destination: str, deadline_sec: float) -> bool:
        def arrives(start_sec: float) -> bool:
            self.start_sec = start_sec
            journeys = [*self.fastest(origin, destination), self.walk_only(origin, destination)]
            return any(journey and journey.arrival <= deadline_sec for journey in journeys)

        earliest, latest = self.start_sec, deadline_sec
        if not arrives(earliest):
            return False
        while latest - earliest > 60:
            middle = (earliest + latest) / 2
            if arrives(middle):
                earliest = middle
            else:
                latest = middle
        self.start_sec = earliest
        return True

    def days_for(self, service_id: str) -> list[int]:
        if service_id not in self._days_by_service:
            self._days_by_service[service_id] = [
                day for day, active in self._active.items()
                if active is None or not service_id or service_id in active
            ]
        return self._days_by_service[service_id]

    def next_ride(self, pattern: Pattern, board: int, alight: int, ready_sec: float) -> Ride | None:
        found = pattern.next_trip(board, ready_sec, self.days_for(pattern.service_id))
        return self._ride(pattern, *found, board, alight) if found else None

    def _ride(self, pattern: Pattern, trip: int, day: int, board: int, alight: int) -> Ride:
        offset = day * DAY_SEC
        departure = pattern.departures[board][trip] + offset
        scheduled = pattern.arrivals[alight][trip] + offset - departure
        delay = 0.0
        if self.traffic.delays:
            lead_sec = departure - self.now_sec
            stops = pattern.stops
            delay = sum(
                self.traffic.delay(stops[i], stops[i + 1], self.now_epoch, lead_sec) for i in range(board, alight)
            )
        return Ride(pattern, trip, day, board, alight, departure, departure + _with_delay(scheduled, delay))

    def _reachable_on_foot(self, stop_id: str) -> dict[str, float]:
        return {stop_id: 0.0, **dict(self.index.footpaths.get(stop_id, ()))}

    def walk_only(self, origin: str, destination: str) -> Journey | None:
        seconds = self._reachable_on_foot(origin).get(destination)
        if seconds is None:
            return None
        return Journey([Walk(origin, destination, seconds)], self.start_sec, self.start_sec + seconds)

    def direct(self, origin: str, destination: str) -> list[Journey]:
        egress = self._reachable_on_foot(destination)
        best: dict[str, Journey] = {}
        for board_stop, access_sec in self._reachable_on_foot(origin).items():
            for pattern_id, board in self.index.by_stop.get(board_stop, ()):
                pattern = self.index.patterns[pattern_id]
                exits = [i for i in range(board + 1, len(pattern.stops)) if pattern.stops[i] in egress]
                if not exits or not (found := pattern.next_trip(
                    board, self.start_sec + access_sec, self.days_for(pattern.service_id)
                )):
                    continue
                for alight in exits:
                    ride = self._ride(pattern, *found, board, alight)
                    journey = self._journey([ride], origin, destination)
                    known = best.get(pattern.route_name)
                    if known is None or (journey.arrival, journey.walk_seconds) < (known.arrival, known.walk_seconds):
                        best[pattern.route_name] = journey
        return list(best.values())

    def fastest(self, origin: str, destination: str, avoid: frozenset[str] = frozenset()) -> list[Journey]:
        egress = self._reachable_on_foot(destination)
        ready = {stop: self.start_sec + walk for stop, walk in self._reachable_on_foot(origin).items()}
        came_from: list[dict[str, str]] = [{}]
        boarded: list[dict[str, tuple]] = [{}]
        best_arrival: dict[str, float] = {}
        best_ready = dict(ready)
        best_total = float("inf")
        journeys: list[Journey] = []

        for _ in range(MAX_RIDES):
            queue: dict[int, int] = {}
            for stop in ready:
                for pattern_id, position in self.index.by_stop.get(stop, ()):
                    if position < queue.get(pattern_id, len(self.index.patterns[pattern_id].stops) - 1):
                        queue[pattern_id] = position

            rides: dict[str, tuple] = {}
            arrivals: dict[str, float] = {}
            final_stop = None
            for pattern_id, start in queue.items():
                pattern = self.index.patterns[pattern_id]
                days = self.days_for(pattern.service_id)
                if not days or pattern.route_name in avoid:
                    continue
                for ride_key, stop, arrival in self._scan(pattern, start, days, ready):
                    if arrival >= best_total or arrival >= best_arrival.get(stop, float("inf")):
                        continue
                    best_arrival[stop] = arrivals[stop] = arrival
                    rides[stop] = ride_key
                    if stop in egress and arrival + egress[stop] < best_total:
                        best_total = arrival + egress[stop]
                        final_stop = stop

            boarded.append(rides)
            if final_stop is not None:
                journeys.append(self._trace(origin, destination, final_stop, boarded, came_from))

            ready, links = {}, {}
            for stop, arrival in arrivals.items():
                for other, walk in [(stop, 0.0), *self.index.footpaths.get(stop, ())]:
                    ready_at = arrival + TRANSFER_BUFFER_SEC + walk
                    if ready_at < best_ready.get(other, float("inf")) and ready_at < best_total:
                        best_ready[other] = ready[other] = ready_at
                        links[other] = stop
            came_from.append(links)
            if not ready:
                break
        return journeys

    def _scan(self, pattern: Pattern, start: int, days: list[int], ready: dict[str, float]):
        has_traffic = bool(self.traffic.delays)
        current: tuple[int, int] | None = None
        board = departure = 0
        offset = delay = 0.0
        for position in range(start, len(pattern.stops)):
            stop = pattern.stops[position]
            if current is not None:
                trip, day = current
                if has_traffic:
                    delay += self.traffic.delay(
                        pattern.stops[position - 1], stop, self.now_epoch, departure - self.now_sec
                    )
                scheduled = pattern.arrivals[position][trip] + offset - departure
                yield (pattern, trip, day, board, position), stop, departure + _with_delay(scheduled, delay)

            ready_at = ready.get(stop)
            if ready_at is None:
                continue
            if current is not None and ready_at > pattern.departures[position][current[0]] + offset:
                continue
            found = pattern.next_trip(position, ready_at, days)
            if found is not None and found != current:
                current = found
                board = position
                offset = found[1] * DAY_SEC
                departure = pattern.departures[position][found[0]] + offset
                delay = 0.0

    def _trace(self, origin: str, destination: str, stop: str, boarded: list, came_from: list) -> Journey:
        rides: list[Ride] = []
        for round_number in range(len(boarded) - 1, 0, -1):
            ride = self._ride(*boarded[round_number][stop])
            rides.append(ride)
            stop = came_from[round_number - 1].get(ride.pattern.stops[ride.board], "")
        rides.reverse()
        return self._journey(self._leave_later(rides), origin, destination)

    def _leave_later(self, rides: list[Ride]) -> list[Ride]:
        result = [rides[-1]]
        for ride in reversed(rides[:-1]):
            following = result[0]
            walk = self._walk_between(ride.pattern.stops[ride.alight], following.pattern.stops[following.board])
            limit = following.departure - TRANSFER_BUFFER_SEC - walk
            result.insert(0, self._latest_before(ride, limit))
        return result

    def _latest_before(self, ride: Ride, limit: float) -> Ride:
        pattern = ride.pattern
        for day in reversed(self.days_for(pattern.service_id)):
            for trip in range(bisect_right(pattern.departures[ride.board], limit - day * DAY_SEC) - 1, -1, -1):
                later = self._ride(pattern, trip, day, ride.board, ride.alight)
                if later.departure <= ride.departure:
                    break
                if later.arrival <= limit:
                    return later
        return ride

    def _walk_between(self, a: str, b: str) -> float:
        return self._reachable_on_foot(a)[b]

    def _journey(self, rides: list[Ride], origin: str, destination: str) -> Journey:
        legs: list[Walk | Ride] = []
        at = origin
        for ride in rides:
            board_stop = ride.pattern.stops[ride.board]
            if board_stop != at:
                legs.append(Walk(at, board_stop, self._walk_between(at, board_stop)))
            legs.append(ride)
            at = ride.pattern.stops[ride.alight]
        departure = rides[0].departure - (legs[0].seconds if isinstance(legs[0], Walk) else 0.0)
        arrival = rides[-1].arrival
        if at != destination:
            legs.append(Walk(at, destination, self._walk_between(at, destination)))
            arrival += legs[-1].seconds
        return Journey(legs, departure, arrival)


def _with_delay(scheduled_sec: float, delay_sec: float) -> float:
    return max(scheduled_sec * MIN_RIDE_FACTOR, scheduled_sec + delay_sec)
