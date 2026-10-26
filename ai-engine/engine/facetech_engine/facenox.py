"""Facenox shadow PAD, scored and logged beside the MiniFASNet ensemble but not used for
the decision.

Facenox (github.com/facenox/face-antispoof-onnx, MiniFASNetV2-SE, 128x128, 1.5x crop)
is trained on CelebA-Spoof, which is non-commercial, so it is for evaluation only. It
loads only when its pinned file is in models/facenox/ (fetch it with
tools/compare_pad.py --fetch). Preprocessing follows upstream's
src/inference/preprocess.py.
"""

import hashlib
import math
import threading
import time

import cv2
import numpy as np
import onnxruntime as ort

from facetech_engine import runtime
from facetech_engine.paths import model_dir

MODEL_FILE = model_dir() / "facenox" / "best_model.onnx"
MODEL_SHA256 = "af2381b88f38769222ed93379e12444e2a50814575de1c46170de570c55a42b6"
MODEL_VERSION = "facenox-98.20-fa6489fb"
# model_pins reads this with ast, so keep it a literal.
MODEL_LICENSE = {
    "license": "Apache-2.0 code and weights; CelebA-Spoof data terms: non-commercial research",
    "training_data": "CelebA-Spoof",
    "commercial_use": False,
}
EXPANSION = 1.5
SIZE = 128
# For the whole pass of 12 frames at ~10 ms each. Frames past it go unscored. Kept
# small because the gateway allows only 2 s beyond the PAD deadline.
BUDGET_S = 0.5
RUN_TIMEOUT_S = 0.25
_model = None
_loaded = False
_lock = threading.Lock()


def crop(rgb, bbox, expansion: float = EXPANSION):
    """Square crop of `expansion` x the box's longer side, reflection padded at the
    frame edge.

    This matches Facenox's preprocessing, which pads rather than shifting the box
    inside the frame, so imaging.crop can't be reused."""
    height, width = rgb.shape[:2]
    x, y = bbox[0], bbox[1]
    w, h = bbox[2] - x, bbox[3] - y
    if w <= 0 or h <= 0:
        raise ValueError("invalid face box")
    side = max(w, h)
    cx, cy = x + w / 2, y + h / 2
    x = int(cx - side * expansion / 2)
    y = int(cy - side * expansion / 2)
    size = int(side * expansion)
    x1, y1, x2, y2 = max(0, x), max(0, y), min(width, x + size), min(height, y + size)
    patch = rgb[y1:y2, x1:x2] if x2 > x1 and y2 > y1 else np.zeros((0, 0, 3), rgb.dtype)
    return cv2.copyMakeBorder(
        patch,
        int(max(0, -y)),
        int(max(0, y + size - height)),
        int(max(0, -x)),
        int(max(0, x + size - width)),
        cv2.BORDER_REFLECT_101,
    )


def tensor(patch, size: int = SIZE):
    """Letterbox to size x size with a reflected border, as CHW floats in [0, 1]."""
    ratio = size / max(patch.shape[:2])
    h, w = (int(v * ratio) for v in patch.shape[:2])
    patch = cv2.resize(
        patch, (w, h), interpolation=cv2.INTER_LANCZOS4 if ratio > 1 else cv2.INTER_AREA
    )
    dh, dw = size - h, size - w
    patch = cv2.copyMakeBorder(
        patch, dh // 2, dh - dh // 2, dw // 2, dw - dw // 2, cv2.BORDER_REFLECT_101
    )
    return patch.transpose(2, 0, 1).astype(np.float32) / 255.0


class FacenoxPAD:
    def __init__(self, model):
        self.session = runtime.create_session(model)
        self.input = self.session.get_inputs()[0].name

    def frame(self, image, bbox, timeout_s: float | None = None) -> float:
        """P(live) of the face at `bbox` in a BGR frame."""
        rgb = cv2.cvtColor(image, cv2.COLOR_BGR2RGB)
        options = ort.RunOptions()
        timer = None
        if timeout_s is not None:
            timer = threading.Timer(timeout_s, lambda: setattr(options, "terminate", True))
            timer.daemon = True
            timer.start()
        try:
            logits = self.session.run(
                None, {self.input: tensor(crop(rgb, bbox))[None]}, options
            )[0]
        finally:
            if timer is not None:
                timer.cancel()
        if logits.shape != (1, 2) or not np.isfinite(logits).all():
            raise ValueError("invalid Facenox output")
        return 1.0 / (1.0 + math.exp(-float(logits[0, 0] - logits[0, 1])))


def get_facenox():
    global _model, _loaded
    if not _loaded:
        with _lock:
            if not _loaded:
                data = MODEL_FILE.read_bytes() if MODEL_FILE.is_file() else None
                if data is not None and hashlib.sha256(data).hexdigest() == MODEL_SHA256:
                    _model = FacenoxPAD(data)
                    _model.frame(np.zeros((160, 120, 3), np.uint8), [30, 40, 90, 120])
                _loaded = True
    return _model


def shadow(detections, image_of, budget_s: float = BUDGET_S):
    """Score P(live) on every single-face frame for the log. Errors are recorded, not raised."""
    start = time.perf_counter()
    try:
        model = get_facenox()
        if model is None:
            return None
        frames = []
        for i, faces in enumerate(detections):
            if len(faces) != 1:
                continue
            left = budget_s - (time.perf_counter() - start)
            if left <= 0:
                break
            image = image_of(i)
            if image is None:
                continue
            try:
                p = model.frame(image, faces[0]["bbox"], min(left, RUN_TIMEOUT_S))
            except ValueError:
                continue
            frames.append({"index": i, "p_live": round(p, 6)})
        scores = [f["p_live"] for f in frames]
        return {
            "model": MODEL_VERSION,
            "frames": frames,
            "scored": len(frames),
            "minimum_live_score": min(scores, default=None),
            "mean_live_score": round(float(np.mean(scores)), 6) if scores else None,
            # As with the enforced ensemble, every scored frame must be live.
            "outcome": ("live" if min(scores) >= 0.5 else "spoof") if scores else None,
            "latency_ms": round((time.perf_counter() - start) * 1000, 2),
        }
    except Exception as exc:  # noqa: BLE001 - the shadow model can't affect the scan
        return {
            "model": MODEL_VERSION,
            "error": type(exc).__name__,
            "latency_ms": round((time.perf_counter() - start) * 1000, 2),
        }
