import argparse
from pathlib import Path
import sys
import joblib
import numpy as np
import pandas as pd
from sklearn.ensemble import RandomForestRegressor
from sklearn.metrics import mean_absolute_error
from sklearn.model_selection import train_test_split
from sklearn.preprocessing import LabelEncoder

try:
    from etl.extract import get_city_config
except ImportError:
    from extract import get_city_config

try:
    from backend.core import storage
except ImportError:
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
    from backend.core import storage


def extract_time_features(df: pd.DataFrame, timezone: str = "Europe/Bucharest") -> pd.DataFrame:
    dt = pd.to_datetime(df["timestamp"], unit="s").dt.tz_localize("UTC").dt.tz_convert(timezone)

    df["hour"] = dt.dt.hour
    df["minute"] = dt.dt.minute
    df["day_of_week"] = dt.dt.dayofweek
    df["is_weekend"] = df["day_of_week"].apply(lambda x: 1 if x >= 5 else 0)

    df["time_continuous"] = df["hour"] + (df["minute"] / 60.0)
    df["time_sin"] = np.sin(df["time_continuous"] * (2 * np.pi / 24))
    df["time_cos"] = np.cos(df["time_continuous"] * (2 * np.pi / 24))

    return df


def train_model(city_name: str = "cluj", out_dir: Path | None = None, timezone: str | None = None):
    if timezone is None:
        city_cfg = get_city_config(city_name)
        timezone = city_cfg.get("timezone", "Europe/Bucharest")

    city_dir = out_dir or storage.active_layout(city_name).root
    model_path = city_dir / "eta_model.pkl"
    encoder_path = city_dir / "segment_encoder.pkl"

    conn = storage.connect_traversals_db(city_name)
    try:
        df = pd.read_sql(
            "SELECT * FROM segment_times WHERE time_taken > 5 AND time_taken < 600",
            conn,
        )
    finally:
        conn.close()

    if len(df) < 100:
        print(f"[{city_name}] Not enough data to train ({len(df)} rows). Let the live logger run longer.")
        return

    df = extract_time_features(df, timezone=timezone) # type: ignore
    df["route_segment"] = df["prev_stop"] + "_" + df["current_stop"]

    le = LabelEncoder()
    df["segment_id"] = le.fit_transform(df["route_segment"])  # type: ignore

    features = ["segment_id", "time_sin", "time_cos", "day_of_week", "is_weekend"]
    X = df[features]
    y = df["time_taken"]

    X_train, X_test, y_train, y_test = train_test_split(X, y, test_size=0.2, random_state=42)

    print(f"[{city_name}] Training Random Forest on {len(X_train)} traversal records...")
    model = RandomForestRegressor(n_estimators=100, max_depth=15, random_state=42, n_jobs=-1)
    model.fit(X_train, y_train)

    predictions = model.predict(X_test)
    mae = mean_absolute_error(y_test, predictions)
    print(f"[{city_name}] Model Mean Absolute Error: {mae:.2f} seconds per stop segment")

    storage.write_file_atomically(model_path, lambda tmp: joblib.dump(model, tmp))
    storage.write_file_atomically(encoder_path, lambda tmp: joblib.dump(le, tmp))
    print(f"[{city_name}] Model and Encoder saved to {city_dir}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--city", default="cluj")
    args = parser.parse_args()
    train_model(city_name=args.city)