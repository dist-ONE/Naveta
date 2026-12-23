import argparse

try:
    from etl.extract import commit_feed_meta, extract_data, load_cities
    from etl.publish import build_and_publish, storage
except ImportError:
    from extract import commit_feed_meta, extract_data, load_cities
    from publish import build_and_publish, storage


def run_etl(city_name: str = "cluj", force: bool = False):
    updated = extract_data(city_name=city_name, force=force)
    if not updated and not force and storage.current_build_id(city_name):
        return

    build_and_publish(city_name)
    commit_feed_meta(city_name)
    print(f"[{city_name}] ETL pipeline completed.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--city", default="cluj", help="City key defined in cities.json")
    parser.add_argument("--all", action="store_true", help="Run ETL for all cities in cities.json")
    parser.add_argument("--force", action="store_true", help="Force re-download and rebuild")
    args = parser.parse_args()

    if args.all:
        target_cities = [city for city, cfg in load_cities().items() if cfg.get("gtfs_static_url")]
    else:
        target_cities = [args.city]

    failed = []
    for city in target_cities:
        try:
            run_etl(city_name=city, force=args.force)
        except Exception as e:
            print(f"[{city}] ETL failed: {e}")
            failed.append(city)
    if failed:
        raise SystemExit(f"ETL failed for: {', '.join(failed)}")
