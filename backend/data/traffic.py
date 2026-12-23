from dataclasses import dataclass, field
import time

MAX_PING_GAP_SEC = 180
MAX_ROUTE_OFFSET_M = 100.0
MAX_SPEED_M_S = 25.0
MAX_BACKTRACK_M = 60.0
STOP_CLEARANCE_M = 30.0
MAX_SEGMENT_SEC = 900.0
MAX_DELAY_SEC = 300.0
SMOOTHING = 0.5
HALF_LIFE_SEC = 900.0
EXPIRY_SEC = 7200.0


@dataclass
class Track:
    distance: float
    timestamp: float
    stop_index: int | None = None
    passed_at: float = 0.0


@dataclass
class Traffic:
    delays: dict[tuple[str, str], tuple[float, float]] = field(default_factory=dict)
    tracks: dict[str, Track] = field(default_factory=dict)

    def delay(self, u: str, v: str, now: float, lead_sec: float = 0.0) -> float:
        entry = self.delays.get((u, v))
        if entry is None:
            return 0.0
        delay_sec, measured_at = entry
        age = max(0.0, now - measured_at) + max(0.0, lead_sec)
        return delay_sec * 0.5 ** (age / HALF_LIFE_SEC) if age < EXPIRY_SEC else 0.0

    def observe(self, buses: list[dict], timetables: dict[str, list[dict]]) -> list[tuple]:
        segments: list[tuple] = []
        for bus in buses:
            if bus.get("is_simulated") or bus.get("distance1D") is None or bus["distToRoute"] > MAX_ROUTE_OFFSET_M:
                continue
            stops = timetables.get(bus["trip_id"])
            if stops:
                segments.extend(self._advance(bus["trip_id"], stops, bus["distance1D"], bus["timestamp"]))
        self._expire(time.time())
        return segments

    def _advance(self, trip_id: str, stops: list[dict], distance: float, timestamp: float) -> list[tuple]:
        track = self.tracks.get(trip_id)
        if track is not None and timestamp <= track.timestamp:
            return []

        if track is None or not self._is_plausible(track, distance, timestamp):
            self.tracks[trip_id] = Track(distance, timestamp)
            return []

        segments = []
        moved = distance - track.distance
        for i, stop in enumerate(stops):
            if stop["dist_1d"] is None:
                continue
            mark = stop["dist_1d"] + STOP_CLEARANCE_M
            if not track.distance < mark <= distance:
                continue
            passed_at = track.timestamp + (timestamp - track.timestamp) * (mark - track.distance) / moved
            if track.stop_index == i - 1:
                seconds = passed_at - track.passed_at
                if 0 < seconds <= MAX_SEGMENT_SEC:
                    scheduled = stop["dep_sec"] - stops[i - 1]["dep_sec"]
                    self._record(stops[i - 1]["stop_id"], stop["stop_id"], seconds - scheduled, passed_at)
                    segments.append((trip_id, stops[i - 1]["stop_id"], stop["stop_id"], seconds, int(passed_at)))
            track.stop_index = i
            track.passed_at = passed_at

        track.distance = max(track.distance, distance)
        track.timestamp = timestamp
        return segments

    @staticmethod
    def _is_plausible(track: Track, distance: float, timestamp: float) -> bool:
        elapsed = timestamp - track.timestamp
        moved = distance - track.distance
        return elapsed <= MAX_PING_GAP_SEC and -MAX_BACKTRACK_M <= moved <= elapsed * MAX_SPEED_M_S

    def _record(self, u: str, v: str, delay_sec: float, measured_at: float):
        delay_sec = max(-MAX_DELAY_SEC, min(MAX_DELAY_SEC, delay_sec))
        expected = self.delay(u, v, measured_at)
        self.delays[(u, v)] = (expected + SMOOTHING * (delay_sec - expected), measured_at)

    def _expire(self, now: float):
        for trip_id in [t for t, track in self.tracks.items() if now - track.timestamp > MAX_PING_GAP_SEC]:
            del self.tracks[trip_id]
        for edge in [e for e, (_, measured_at) in self.delays.items() if now - measured_at > EXPIRY_SEC]:
            del self.delays[edge]
