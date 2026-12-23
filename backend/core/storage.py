from dataclasses import dataclass
from datetime import datetime, timezone
import os
from pathlib import Path
import secrets
import shutil
import sqlite3
import time

BASE_DIR = Path(__file__).resolve().parent.parent.parent
DATA_DIR = BASE_DIR / "data"

POINTER_NAME = "current"
BUILDS_DIR_NAME = "builds"
COMPLETE_MARKER = "BUILD_COMPLETE"
KEEP_BUILDS = 3
ABANDONED_BUILD_AGE_SEC = 24 * 3600


@dataclass(frozen=True)
class BuildLayout:
    build_id: str | None
    root: Path

    @property
    def db_path(self) -> Path:
        return self.root / "transit.db"

    @property
    def graph_path(self) -> Path:
        return self.root / "graph.json"

    @property
    def model_path(self) -> Path:
        return self.root / "eta_model.pkl"

    @property
    def encoder_path(self) -> Path:
        return self.root / "segment_encoder.pkl"


def processed_root(city: str) -> Path:
    return DATA_DIR / "processed" / city


def raw_dir(city: str) -> Path:
    return DATA_DIR / "raw" / city


def _builds_dir(city: str) -> Path:
    return processed_root(city) / BUILDS_DIR_NAME


def _layout_for(city: str, build_id: str) -> BuildLayout:
    return BuildLayout(build_id=build_id, root=_builds_dir(city) / build_id)


def current_build_id(city: str) -> str | None:
    pointer = processed_root(city) / POINTER_NAME
    try:
        build_id = pointer.read_text(encoding="utf-8").strip()
    except (FileNotFoundError, PermissionError):
        return None
    if not build_id or not (_builds_dir(city) / build_id / COMPLETE_MARKER).exists():
        return None
    return build_id


def active_layout(city: str) -> BuildLayout:
    build_id = current_build_id(city)
    if build_id:
        return _layout_for(city, build_id)
    return BuildLayout(build_id=None, root=processed_root(city))


def new_build(city: str) -> BuildLayout:
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    layout = _layout_for(city, f"{stamp}-{secrets.token_hex(3)}")
    layout.root.mkdir(parents=True, exist_ok=False)
    return layout


def discard_build(layout: BuildLayout):
    if layout.build_id:
        shutil.rmtree(layout.root, ignore_errors=True)


def _replace_with_retry(tmp: Path, target: Path, attempts: int = 20):
    # Windows refuses to replace a file while another process has it open.
    for i in range(attempts):
        try:
            os.replace(tmp, target)
            return
        except PermissionError:
            if i == attempts - 1:
                raise
            time.sleep(0.05)


def publish_build(city: str, layout: BuildLayout):
    if not layout.build_id:
        raise ValueError("Only a build created by new_build() can be published.")
    (layout.root / COMPLETE_MARKER).write_text(datetime.now(timezone.utc).isoformat(), encoding="utf-8")

    pointer = processed_root(city) / POINTER_NAME
    tmp = pointer.with_name(f"{POINTER_NAME}.{layout.build_id}.tmp")
    tmp.write_text(layout.build_id, encoding="utf-8")
    _replace_with_retry(tmp, pointer)
    print(f"[{city}] Published build {layout.build_id}")
    prune_builds(city)


def prune_builds(city: str, keep: int = KEEP_BUILDS):
    builds = _builds_dir(city)
    if not builds.exists():
        return
    current = current_build_id(city)
    complete = sorted(
        (d for d in builds.iterdir() if d.is_dir() and (d / COMPLETE_MARKER).exists()),
        key=lambda d: d.name,
        reverse=True,
    )
    for d in complete[keep:]:
        if d.name != current:
            shutil.rmtree(d, ignore_errors=True)

    now = time.time()
    for d in builds.iterdir():
        if d.is_dir() and not (d / COMPLETE_MARKER).exists() and now - d.stat().st_mtime > ABANDONED_BUILD_AGE_SEC:
            shutil.rmtree(d, ignore_errors=True)


def write_file_atomically(target: Path, write):
    tmp = target.with_name(f"{target.name}.{secrets.token_hex(3)}.tmp")
    try:
        write(tmp)
        _replace_with_retry(tmp, target)
    finally:
        tmp.unlink(missing_ok=True)


_TRAVERSALS_SCHEMA = """
    CREATE TABLE IF NOT EXISTS historical_traversals (
        trip_id TEXT,
        prev_stop TEXT,
        current_stop TEXT,
        time_taken REAL,
        timestamp INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_traversals_stops ON historical_traversals(prev_stop, current_stop);
    CREATE INDEX IF NOT EXISTS idx_traversals_time ON historical_traversals(timestamp);
    CREATE TABLE IF NOT EXISTS segment_times (
        trip_id TEXT,
        prev_stop TEXT,
        current_stop TEXT,
        time_taken REAL,
        timestamp INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_segment_times_stops ON segment_times(prev_stop, current_stop);
    CREATE INDEX IF NOT EXISTS idx_segment_times_time ON segment_times(timestamp);
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
"""


def traversals_db_path(city: str) -> Path:
    return DATA_DIR / "live" / city / "traversals.db"


def connect_traversals_db(city: str) -> sqlite3.Connection:
    path = traversals_db_path(city)
    path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(path, timeout=30.0)
    conn.executescript(_TRAVERSALS_SCHEMA)
    conn.isolation_level = None
    try:
        conn.execute("BEGIN IMMEDIATE")
        done = conn.execute("SELECT 1 FROM meta WHERE key = 'legacy_imported'").fetchone()
        if not done:
            _import_legacy_traversals(city, conn)
            conn.execute("INSERT INTO meta VALUES ('legacy_imported', ?)", (datetime.now(timezone.utc).isoformat(),))
        conn.execute("COMMIT")
    except BaseException:
        conn.close()
        raise
    conn.isolation_level = ""
    return conn


def _import_legacy_traversals(city: str, conn: sqlite3.Connection, batch: int = 2000, max_errors: int = 5000):
    legacy = processed_root(city) / "transit.db"
    if not legacy.exists():
        return
    src = sqlite3.connect(f"file:{legacy.as_posix()}?mode=ro", uri=True, timeout=15.0)
    copied = errors = 0
    last_rowid, step = 0, 1
    try:
        try:
            src.execute("SELECT 1 FROM historical_traversals LIMIT 1").fetchall()
        except sqlite3.Error:
            return
        while errors < max_errors:
            try:
                rows = src.execute(
                    "SELECT rowid, trip_id, prev_stop, current_stop, time_taken, timestamp "
                    "FROM historical_traversals WHERE rowid > ? ORDER BY rowid LIMIT ?",
                    (last_rowid, batch),
                ).fetchall()
            except sqlite3.Error:
                errors += 1
                last_rowid += step
                step = min(step * 2, 5000)
                continue
            if not rows:
                break
            conn.executemany("INSERT INTO historical_traversals VALUES (?, ?, ?, ?, ?)", [r[1:] for r in rows])
            copied += len(rows)
            last_rowid, step = rows[-1][0], 1
    finally:
        src.close()
    note = " (the old table is damaged; unreadable rows were skipped)" if errors else ""
    print(f"[{city}] Imported {copied} legacy traffic-log rows into {traversals_db_path(city)}{note}.")
