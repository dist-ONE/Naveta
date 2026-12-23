import argparse
from contextlib import closing
import csv
from pathlib import Path
import sqlite3

GTFS_TEXT_TABLES = {
    "frequencies": ["trip_id", "start_time", "end_time", "headway_secs"],
    "calendar": [
        "service_id", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday",
        "start_date", "end_date",
    ],
    "calendar_dates": ["service_id", "date", "exception_type"],
}


def _load_text_table(cursor: sqlite3.Cursor, raw_dir: Path, table: str, columns: list[str]):
    cursor.execute(f"DROP TABLE IF EXISTS {table}")
    cursor.execute(f"CREATE TABLE {table} ({', '.join(f'{c} TEXT' for c in columns)})")
    path = raw_dir / f"{table}.txt"
    if not path.exists():
        return
    with open(path, "r", encoding="utf-8-sig") as f:
        cursor.executemany(
            f"INSERT INTO {table} VALUES ({', '.join('?' * len(columns))})",
            [[(row.get(c) or "").strip() for c in columns] for row in csv.DictReader(f)],
        )


def build_database(city_name: str, gtfs_dir: Path, db_path: Path):
    raw_dir = gtfs_dir
    db_path.parent.mkdir(parents=True, exist_ok=True)

    with closing(sqlite3.connect(db_path, timeout=30.0)) as conn:
        cursor = conn.cursor()
        cursor.executescript("""
            DROP TABLE IF EXISTS routes;
            CREATE TABLE routes (
                route_id TEXT PRIMARY KEY,
                route_short_name TEXT,
                route_long_name TEXT,
                route_type INTEGER
            );

            DROP TABLE IF EXISTS trips;
            CREATE TABLE trips (
                trip_id TEXT PRIMARY KEY,
                route_id TEXT,
                shape_id TEXT,
                direction_id INTEGER,
                service_id TEXT
            );

            DROP TABLE IF EXISTS shapes;
            CREATE TABLE shapes (
                shape_id TEXT,
                shape_pt_lat REAL,
                shape_pt_lon REAL,
                shape_pt_sequence INTEGER
            );

            DROP TABLE IF EXISTS stop_times;
            CREATE TABLE stop_times (
                trip_id TEXT,
                arrival_time TEXT,
                departure_time TEXT,
                stop_id TEXT,
                stop_sequence INTEGER
            );

            CREATE INDEX idx_shapes_id ON shapes(shape_id);
            CREATE INDEX idx_trips_route ON trips(route_id);
            CREATE INDEX idx_stoptimes_trip ON stop_times(trip_id);
            CREATE INDEX idx_stoptimes_stop ON stop_times(stop_id);
        """)


        with open(raw_dir / "routes.txt", "r", encoding="utf-8-sig") as f:
            dr = csv.DictReader(f)
            cursor.executemany(
                "INSERT INTO routes VALUES (?, ?, ?, ?)",
                [
                    (
                        row["route_id"].strip(),
                        row.get("route_short_name", "").strip(),
                        row.get("route_long_name", "").strip(),
                        int(row["route_type"]) if row.get("route_type", "").strip().isdigit() else None,
                    )
                    for row in dr
                ],
            )

        with open(raw_dir / "trips.txt", "r", encoding="utf-8-sig") as f:
            dr = csv.DictReader(f)
            cursor.executemany(
                "INSERT INTO trips VALUES (?, ?, ?, ?, ?)",
                [
                    (
                        row["trip_id"].strip(),
                        row["route_id"].strip(),
                        row.get("shape_id", "").strip(),
                        int(row["direction_id"]) if row.get("direction_id", "").strip().isdigit() else 0,
                        (row.get("service_id") or "").strip(),
                    )
                    for row in dr
                ],
            )

        shapes_file = raw_dir / "shapes.txt"
        if shapes_file.exists():
            with open(shapes_file, "r", encoding="utf-8-sig") as f:
                dr = csv.DictReader(f)
                cursor.executemany(
                    "INSERT INTO shapes VALUES (?, ?, ?, ?)",
                    [
                        (
                            row["shape_id"].strip(),
                            float(row["shape_pt_lat"]),
                            float(row["shape_pt_lon"]),
                            int(row["shape_pt_sequence"]),
                        )
                        for row in dr
                    ],
                )

        with open(raw_dir / "stop_times.txt", "r", encoding="utf-8-sig") as f:
            dr = csv.DictReader(f)
            cursor.executemany(
                "INSERT INTO stop_times VALUES (?, ?, ?, ?, ?)",
                (
                    (
                        row["trip_id"].strip(),
                        row.get("arrival_time", "").strip(),
                        row.get("departure_time", "").strip(),
                        row["stop_id"].strip(),
                        int(row["stop_sequence"]),
                    )
                    for row in dr
                ),
            )

        for table, columns in GTFS_TEXT_TABLES.items():
            _load_text_table(cursor, raw_dir, table, columns)

        conn.commit()
    print(f"[{city_name}] Database successfully built at {db_path}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--city", default="cluj")
    args = parser.parse_args()
    try:
        from etl.publish import build_and_publish
    except ImportError:
        from publish import build_and_publish
    build_and_publish(args.city)