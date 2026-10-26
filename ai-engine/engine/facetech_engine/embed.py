import threading

import cv2
import numpy as np
import onnxruntime as ort

from facetech_engine import model_pins, runtime
from facetech_engine.paths import model_dir
from facetech_engine.vendor.arcface_onnx import ArcFaceONNX

MODEL_DIR = model_dir()
EMB_MODEL_FILE = MODEL_DIR / "w600k_r50.onnx"
EMBED_DIM = 512

_embedder = None
_embedder_lock = threading.Lock()


def get_embedder() -> ArcFaceONNX:
    global _embedder
    if _embedder is None:
        with _embedder_lock:
            if _embedder is None:
                if not EMB_MODEL_FILE.is_file():
                    raise FileNotFoundError(
                        f"embedding model missing: {EMB_MODEL_FILE} "
                        "(run engine/scripts/download_models.py)"
                    )
                # Load from the verified bytes so a file swapped after the check can't run.
                model = model_pins.read_verified(EMB_MODEL_FILE)
                _embedder = ArcFaceONNX(
                    model_file=str(EMB_MODEL_FILE), session=runtime.create_session(model)
                )
    return _embedder


def _normalised(feat: np.ndarray) -> np.ndarray:
    feat = feat.flatten().astype(np.float32)
    norm = float(np.linalg.norm(feat))
    if norm == 0.0:
        raise ValueError("embedding model produced a zero vector")
    return feat / norm


def embed_aligned_batch(aligned: list, timeout_s: float | None = None) -> list:
    """Unit embeddings of 112x112 BGR crops in a single batched run.

    Preprocessing matches ArcFaceONNX.get_feat. If the run exceeds `timeout_s` it is
    terminated and TimeoutError raised."""
    if not aligned:
        return []
    embedder = get_embedder()
    mean = embedder.input_mean
    blob = cv2.dnn.blobFromImages(
        list(aligned),
        1.0 / embedder.input_std,
        embedder.input_size,
        (mean, mean, mean),
        swapRB=True,
    )
    options = ort.RunOptions()
    # The model declares its output as [1, 512] despite a dynamic batch, so ORT warns
    # on every batched run. Errors still raise.
    options.log_severity_level = 3
    fired = threading.Event()

    def terminate():
        fired.set()
        options.terminate = True

    timer = None
    if timeout_s is not None:
        if timeout_s <= 0:
            raise TimeoutError("embedding deadline")
        timer = threading.Timer(timeout_s, terminate)
        timer.daemon = True
        timer.start()
    try:
        out = embedder.session.run(
            embedder.output_names, {embedder.input_name: blob}, options
        )[0]
    except Exception as exc:
        if fired.is_set():
            raise TimeoutError("embedding deadline") from exc
        raise
    finally:
        if timer is not None:
            timer.cancel()
    if len(out) != len(aligned):
        raise ValueError("embedding batch size mismatch")
    return [_normalised(row) for row in out]


def embed_aligned(aligned: np.ndarray) -> np.ndarray:
    return embed_aligned_batch([aligned])[0]


def cosine_similarity(a, b) -> float:
    a = np.asarray(a, dtype=np.float64).ravel()
    b = np.asarray(b, dtype=np.float64).ravel()
    denom = float(np.linalg.norm(a) * np.linalg.norm(b))
    if denom == 0.0:
        return 0.0
    return max(-1.0, min(1.0, float(np.dot(a, b) / denom)))
