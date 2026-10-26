"""Shape change that only a face with depth shows.

On an approach (MOVE_CLOSER) a flat picture scales uniformly and a real face deforms. A
single turn has no approach, so it is read from the turn instead: the mouth sits in
front of the eyes, so on a real head it shifts sideways against the eye line as the
head turns, while a flat picture keeps it under the eye midpoint. The nose is left out
of the turn reading because the geometry check already scores it.

There are no measured thresholds yet, so the outcome is inconclusive with the depth
index in `detail`.
"""

import statistics

import numpy as np

from facetech_engine import challenge, liveness
from facetech_engine.checks.base import action_of, scored
from facetech_engine.pose import face_lengths, yaw_log_ratio

DEPTH_NEAR_FRAMES = 3

DEPTH_MIN_SCALE_GAIN = 0.05

# A frame counts as turned from this far off the straight frames' yaw, the floor the
# challenge itself asks for.
DEPTH_TURNED_YAW = liveness.YAW_DELTA_FLOOR
DEPTH_MIN_TURNED_FRAMES = 2


def _shape_ratios(detection: dict) -> tuple[float, float, float] | None:
    lengths = face_lengths(detection)
    if lengths is None:
        return None
    interocular, eye_to_mouth, mouth_width, nose_offset = lengths
    return (
        interocular / eye_to_mouth,
        nose_offset / eye_to_mouth,
        mouth_width / interocular,
    )


def _mouth_shift(detection: dict) -> float | None:
    """The mouth midpoint's offset from the eye midpoint along the eye line, in
    eye-to-mouth lengths. Measuring along the eye line keeps roll out of it."""
    lengths = face_lengths(detection)
    if lengths is None:
        return None
    p = np.asarray(detection["landmarks_5"], dtype=np.float64)
    axis = (p[1] - p[0]) / lengths[0]
    eye_mid, mouth_mid = (p[0] + p[1]) / 2.0, (p[3] + p[4]) / 2.0
    return float(np.dot(mouth_mid - eye_mid, axis)) / lengths[1]


def _straight_end(usable, origin, settle_ms, detail):
    straight = [
        x for x in usable if settle_ms is None or x[0] - origin <= settle_ms
    ]
    if len(straight) < liveness.MIN_SETTLE_FRAMES:
        straight = usable[: max(1, len(usable) // 3)]
        detail["far_end"] = "leading third"
    else:
        detail["far_end"] = "settle window"
    return straight


def turn_reading(frames, detections, settle_ms, config) -> tuple[float | None, dict]:
    """Depth from a single turn: how far the mouth shifts against the eye line per unit
    of turn, signed so a real head reads positive and a flat picture about zero."""
    usable = []
    for f, d in zip(frames, detections):
        if d is None:
            continue
        yaw, shift = yaw_log_ratio(d), _mouth_shift(d)
        if yaw is not None and shift is not None:
            usable.append((f["ts_ms"], yaw, shift))
    detail: dict = {"basis": "turn", "usable_frames": len(usable)}
    if len(usable) < liveness.MIN_USABLE_FRAMES:
        detail["reason"] = (
            f"fewer than {liveness.MIN_USABLE_FRAMES} frames with usable landmarks"
        )
        return None, detail

    straight = _straight_end(usable, frames[0]["ts_ms"], settle_ms, detail)
    base_yaw = statistics.median([y for _, y, _ in straight])
    base_shift = statistics.median([s for _, _, s in straight])
    turned = [
        (y, s) for _, y, s in usable if abs(y - base_yaw) >= DEPTH_TURNED_YAW
    ]
    detail.update({"straight_frames": len(straight), "turned_frames": len(turned)})
    if len(turned) < DEPTH_MIN_TURNED_FRAMES:
        detail["reason"] = (
            f"fewer than {DEPTH_MIN_TURNED_FRAMES} frames turned by {DEPTH_TURNED_YAW}"
        )
        return None, detail

    yaw_change = statistics.median([y for y, _ in turned]) - base_yaw
    shift_change = statistics.median([s for _, s in turned]) - base_shift
    detail.update(
        {
            "yaw_change": round(yaw_change, 4),
            "mouth_shift": round(shift_change, 5),
            "depth_index": round(shift_change * np.sign(yaw_change) / abs(yaw_change), 5),
        }
    )
    floor, live, ceiling = config["turn_floor"], config["turn_live"], config["turn_ceiling"]
    if floor is None or live is None or ceiling is None:
        detail["reason"] = "no measured threshold yet"
        return None, detail
    return liveness._band(detail["depth_index"], floor, live, ceiling), detail


def depth_reading(frames, detections, settle_ms, config) -> tuple[float | None, dict]:
    ratios = [None if d is None else _shape_ratios(d) for d in detections]
    scales = [None if d is None else liveness._scale_proxy(d) for d in detections]

    usable = [
        (f["ts_ms"], r, sc)
        for f, r, sc in zip(frames, ratios, scales)
        if r is not None and sc is not None
    ]
    detail: dict = {"usable_frames": len(usable)}
    if len(usable) < liveness.MIN_USABLE_FRAMES:
        detail["reason"] = (
            f"fewer than {liveness.MIN_USABLE_FRAMES} frames with usable landmarks"
        )
        return None, detail

    far = [(r, sc) for _, r, sc in _straight_end(usable, frames[0]["ts_ms"], settle_ms, detail)]
    near = [(r, sc) for _, r, sc in usable[-DEPTH_NEAR_FRAMES:]]

    far_ratios = [statistics.median([r[k] for r, _ in far]) for k in range(3)]
    near_ratios = [statistics.median([r[k] for r, _ in near]) for k in range(3)]
    scale_gain = statistics.median([sc for _, sc in near]) - statistics.median(
        [sc for _, sc in far]
    )
    changes = [
        abs(n - f) / f if f > 0.0 else 0.0 for f, n in zip(far_ratios, near_ratios)
    ]
    deformation = statistics.fmean(changes)
    detail.update(
        {
            "far_frames": len(far),
            "near_frames": len(near),
            "scale_gain": round(scale_gain, 4),
            "ratio_change": [round(c, 5) for c in changes],
            "deformation": round(deformation, 5),
        }
    )
    if scale_gain < DEPTH_MIN_SCALE_GAIN:
        detail["reason"] = (
            f"scale gain {scale_gain:.3f} below {DEPTH_MIN_SCALE_GAIN}: no approach "
            "to measure shape change against"
        )
        return None, detail
    detail["depth_index"] = round(deformation / scale_gain, 5)

    floor, live, ceiling = config["floor"], config["live"], config["ceiling"]
    if floor is None or live is None or ceiling is None:
        detail["reason"] = "no measured threshold yet"
        return None, detail
    return liveness._band(detail["depth_index"], floor, live, ceiling), detail


class Depth:
    name = "depth"
    defaults = {
        "mode": "log",
        "floor": None,
        "live": None,
        "ceiling": None,
        # The turn reading is on another scale, so it has its own band.
        "turn_floor": None,
        "turn_live": None,
        "turn_ceiling": None,
        # Genuine users with small turns or fast captures often lack enough frames for a
        # reading, so a missing score shouldn't refuse.
        "on_inconclusive": "pass",
    }

    def run(self, ctx, config: dict):
        verdict = ctx.verdict
        settle_ms = ctx.settle_ms if verdict is not None and verdict.ok else None
        read = turn_reading if action_of(ctx) in challenge.SINGLE_TURN_ACTIONS else depth_reading
        score, detail = read(ctx.frames, ctx.tracked, settle_ms, config)
        return scored(self.name, score, detail, liveness.LIVENESS_THRESHOLD)


CHECKS = (Depth(),)
