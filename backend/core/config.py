from dataclasses import dataclass
import json
from pathlib import Path

from backend.core.storage import BASE_DIR, active_layout, raw_dir

CITIES_CONFIG_PATH = BASE_DIR / "cities.json"

DEFAULT_CITY = "cluj"

# Application constants
TRANSFER_PENALTY_SEC = 240.0
WALK_PENALTY_FACTOR = 1.35
MAX_WALK_DISTANCE_M = 500.0

_FALLBACK_CITIES = {
    "cluj": {
        "name": "Cluj-Napoca",
        "gtfs_static_url": "https://external.gtfs.ro/cluj/CLUJ.zip",
        "vehicle_positions_url": "https://cluj-rt-feed.gtfs.ro/vehiclePositions",
        "trip_updates_url": "https://cluj-rt-feed.gtfs.ro/tripUpdates",
        "timezone": "Europe/Bucharest",
        "center": [46.7712, 23.6236],
        "zoom": 13,
    }
}


@dataclass(frozen=True)
class CityConfig:
    city_id: str
    name: str
    timezone: str
    center: list[float]
    zoom: int
    vehicle_positions_url: str
    trip_updates_url: str
    is_intercity: bool
    build_id: str | None
    gtfs_dir: Path
    db_path: Path
    graph_path: Path
    model_path: Path
    encoder_path: Path


def _build_city_config(city_id: str, raw: dict) -> CityConfig:
    layout = active_layout(city_id)
    return CityConfig(
        city_id=city_id,
        name=raw.get("name", city_id.title()),
        timezone=raw.get("timezone", "Europe/Bucharest"),
        center=raw.get("center", [46.7712, 23.6236]),
        zoom=int(raw.get("zoom", 13)),
        vehicle_positions_url=raw.get("vehicle_positions_url", ""),
        trip_updates_url=raw.get("trip_updates_url", ""),
        is_intercity=bool(raw.get("is_intercity", city_id == "intercity")),
        build_id=layout.build_id,
        gtfs_dir=raw_dir(city_id),
        db_path=layout.db_path,
        graph_path=layout.graph_path,
        model_path=layout.model_path,
        encoder_path=layout.encoder_path,
    )


def get_all_cities() -> dict[str, CityConfig]:
    if CITIES_CONFIG_PATH.exists():
        raw_cities = json.loads(CITIES_CONFIG_PATH.read_text(encoding="utf-8"))
    else:
        raw_cities = _FALLBACK_CITIES
    return {cid: _build_city_config(cid, cfg) for cid, cfg in raw_cities.items()}


def get_city_config(city: str = DEFAULT_CITY) -> CityConfig:
    cities = get_all_cities()
    if city not in cities:
        raise KeyError(f"Unknown city '{city}'. Available: {list(cities.keys())}")
    return cities[city]