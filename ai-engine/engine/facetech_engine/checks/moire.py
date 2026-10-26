"""Moire check. A screen replay leaves a sharp peak in the face crop's mid-frequency
band.

The score ramps from `floor` (a sure replay) to `live` (a sure live face). Until both
are calibrated the outcome is inconclusive ("uncalibrated"), which never refuses, so
the policy can enforce the check before thresholds exist.
"""

import statistics

import numpy as np

from facetech_engine import liveness
from facetech_engine.checks.base import scored

MOIRE_BAND_LO = 0.35
MOIRE_BAND_HI = 0.85
UNCALIBRATED = "uncalibrated"


def _ring_mask(shape: tuple[int, int]) -> np.ndarray:
    h, w = shape
    yy = np.arange(h).reshape(-1, 1) - h / 2.0
    xx = np.arange(w).reshape(1, -1) - w / 2.0
    radius = np.hypot(yy / (h / 2.0), xx / (w / 2.0))
    return (radius >= MOIRE_BAND_LO) & (radius <= MOIRE_BAND_HI)


def _moire_peakiness(crop: np.ndarray) -> float | None:
    h, w = crop.shape[:2]
    if h < 8 or w < 8:
        return None
    window = np.outer(np.hanning(h), np.hanning(w))
    spectrum = np.abs(np.fft.fftshift(np.fft.fft2(crop * window)))
    band = spectrum[_ring_mask((h, w))]
    median = float(np.median(band))
    if median <= 0.0:
        return None
    return float(band.max() / median)


def moire_reading(crops: list, config: dict) -> tuple[float | None, dict]:
    scores = [
        peak
        for crop in crops
        if crop is not None and (peak := _moire_peakiness(crop)) is not None
    ]
    detail: dict = {"usable_frames": len(scores)}
    if len(scores) < liveness.MIN_USABLE_FRAMES:
        detail["reason"] = (
            f"fewer than {liveness.MIN_USABLE_FRAMES} frames with a usable crop"
        )
        return None, detail
    peakiness = float(statistics.median(scores))
    detail.update(
        {
            "peakiness": round(peakiness, 3),
            "max_peakiness": round(max(scores), 3),
            "band": [MOIRE_BAND_LO, MOIRE_BAND_HI],
        }
    )
    if config["floor"] is None or config["live"] is None:
        detail["reason"] = UNCALIBRATED
        return None, detail
    return liveness._ramp(peakiness, config["floor"], config["live"]), detail


class Moire:
    name = "moire"
    defaults = {
        "mode": "log",
        "floor": None,
        "live": None,
        # Too few usable crops is already refused by PAD and liveness, so a blurry
        # genuine crop shouldn't add a second refusal here.
        "on_inconclusive": "pass",
    }

    def run(self, ctx, config: dict):
        score, detail = moire_reading(liveness.gray_crops(ctx), config)
        return scored(self.name, score, detail, liveness.LIVENESS_THRESHOLD)


CHECKS = (Moire(),)
