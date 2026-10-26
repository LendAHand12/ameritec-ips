"""Where the ONNX models live. FACETECH_MODEL_DIR points a checkout without models at
another folder; unset, it is `engine/models` beside this package."""

import os
from pathlib import Path

MODEL_DIR_ENV = "FACETECH_MODEL_DIR"
DEFAULT_MODEL_DIR = Path(__file__).resolve().parents[1] / "models"


def model_dir() -> Path:
    value = os.environ.get(MODEL_DIR_ENV, "").strip()
    return Path(value).resolve() if value else DEFAULT_MODEL_DIR
