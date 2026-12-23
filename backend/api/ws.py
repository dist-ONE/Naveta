import asyncio
from contextlib import asynccontextmanager, closing
from fastapi import APIRouter, FastAPI, WebSocket, WebSocketDisconnect

from backend.core import storage
from backend.core.config import DEFAULT_CITY, get_all_cities
from backend.data.cache import build_city_cache, get_city_cache, publish_city_cache
from backend.services.prediction import load_all_models, load_models
from backend.services.transit import get_live_buses
from backend.utils.geo import get_1d_route_position

router = APIRouter()


class ConnectionManager:
    def __init__(self):
        self.active_connections: dict[str, list[WebSocket]] = {}

    async def connect(self, websocket: WebSocket, city: str):
        await websocket.accept()
        self.active_connections.setdefault(city, []).append(websocket)

    def disconnect(self, websocket: WebSocket, city: str):
        conns = self.active_connections.get(city, [])
        if websocket in conns:
            conns.remove(websocket)

    async def broadcast(self, city: str, message: dict):
        for connection in list(self.active_connections.get(city, [])):
            try:
                await connection.send_json(message)
            except Exception:
                self.disconnect(connection, city)


manager = ConnectionManager()


def _log_segments(city: str, rows: list[tuple]):
    try:
        with closing(storage.connect_traversals_db(city)) as conn, conn:
            conn.executemany(
                "INSERT INTO segment_times (trip_id, prev_stop, current_stop, time_taken, timestamp) VALUES (?, ?, ?, ?, ?)",
                rows,
            )
    except Exception as e:
        print(f"[{city}] Logging error: {e}")


async def city_background_updater(city: str):
    while True:
        try:
            published = await asyncio.to_thread(storage.current_build_id, city)
            if published and published != get_city_cache(city).config.build_id:
                new_cache = await asyncio.to_thread(build_city_cache, city)
                publish_city_cache(new_cache)
                await asyncio.to_thread(load_models, city, new_cache.config)

            cache = get_city_cache(city)
            buses = await asyncio.to_thread(get_live_buses, city)

            for bus in buses:
                trip = bus["trip_id"]
                raw_speed = bus.get("speed_m_s") or 0.0

                if trip in cache.live.velocity_memory:
                    prev_speed = cache.live.velocity_memory[trip]
                    if raw_speed > 0:
                        smoothed = (raw_speed * 0.4) + (prev_speed * 0.6)
                    else:
                        smoothed = prev_speed * 0.3
                        if smoothed < 1.0:
                            smoothed = 0.0

                    cache.live.velocity_memory[trip] = smoothed
                    bus["speed_m_s"] = smoothed
                else:
                    initial_speed = raw_speed if raw_speed > 0 else 5.0
                    cache.live.velocity_memory[trip] = initial_speed
                    bus["speed_m_s"] = initial_speed

            for bus in buses:
                shape_id = bus.get("shape_id")
                if shape_id and shape_id in cache.network.shapes:
                    shape_data = cache.network.shapes[shape_id]
                    d_1d, d_route = get_1d_route_position(
                        shape_data["points"],
                        shape_data["distances"],
                        bus["lat"],
                        bus["lon"],
                        bus.get("bearing"),
                    )
                    bus["distance1D"] = d_1d
                    bus["distToRoute"] = d_route
                else:
                    bus["distance1D"] = None
                    bus["distToRoute"] = 999999.0

            cache.live.buses = buses

            if not cache.config.is_intercity:
                segments = cache.live.traffic.observe(buses, cache.timetables.trips)
                if segments:
                    await asyncio.to_thread(_log_segments, city, segments)

            await manager.broadcast(city, {"city": city, "buses": buses})

        except Exception as e:
            print(f"[{city}] Error in background update: {e}")

        await asyncio.sleep(5)


@asynccontextmanager
async def lifespan(app: FastAPI):
    load_all_models()
    tasks = [
        asyncio.create_task(city_background_updater(city_id))
        for city_id in get_all_cities()
    ]
    yield
    for task in tasks:
        task.cancel()


async def _handle_live_buses_ws(websocket: WebSocket, city: str):
    if city not in get_all_cities():
        await websocket.close(code=1008, reason=f"Unknown city '{city}'")
        return

    cache = get_city_cache(city)
    await manager.connect(websocket, city)
    try:
        await websocket.send_json({"city": city, "buses": cache.live.buses})
        while True:
            await websocket.receive_text()
    except WebSocketDisconnect:
        manager.disconnect(websocket, city)


@router.websocket("/live_buses")
async def websocket_live_buses_query(websocket: WebSocket, city: str = DEFAULT_CITY):
    await _handle_live_buses_ws(websocket, city)


@router.websocket("/live_buses/{city}")
async def websocket_live_buses_path(websocket: WebSocket, city: str):
    await _handle_live_buses_ws(websocket, city)