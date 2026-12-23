from pathlib import Path
import shutil
import sys

try:
    from backend.core import storage
except ImportError:
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
    from backend.core import storage

try:
    from etl.build_db import build_database
    from etl.train_eta_model import train_model
    from etl.transform import create_edges, create_graph, export_graph, sort_stops
except ImportError:
    from build_db import build_database
    from train_eta_model import train_model
    from transform import create_edges, create_graph, export_graph, sort_stops


def _carry_model_forward(city: str, layout: storage.BuildLayout):
    previous = storage.active_layout(city)
    for name in (layout.model_path.name, layout.encoder_path.name):
        src = previous.root / name
        if src.exists() and not (layout.root / name).exists():
            shutil.copy2(src, layout.root / name)


def build_and_publish(city: str, gtfs_source_dir: Path | None = None) -> storage.BuildLayout:
    source = gtfs_source_dir or storage.raw_dir(city)
    layout = storage.new_build(city)
    print(f"[{city}] Building {layout.build_id} from {source}")
    try:
        build_database(city, gtfs_dir=source, db_path=layout.db_path)

        stops, stop_times = sort_stops(city, gtfs_dir=source)
        graph = create_graph(stops, create_edges(stop_times))
        export_graph(graph, city, graph_path=layout.graph_path)

        train_model(city, out_dir=layout.root)
        _carry_model_forward(city, layout)

        storage.publish_build(city, layout)
        return layout
    except BaseException:
        storage.discard_build(layout)
        raise
