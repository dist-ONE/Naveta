from dataclasses import dataclass, field
import threading
import networkx as nx

from backend.core.config import DEFAULT_CITY, CityConfig, get_city_config
from backend.data.departures import DepartureIndex, build_departure_index
from backend.data.graph import load_graph
from backend.data.gtfs import Network, ServiceCalendar, Timetables, load_calendar, load_network, load_timetables
from backend.data.traffic import Traffic


@dataclass
class LiveState:
    buses: list[dict] = field(default_factory=list)
    velocity_memory: dict[str, float] = field(default_factory=dict)
    traffic: Traffic = field(default_factory=Traffic)


def _load_once(load):
    key = load.__name__

    def get(self):
        if key not in self._loaded:
            with self._lock:
                if key not in self._loaded:
                    self._loaded[key] = load(self)
        return self._loaded[key]

    return property(get)


class CityCache:
    def __init__(self, city: str):
        self.city = city
        self.config: CityConfig = get_city_config(city)
        self.live = LiveState()
        self._loaded: dict = {}
        self._lock = threading.RLock()

    @_load_once
    def graph(self) -> nx.DiGraph:
        return load_graph(self.config)

    @_load_once
    def network(self) -> Network:
        return load_network(self.config, self.graph)

    @_load_once
    def calendar(self) -> ServiceCalendar:
        return load_calendar(self.config)

    @_load_once
    def timetables(self) -> Timetables:
        return load_timetables(self.config, self.network)

    @_load_once
    def departures(self) -> DepartureIndex:
        return build_departure_index(self.network, self.timetables, self.config.is_intercity)


_city_caches: dict[str, CityCache] = {}
_registry_lock = threading.Lock()


def get_city_cache(city: str = DEFAULT_CITY) -> CityCache:
    with _registry_lock:
        if city not in _city_caches:
            _city_caches[city] = CityCache(city)
        return _city_caches[city]


def build_city_cache(city: str) -> CityCache:
    cache = CityCache(city)
    cache.calendar
    cache.departures
    return cache


def publish_city_cache(new_cache: CityCache):
    with _registry_lock:
        old = _city_caches.get(new_cache.city)
        if old is not None:
            new_cache.live = old.live
            new_cache.live.traffic.tracks.clear()
        _city_caches[new_cache.city] = new_cache
    print(f"[{new_cache.city}] Switched to build {new_cache.config.build_id}.")
