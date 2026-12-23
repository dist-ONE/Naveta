import argparse
import hashlib
import io
import json
from pathlib import Path
import zipfile
import requests

BASE_DIR = Path(__file__).resolve().parent.parent
CITIES_CONFIG_PATH = BASE_DIR / "cities.json"


def load_cities() -> dict:
    if not CITIES_CONFIG_PATH.exists():
        raise FileNotFoundError(f"Missing city registry at {CITIES_CONFIG_PATH}")
    return json.loads(CITIES_CONFIG_PATH.read_text(encoding="utf-8"))


def get_city_config(city_name: str) -> dict:
    cities = load_cities()
    if city_name not in cities:
        available = ", ".join(cities.keys())
        raise ValueError(f"Unknown city '{city_name}'. Available cities: {available}")
    return cities[city_name]


def extract_data(city_name: str = "cluj", force: bool = False, local_zip: str | None = None) -> bool:
    city_cfg = get_city_config(city_name)
    source = local_zip or city_cfg.get("gtfs_static_url")
    if not source:
        raise ValueError(f"No 'gtfs_static_url' configured for city '{city_name}'.")

    raw_dir = BASE_DIR / "data" / "raw" / city_name
    raw_dir.mkdir(parents=True, exist_ok=True)
    meta_path = raw_dir / ".feed_meta.json"
    pending_meta_path = raw_dir / ".feed_meta.pending.json"

    meta = {}
    if meta_path.exists() and not force:
        try:
            meta = json.loads(meta_path.read_text(encoding="utf-8"))
        except Exception:
            meta = {}

    local_path = Path(source)
    if local_path.exists():
        archive_bytes = local_path.read_bytes()
        etag = None
        last_modified = None
    else:
        headers = {}
        if not force:
            if meta.get("etag"):
                headers["If-None-Match"] = meta["etag"]
            if meta.get("last_modified"):
                headers["If-Modified-Since"] = meta["last_modified"]

        response = requests.get(source, headers=headers, timeout=60)
        if response.status_code == 304:
            print(f"[{city_name}] GTFS feed is already up to date.")
            return False

        response.raise_for_status()
        archive_bytes = response.content
        etag = response.headers.get("ETag")
        last_modified = response.headers.get("Last-Modified")

    content_hash = hashlib.sha256(archive_bytes).hexdigest()
    if not force and meta.get("sha256") == content_hash:
        print(f"[{city_name}] GTFS archive content unchanged.")
        return False

    with zipfile.ZipFile(io.BytesIO(archive_bytes)) as zip_ref:
        for old in raw_dir.glob("*.txt"):
            old.unlink()
        zip_ref.extractall(raw_dir)

    pending_meta_path.write_text(
        json.dumps(
            {
                "etag": etag,
                "last_modified": last_modified,
                "sha256": content_hash,
            },
            indent=2,
        ),
        encoding="utf-8",
    )
    print(f"[{city_name}] Extracted updated GTFS data to {raw_dir}")
    return True


def commit_feed_meta(city_name: str):
    raw_dir = BASE_DIR / "data" / "raw" / city_name
    pending = raw_dir / ".feed_meta.pending.json"
    if pending.exists():
        pending.replace(raw_dir / ".feed_meta.json")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--city", default="cluj")
    parser.add_argument("--zip", default=None, help="Optional path to a local GTFS .zip archive")
    parser.add_argument("--force", action="store_true")
    args = parser.parse_args()
    extract_data(city_name=args.city, force=args.force, local_zip=args.zip)