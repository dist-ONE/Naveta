import argparse
import json
from pathlib import Path
import networkx as nx
from networkx.readwrite import json_graph
import pandas as pd

BASE_DIR = Path(__file__).resolve().parent.parent
DATA_DIR = BASE_DIR / "data"


def sort_stops(city_name: str = "cluj", gtfs_dir: Path | None = None):
    raw_dir = gtfs_dir or DATA_DIR / "raw" / city_name
    stops = pd.read_csv(raw_dir / "stops.txt", dtype={"stop_id": str})
    stops["stop_id"] = stops["stop_id"].str.strip()
    stops = stops.dropna(subset=["stop_lat", "stop_lon"])

    stop_times = pd.read_csv(raw_dir / "stop_times.txt", dtype={"trip_id": str, "stop_id": str})
    stop_times["trip_id"] = stop_times["trip_id"].str.strip()
    stop_times["stop_id"] = stop_times["stop_id"].str.strip()
    stop_times = stop_times.sort_values(by=["trip_id", "stop_sequence"])
    return stops, stop_times


def time_to_seconds(time_str) -> int | None:
    if pd.isna(time_str):
        return None
    raw = str(time_str).strip()
    if not raw:
        return None
    parts = raw.split(":")
    if len(parts) != 3:
        return None
    try:
        h, m, s = map(int, parts)
        return h * 3600 + m * 60 + s
    except ValueError:
        return None


def create_edges(stop_times: pd.DataFrame) -> pd.DataFrame:
    edges = stop_times.copy()
    edges["next_stop_id"] = edges["stop_id"].shift(-1)
    edges["next_trip_id"] = edges["trip_id"].shift(-1)
    edges["arrival_at_next"] = edges["arrival_time"].shift(-1)

    edges = edges[
        (edges["trip_id"] == edges["next_trip_id"]) &
        (edges["stop_id"] != edges["next_stop_id"])
    ].copy()

    edges["departure_sec"] = edges["departure_time"].apply(time_to_seconds)
    edges["arrival_sec"] = edges["arrival_at_next"].apply(time_to_seconds)

    valid_mask = edges["departure_sec"].notna() & edges["arrival_sec"].notna()
    diff = edges["arrival_sec"] - edges["departure_sec"]
    computed = diff.where(diff >= 0, diff + 86400).clip(lower=15.0)

    # Fallback to 30s if an external GTFS feed omits intermediate stop timestamps
    edges["travel_time_seconds"] = computed.where(valid_mask, 30.0)

    return edges.groupby(["stop_id", "next_stop_id"], as_index=False)["travel_time_seconds"].median()  # type: ignore


def create_graph(stops: pd.DataFrame, edges: pd.DataFrame) -> nx.DiGraph:
    graph = nx.DiGraph()

    for _, stop in stops.iterrows():
        graph.add_node(
            str(stop["stop_id"]),
            name=stop["stop_name"],
            lat=float(stop["stop_lat"]),
            lon=float(stop["stop_lon"]),
        )

    for _, edge in edges.iterrows():
        graph.add_edge(
            str(edge["stop_id"]),
            str(edge["next_stop_id"]),
            weight=float(edge["travel_time_seconds"]),
        )

    return graph


def export_graph(graph: nx.DiGraph, city_name: str, graph_path: Path):
    with open(graph_path, "w", encoding="utf-8") as f:
        json.dump(json_graph.node_link_data(graph), f, ensure_ascii=False)

    print(f"[{city_name}] Graph successfully exported to {graph_path}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--city", default="cluj")
    args = parser.parse_args()
    try:
        from etl.publish import build_and_publish
    except ImportError:
        from publish import build_and_publish
    build_and_publish(args.city)
