# Naveta

Live public transport for Romanian cities: bus positions, arrival times, route maps and trip planning within and between cities.

Instead of dealing with clunky static schedules, this platform continuously consumes GTFS-Realtime feeds, smoothly interpolating vehicle movements on a web map and adding live traffic delays to the timetable when planning trips.

## Features

* **Smooth Live Tracking:** Maps vehicle coordinates on a Leaflet frontend, utilizing a custom 1D projection algorithm to smoothly animate buses along transit shapes between GTFS polling intervals.
* **Smart Off-Route Snapping:** Integrates with a local OSRM routing engine. If a bus drifts significantly from its static GTFS polyline, the system automatically falls back to road-based pathfinding to represent detours.
* **Real-Time ETAs & Stop Data:** Click on any transit stop to fetch up-to-the-minute arrival times calculated directly from GTFS TripUpdates.
* **Traffic-Aware Routing Engine:** Measures how long live buses take between stops and adds those delays to the timetable when choosing routes and estimating arrival times.
* **Route Filtering:** Instantly isolate specific bus lines, view their directional polylines, and track only the vehicles assigned to that route.

## Prerequisites

1. **Python 3.10+**
2. **Docker & Docker Compose** (for running the OSRM backend container)
3. An OSRM extract of Romania prepared as `data/osrm/romania.osrm`. Only detour and road-snapping features need it.

## Installation

1. Clone this repository:
   ```bash
   git clone https://github.com/dist-ONE/Trasnport-Analyzer.git
   cd Trasnport-Analyzer
   ```

2. Set up your Python virtual environment and install dependencies:
   ```bash
   python -m venv .venv
   source .venv/bin/activate  # On Windows use: .venv\Scripts\activate
   pip install -r requirements.txt
   ```

3. Spin up the OSRM routing engine via Docker:
   ```bash
   docker compose up -d osrm-backend
   ```

4. Download the GTFS feed and build the routing data:
   ```bash
   python -m etl.run_pipeline --city cluj
   ```
   The running backend switches to the new build on its own. Use `--all` for every city with a feed URL
   and `python -m etl.build_intercity` for intercity.

## Usage

1. **Start the FastAPI Backend:**
   Run the backend server to begin consuming live GTFS-RT feeds.
   ```bash
   uvicorn backend.main:app --reload --host 127.0.0.1 --port 8000
   ```
2. **Launch the Visualizer:**
   Open `http://localhost:8000` in your browser. The backend serves the frontend, so opening `index.html` directly does not work.
3. **Filter and Navigate:**
   Use the control panel in the top right to filter by specific line numbers, or click on bus stops to view live arrival times.

### Running everything in Docker

`docker compose up -d --build` starts everything on `http://localhost:8080`, plus a daily data update for all cities. Stop any local backend first, since both use port 8000.

### HTTPS on a server

1. Point your domain at the server and open ports 80 and 443.
2. Create a `.env` file next to `docker-compose.yml`:
   ```
   SITE_ADDRESS=example.duckdns.org
   ```
3. Run `docker compose up -d --build`. Caddy gets and renews the certificate by itself.

## How it Works (Under the Hood)

1. **Data Ingestion:** `backend/services/transit.py` continuously polls external GTFS-Realtime endpoints for `VehiclePositions` and `TripUpdates`, matching them against cached static GTFS shapes.
2. **State Management:** The backend maintains a live memory pool of bus velocities and locations. It works out when each bus passes its stops, compares that with the timetable, and applies the delays to routes and arrival times. Delays fade back to the timetable as they age.
3. **Frontend Interpolation:** `frontend/js/mapEngine.js` pulls the state from the FastAPI endpoints. Instead of jumping from point to point, `simulateTravel()` calculates the distance the bus should have covered since the last ping and projects it forward along the 1D polyline shape.
4. **Deviation Handling:** If a bus's GPS drifts beyond 250 meters from its scheduled path, the frontend queries the local OSRM container to draw a dynamic road-based path to its current location.