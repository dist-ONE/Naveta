import time
from typing import Optional
from fastapi import APIRouter, Depends, HTTPException

from backend.core.config import DEFAULT_CITY, get_all_cities
from backend.data.cache import get_city_cache
from backend.services.routing import find_optimal_transit_route
from backend.services.transit import (
    get_etas_for_stop,
    get_line_details,
    get_route_shapes_from_db,
    slice_shape_for_stops,
)

router = APIRouter()

MAX_PLAN_AHEAD_SEC = 3 * 86400


def resolve_city(city: str = DEFAULT_CITY) -> str:
    if city not in get_all_cities():
        raise HTTPException(status_code=404, detail=f"Unknown city '{city}'.")
    return city


@router.get("/cities")
def list_cities():
    cities = []
    for city_id, cfg in get_all_cities().items():
        cities.append({
            "id": city_id,
            "name": cfg.name,
            "timezone": cfg.timezone,
            "center": cfg.center,
            "zoom": cfg.zoom,
            "has_live_tracking": bool(cfg.vehicle_positions_url),
            "is_intercity": cfg.is_intercity,
            "is_ready": cfg.graph_path.exists() and cfg.db_path.exists(),
        })
    return {"default_city": DEFAULT_CITY, "cities": cities}


@router.get("/stops")
def get_all_stops(city: str = Depends(resolve_city)):
    cache = get_city_cache(city)
    stops = []
    for node_id, data in cache.graph.nodes(data=True):
        stops.append({
            "id": node_id,
            "name": data.get("name"),
            "lat": data.get("lat"),
            "lon": data.get("lon"),
        })
    return {"city": city, "stops": stops}


@router.get("/route")
def get_fastest_route(
    start_stop: str,
    end_stop: str,
    depart_at: Optional[float] = None,
    arrive_by: Optional[float] = None,
    city: str = Depends(resolve_city),
):
    if max(depart_at or 0, arrive_by or 0) > time.time() + MAX_PLAN_AHEAD_SEC:
        raise HTTPException(status_code=422, detail="Trips can be planned up to 3 days ahead.")
    result = find_optimal_transit_route(start_stop, end_stop, city=city, depart_at=depart_at, arrive_by=arrive_by)
    if not result:
        raise HTTPException(status_code=404, detail="No trips found between these stations in the time requested.")
    return result


@router.get("/live_buses")
def api_get_live_buses(route_name: Optional[str] = None, city: str = Depends(resolve_city)):
    cache = get_city_cache(city)
    buses = cache.live.buses
    if route_name:
        filtered_buses = [
            b for b in buses
            if str(b.get("route_name", "")).lower() == route_name.lower()
        ]
        return {"city": city, "buses": filtered_buses}
    return {"city": city, "buses": buses}


@router.get("/etas")
def api_get_etas(stop_id: str, city: str = Depends(resolve_city)):
    if not stop_id:
        raise HTTPException(status_code=400, detail="Missing stop_id")
    etas = get_etas_for_stop(stop_id, city=city)
    return {"city": city, "stop_id": stop_id, "etas": etas}


@router.get("/shapes/{shape_id}")
def get_shape(shape_id: str, city: str = Depends(resolve_city)):
    cache = get_city_cache(city)
    if shape_id not in cache.network.shapes:
        raise HTTPException(status_code=404, detail="Shape not found")

    shape_data = cache.network.shapes[shape_id]
    return {
        "shape": shape_data["points"],
        "distances": shape_data["distances"],
        "totalLength": shape_data["total_length"],
    }


@router.get("/route_shapes/{route_name}")
def get_route_shapes(route_name: str, city: str = Depends(resolve_city)):
    shapes = get_route_shapes_from_db(route_name, city=city)
    return {"city": city, "shapes": shapes}


@router.get("/line_details/{route_name}")
def api_get_line_details(route_name: str, city: str = Depends(resolve_city)):
    return get_line_details(route_name, city=city)


@router.get("/route_geometry")
def get_route_geometry(route_name: str, start_stop: str, end_stop: str, city: str = Depends(resolve_city)):
    cache = get_city_cache(city)
    s1 = cache.network.stops.get(str(start_stop).strip())
    s2 = cache.network.stops.get(str(end_stop).strip())
    if not s1 or not s2:
        return {"shape": []}
    sliced = slice_shape_for_stops(route_name, [s1, s2], city=city)
    return {"shape": sliced}


@router.get("/routes")
def get_all_routes(city: str = Depends(resolve_city)):
    cache = get_city_cache(city)
    return {"city": city, "routes": list(cache.network.routes_by_name.values())}


@router.get("/debug/live_routes")
def debug_live_routes(city: str = Depends(resolve_city)):
    cache = get_city_cache(city)
    buses = cache.live.buses
    known_names = {v.upper() for v in cache.network.route_names.values()}
    counts = {}
    unmapped = []
    for b in buses:
        r_name = str(b.get("route_name", ""))
        counts[r_name] = counts.get(r_name, 0) + 1
        if r_name.upper() not in known_names:
            unmapped.append({
                "route_name": r_name,
                "raw_route_id": b.get("raw_route_id"),
                "trip_id": b.get("trip_id"),
                "vehicle_id": b.get("vehicle_id"),
                "vehicle_label": b.get("vehicle_label"),
            })
    return {
        "city": city,
        "total_buses": len(buses),
        "counts_by_route": dict(sorted(counts.items())),
        "unmapped_sample": unmapped[:15],
    }