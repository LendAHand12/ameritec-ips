"""Enrolment-specific decisions, applied by pipeline.py.

Under a single-turn policy the template comes from one photo, the sharpest of the most
frontal settle frames. A fake face accepted at enrolment unlocks the account for good,
so with PAD_GEOMETRY=on the nose check must also be conclusive.
"""

import os
from collections import Counter

import cv2
import numpy as np

from facetech_engine import challenge, geometry, imaging
from facetech_engine.pose import yaw_log_ratio

TEMPLATE_FRAMES_MIN = 3
TEMPLATE_FRAMES_MAX = 5
FRONTAL_CANDIDATES = 6
FRONTAL_POOL = 8
# Used when the challenge has no settle time: the first third of the scan.
FALLBACK_SETTLE_FRAMES = 4
CROP_SCALE = 1.0
CROP_SIZE = 112

FACE_MIN_PX = 64
LUMA_MIN = 40.0
LUMA_MAX = 220.0
SHARPNESS_MIN = 15.0

QUALITY_MESSAGES = {
    "small": "enrolment quality: face too small",
    "dark": "enrolment quality: face too dark",
    "bright": "enrolment quality: face too bright",
    "blurry": "enrolment quality: face too blurry",
    "frames": "enrolment quality: too few frontal frames",
}

GEOMETRY = "pad_enrol_geometry"

def photo_wanted() -> bool:
    return challenge.selected_policy() in challenge.SINGLE_TURN_POLICIES

def sharpness(patch) -> float:
    return float(
        cv2.Laplacian(cv2.cvtColor(patch, cv2.COLOR_BGR2GRAY), cv2.CV_64F).var()
    )

def frontal_pool(detections, ts_ms, settle_ms) -> list[tuple[int, float]]:
    """Up to FRONTAL_POOL (index, yaw) settle frames, most frontal first."""
    if len(ts_ms) != len(detections) or not ts_ms:
        return []
    if settle_ms is None:
        settle = range(min(FALLBACK_SETTLE_FRAMES, len(detections)))
    else:
        settle = [i for i in range(len(detections)) if ts_ms[i] - ts_ms[0] <= settle_ms]
    pool = []
    for i in settle:
        if detections[i] is None:
            continue
        yaw = yaw_log_ratio(detections[i])
        if yaw is not None and np.isfinite(yaw):
            pool.append((i, float(yaw)))
    return sorted(pool, key=lambda item: (abs(item[1]), item[0]))[:FRONTAL_POOL]

def floor_failures(face_px: float, luma: float, sharp: float) -> list[str]:
    failed = []
    if face_px < FACE_MIN_PX:
        failed.append("small")
    if luma < LUMA_MIN:
        failed.append("dark")
    elif luma > LUMA_MAX:
        failed.append("bright")
    if sharp < SHARPNESS_MIN:
        failed.append("blurry")
    return failed

def photo(ctx) -> dict:
    tracked = ctx.tracked
    pool = frontal_pool(tracked, ctx.ts_ms, ctx.settle_ms)
    frames, passed = [], []
    for i, yaw in pool[:FRONTAL_CANDIDATES]:
        image = ctx.image(i)
        if image is None:
            continue
        try:
            patch = imaging.crop(image, tracked[i]["bbox"], CROP_SCALE, CROP_SIZE)
        except ValueError:
            continue
        face_px = float(tracked[i]["bbox"][3]) - float(tracked[i]["bbox"][1])
        luma = float(cv2.cvtColor(patch, cv2.COLOR_BGR2GRAY).mean())
        sharp = sharpness(patch)
        failed = floor_failures(face_px, luma, sharp)
        frames.append(
            {
                "index": i,
                "yaw": round(yaw, 4),
                "sharpness": round(sharp, 1),
                "face_px": round(face_px),
                "luma": round(luma, 1),
                "failed": failed,
            }
        )
        if not failed:
            passed.append((-sharp, abs(yaw), i))
    chosen = [i for _, _, i in sorted(passed)[:TEMPLATE_FRAMES_MAX]]
    record = {"indices": chosen, "candidates": len(frames), "frames": frames}
    if len(chosen) >= TEMPLATE_FRAMES_MIN:
        return {"index": chosen[0], **record}
    counts = Counter(reason for frame in frames for reason in frame["failed"])
    order = list(QUALITY_MESSAGES)
    reason = "frames"
    if counts:
        reason = max(counts, key=lambda r: (counts[r], -order.index(r)))
    return {"index": None, "reason": reason, **record}

def geometry_mode() -> str:
    """The enrolment bar's reading of PAD_GEOMETRY: off, log or on.

    Empty and unknown values are off here, unlike geometry.mode() where empty means
    enforce. test_pad_geometry_readings pins both readings."""
    value = os.environ.get(geometry.MODE_ENV, "").strip().lower()
    return value if value in {"log", "on"} else "off"

def bar(geometry_record: dict | None) -> dict | None:
    """The enrolment bar's decision, or None when it is off.

    `would_refuse` lists what failed. `refuse` holds the same only when the bar is on."""
    mode = geometry_mode()
    if mode == "off":
        return None
    outcome = (geometry_record or {}).get("outcome")
    ok = outcome == "scored"
    would = [] if ok else [GEOMETRY]
    return {
        "geometry": {"mode": mode, "outcome": outcome, "ok": ok},
        "would_refuse": would,
        "refuse": would if mode == "on" else [],
    }
