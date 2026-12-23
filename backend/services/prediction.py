from datetime import datetime
from typing import Any
import joblib
import numpy as np
import pandas as pd
import pytz

from backend.core.config import DEFAULT_CITY, CityConfig, get_all_cities, get_city_config

_models: dict[str, tuple[Any, Any]] = {}


def load_models(city: str = DEFAULT_CITY, cfg: CityConfig | None = None):
    """Loads ML ETA assets for a specific city."""
    cfg = cfg or get_city_config(city)
    if not cfg.model_path.exists() or not cfg.encoder_path.exists():
        _models.pop(city, None)
        print(f"[{city}] No trained ML model found at {cfg.model_path}; using graph/schedule weights.")
        return

    try:
        model = joblib.load(cfg.model_path)
        encoder = joblib.load(cfg.encoder_path)
        _models[city] = (model, encoder)
        print(f"[{city}] ML Model and Encoder loaded successfully.")
    except Exception as e:
        print(f"[{city}] Failed to load ML assets: {e}")


def load_all_models():
    """Called during FastAPI lifespan startup to load ML assets for all configured cities."""
    for city_id in get_all_cities():
        load_models(city_id)


def predict_segment_eta(prev_stop_id: str, current_stop_id: str, city: str = DEFAULT_CITY) -> float | None:
    assets = _models.get(city)
    if not assets:
        return None

    eta_model, segment_encoder = assets
    segment_str = f"{prev_stop_id}_{current_stop_id}"

    if segment_str not in segment_encoder.classes_:
        return None

    segment_id = segment_encoder.transform([segment_str])[0]

    tz_name = get_city_config(city).timezone
    now = datetime.now(pytz.timezone(tz_name))
    time_continuous = now.hour + (now.minute / 60.0)

    features = pd.DataFrame([{
        "segment_id": segment_id,
        "time_sin": np.sin(time_continuous * (2 * np.pi / 24)),
        "time_cos": np.cos(time_continuous * (2 * np.pi / 24)),
        "day_of_week": now.weekday(),
        "is_weekend": 1 if now.weekday() >= 5 else 0,
    }])

    return float(eta_model.predict(features)[0])