import threading

import cv2
import numpy as np

from facetech_engine import model_pins, runtime
from facetech_engine.paths import model_dir
from facetech_engine.vendor import face_align
from facetech_engine.vendor.scrfd import SCRFD

MODEL_DIR = model_dir()
DET_MODEL_FILE = MODEL_DIR / "det_500m.onnx"
DET_INPUT_SIZE = (640, 640)
ALIGN_SIZE = 112

_detector = None
_detector_lock = threading.Lock()


def get_detector() -> SCRFD:
    global _detector
    if _detector is None:
        with _detector_lock:
            if _detector is None:
                if not DET_MODEL_FILE.is_file():
                    raise FileNotFoundError(
                        f"detection model missing: {DET_MODEL_FILE} "
                        "(run engine/scripts/download_models.py)"
                    )
                # Load from the verified bytes so a file swapped after the check can't run.
                model = model_pins.read_verified(DET_MODEL_FILE)
                _detector = SCRFD(
                    model_file=str(DET_MODEL_FILE), session=runtime.create_session(model)
                )
    return _detector


def decode_jpeg(jpeg_bytes: bytes):
    from facetech_engine.facescan import MAX_FRAME_LONG_EDGE, MAX_FRAME_PIXELS, jpeg_dimensions

    dims = jpeg_dimensions(jpeg_bytes)
    if (
        dims is None
        or min(dims) <= 0
        or max(dims) > MAX_FRAME_LONG_EDGE
        or dims[0] * dims[1] > MAX_FRAME_PIXELS
    ):
        return None
    buf = np.frombuffer(jpeg_bytes, dtype=np.uint8)
    if buf.size == 0:
        return None
    img = cv2.imdecode(buf, cv2.IMREAD_COLOR)
    if img is None or img.size == 0:
        return None
    return img


def _pad_square(img: np.ndarray) -> np.ndarray:
    h, w = img.shape[:2]
    if h == w:
        return img
    if h < w:
        pad = np.zeros((w - h, w, 3), dtype=np.uint8)
        return np.vstack((img, pad))
    pad = np.zeros((h, h - w, 3), dtype=np.uint8)
    return np.hstack((img, pad))


def _detect_all(img: np.ndarray) -> list[dict]:
    detector = get_detector()
    bboxes, kpss = detector.detect(
        _pad_square(img), input_size=DET_INPUT_SIZE, max_num=0
    )
    if bboxes is None or bboxes.shape[0] == 0 or kpss is None:
        return []
    areas = (bboxes[:, 2] - bboxes[:, 0]) * (bboxes[:, 3] - bboxes[:, 1])
    order = np.argsort(areas)[::-1]
    return [
        {
            "bbox": [float(v) for v in bboxes[i, :4]],
            "landmarks_5": [[float(x), float(y)] for x, y in kpss[i]],
            "det_score": float(bboxes[i, 4]),
        }
        for i in order
    ]


def detect_faces_image(img) -> list[dict]:
    """Every face in a decoded BGR frame, largest first. None gives an empty list."""
    if img is None:
        return []
    return _detect_all(img)


def align_face_image(img, detection: dict):
    """The 112x112 recognition crop of `detection` in a decoded BGR frame."""
    if img is None or detection is None:
        return None
    landmark = np.asarray(detection["landmarks_5"], dtype=np.float32)
    return face_align.norm_crop(img, landmark, image_size=ALIGN_SIZE)
