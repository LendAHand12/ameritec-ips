"""Colour glow check. A real face reflects the random colours the page shows and a
replay does not.

Under the glow policy the page tints the screen with the schedule in params["glow"]
while the frames are captured. Skin a few centimetres away picks up the colour and the
room behind picks up much less. A replayed video or injected frames carry their own
light, so face and background shift together or not at all.

All `*_ms` values are offsets from frame 0's capture time, which the SDK reports in its
capture-start event. `displayed` must match glowColour() in apps/verify/glow.js, and
tests/engine/test_glow.py runs both. The schedule has at most one change a second and
no saturated red, so it is safe for photosensitive users.

Each frame's measurement is the log-chromaticity of the forehead and cheeks minus that
of the background. White balance and exposure are per-channel gains on the whole frame,
so the subtraction cancels them. The shift from baseline is correlated with the
expected shift at lags of -1, 0 and +1 frame. Frames near a colour change are dropped
to allow for display and camera latency.
"""

import math
import secrets

import cv2
import numpy as np

from facetech_engine.checks.base import CheckResult

NAME = "glow"
VERSION = "glow-v2"

# Every colour keeps the page's #161616 cue text at 4.5:1 contrast or better, and none
# is a saturated red.
PALETTE = {
    "blue": (140, 185, 255),
    "cyan": (130, 225, 235),
    "green": (150, 230, 150),
    "yellow": (245, 225, 120),
    "peach": (255, 185, 140),
    "violet": (205, 165, 255),
}
NEUTRAL = (235, 235, 235)
STEP_COUNT = 4
FADE_MS = 250
GRAIN_MS = 50
FIRST_MS = (1100, 1300)
STEP_MS = (1300, 1700)
# The capture's last nominal frame is at 7700 ms.
END_MS_MIN = 7300
# The colours must move the face along two chroma directions, so some pair of expected
# shifts has to be at least this far from collinear (|sin| of the angle between them).
MIN_SPREAD_SIN = 0.5

DECIMALS = 4
EPS = 1e-6
CLIP_LEVEL = 250
DARK_SUM = 30
MIN_REGION_PIXELS = 24
MIN_EYE_DISTANCE_PX = 12.0
MIN_BACKGROUND_PIXELS = 300
LUMA = np.array([0.299, 0.587, 0.114])
_LINEAR = np.array(
    [
        (v / 255) / 12.92 if v / 255 <= 0.04045 else ((v / 255 + 0.055) / 1.055) ** 2.4
        for v in range(256)
    ]
)


def _grained(low: int, high: int, randbelow) -> int:
    return low + randbelow((high - low) // GRAIN_MS + 1) * GRAIN_MS


def draw_glow(randbelow=secrets.randbelow) -> dict:
    """Draw a fresh glow schedule. Tests pass their own `randbelow`."""
    names = sorted(PALETTE)
    while True:
        first = _grained(*FIRST_MS, randbelow)
        lengths = [_grained(*STEP_MS, randbelow) for _ in range(STEP_COUNT)]
        if first + sum(lengths) < END_MS_MIN:
            continue
        colours, previous = [], None
        for _ in range(STEP_COUNT):
            choices = [n for n in names if n != previous]
            previous = choices[randbelow(len(choices))]
            colours.append(previous)
        if _spread([_chroma_shift(PALETTE[c]) for c in colours]) < MIN_SPREAD_SIN:
            continue
        steps, at = [], first
        for colour, length in zip(colours, lengths):
            steps.append({"colour": colour, "rgb": list(PALETTE[colour]), "start_ms": at})
            at += length
        return {
            "version": VERSION,
            "neutral": list(NEUTRAL),
            "fade_ms": FADE_MS,
            "steps": steps,
            "end_ms": at,
        }


def _spread(shifts) -> float:
    """Largest |sin| of the angle between any two expected shifts."""
    best = 0.0
    for i, a in enumerate(shifts):
        for b in shifts[i + 1 :]:
            na, nb = float(np.linalg.norm(a)), float(np.linalg.norm(b))
            if na > EPS and nb > EPS:
                best = max(best, abs(float(a[0] * b[1] - a[1] * b[0])) / (na * nb))
    return best


def _rgb_ok(value) -> bool:
    return (
        isinstance(value, list)
        and len(value) == 3
        and all(type(v) is int and 0 <= v <= 255 for v in value)
    )


def _ms_ok(value) -> bool:
    return type(value) is int and 0 <= value <= 60_000


def valid(glow) -> bool:
    """Whether the schedule has the shape `displayed` needs. The page checks the same."""
    if not isinstance(glow, dict) or glow.get("version") != VERSION:
        return False
    if not (_rgb_ok(glow.get("neutral")) and _ms_ok(glow.get("fade_ms"))):
        return False
    steps = glow.get("steps")
    if not isinstance(steps, list) or not 1 <= len(steps) <= 8:
        return False
    last = -1
    for step in steps:
        if not isinstance(step, dict) or not _rgb_ok(step.get("rgb")):
            return False
        if not _ms_ok(step.get("start_ms")) or step["start_ms"] <= last:
            return False
        last = step["start_ms"]
    return _ms_ok(glow.get("end_ms")) and glow["end_ms"] > last


def displayed(glow: dict, t_ms: float) -> list[float]:
    """Unrounded sRGB colour the page shows t_ms after frame 0.

    Must match glowColour() in apps/verify/glow.js operation for operation."""
    neutral = glow["neutral"]
    fade = glow["fade_ms"]
    keys = [(s["start_ms"], s["rgb"]) for s in glow["steps"]]
    keys.append((glow["end_ms"], neutral))
    colour = previous = [float(v) for v in neutral]
    for start, rgb in keys:
        if t_ms < start:
            break
        weight = 1.0 if fade <= 0 else min(1.0, (t_ms - start) / fade)
        colour = [p + (r - p) * weight for p, r in zip(previous, rgb)]
        previous = [float(v) for v in rgb]
    return colour


def _log_chroma(linear) -> np.ndarray:
    r, g, b = (max(float(v), EPS) for v in linear)
    return np.array([math.log(r / g), math.log(b / g)])


def _linear_of(srgb) -> np.ndarray:
    values = np.clip(np.asarray(srgb, np.float64), 0, 255)
    low = np.floor(values).astype(int)
    high = np.minimum(low + 1, 255)
    frac = values - low
    return _LINEAR[low] * (1 - frac) + _LINEAR[high] * frac


def _chroma_shift(rgb, neutral=NEUTRAL) -> np.ndarray:
    return _log_chroma(_linear_of(rgb)) - _log_chroma(_linear_of(neutral))


def expected_shift(glow: dict, t_ms: float) -> np.ndarray:
    """Log-chroma of the displayed colour minus that of `neutral`."""
    return _chroma_shift(displayed(glow, t_ms), glow["neutral"])


def change_times(glow: dict) -> list[int]:
    return [s["start_ms"] for s in glow["steps"]] + [glow["end_ms"]]


def regions(face) -> list[tuple[float, float, float, float]] | None:
    """Forehead, left cheek, right cheek boxes (x0, y0, x1, y1) from landmarks_5."""
    points = np.asarray((face or {}).get("landmarks_5") or (), np.float64)
    if points.shape != (5, 2) or not np.isfinite(points).all():
        return None
    left_eye, right_eye, _nose, left_mouth, right_mouth = points
    eye_distance = float(np.hypot(*(right_eye - left_eye)))
    if eye_distance < MIN_EYE_DISTANCE_PX:
        return None
    eye_y = (left_eye[1] + right_eye[1]) / 2.0
    mouth_y = (left_mouth[1] + right_mouth[1]) / 2.0
    mid_x = (left_eye[0] + right_eye[0]) / 2.0
    boxes = [
        (
            mid_x - 0.45 * eye_distance,
            eye_y - 0.75 * eye_distance,
            mid_x + 0.45 * eye_distance,
            eye_y - 0.35 * eye_distance,
        )
    ]
    half = 0.18 * eye_distance
    cheek_y = eye_y + 0.55 * (mouth_y - eye_y)
    for eye, mouth in ((left_eye, left_mouth), (right_eye, right_mouth)):
        cx = (eye[0] + mouth[0]) / 2.0
        boxes.append((cx - half, cheek_y - half, cx + half, cheek_y + half))
    return boxes


def _usable(pixels: np.ndarray) -> np.ndarray:
    return (pixels < CLIP_LEVEL).all(axis=1) & (pixels.sum(axis=1) >= DARK_SUM)


def _region(rgb, box, bbox):
    """(log-chroma or None, luma, clipped fraction) of one face region."""
    height, width = rgb.shape[:2]
    x0, y0, x1, y1 = box
    # A turned head: a cheek box outside the face box is on hair or background.
    if bbox is not None and (x0 < bbox[0] or x1 > bbox[2]):
        return None, None, None
    x0, y0 = max(0, int(round(x0))), max(0, int(round(y0)))
    x1, y1 = min(width, int(round(x1))), min(height, int(round(y1)))
    if (x1 - x0) * (y1 - y0) < MIN_REGION_PIXELS:
        return None, None, None
    pixels = rgb[y0:y1, x0:x1].reshape(-1, 3)
    keep = _usable(pixels)
    luma = float((pixels @ LUMA).mean())
    clipped = float((pixels >= CLIP_LEVEL).any(axis=1).mean())
    if keep.sum() < max(MIN_REGION_PIXELS, len(pixels) // 2):
        return None, luma, clipped
    return _log_chroma(_LINEAR[pixels[keep]].mean(axis=0)), luma, clipped


def _background(rgb, bbox):
    """Log-chroma of the frame outside a band around the face box. The band runs down
    to the bottom edge to exclude neck, shoulders and hands."""
    height, width = rgb.shape[:2]
    x0, y0, x1, y1 = bbox
    w, h = x1 - x0, y1 - y0
    mask = np.ones((height, width), bool)
    bx0, bx1 = max(0, int(x0 - 0.5 * w)), min(width, int(math.ceil(x1 + 0.5 * w)))
    by0 = max(0, int(y0 - 0.6 * h))
    mask[by0:, bx0:bx1] = False
    pixels = rgb[::2, ::2][mask[::2, ::2]]
    pixels = pixels[_usable(pixels)]
    if len(pixels) < MIN_BACKGROUND_PIXELS:
        return None
    return _log_chroma(_LINEAR[pixels].mean(axis=0))


def measure(image, face) -> dict | None:
    """One frame's face regions and background, or None without a usable face."""
    boxes = regions(face)
    if image is None or boxes is None:
        return None
    rgb = cv2.cvtColor(image, cv2.COLOR_BGR2RGB)
    bbox = face.get("bbox")
    bbox = [float(v) for v in bbox] if bbox is not None and len(bbox) == 4 else None
    found = [_region(rgb, box, bbox) for box in boxes]
    lumas = [luma for _, luma, _ in found if luma is not None]
    clipped = [c for _, _, c in found if c is not None]
    # Medians, so one blown region (a highlight, a hand) doesn't make the face too bright.
    return {
        "chroma": [c for c, _, _ in found],
        "luma": float(np.median(lumas)) if lumas else None,
        "clipped": float(np.median(clipped)) if clipped else None,
        "background": None if bbox is None else _background(rgb, bbox),
    }


def _correlate(observed: np.ndarray, expected: np.ndarray):
    """Centred (per channel) correlation and gain of observed on expected."""
    o = observed - observed.mean(axis=0)
    e = expected - expected.mean(axis=0)
    ee, oo = float((e * e).sum()), float((o * o).sum())
    if ee < EPS or oo <= 0:
        return 0.0, 0.0, ee
    oe = float((o * e).sum())
    return oe / math.sqrt(ee * oo), oe / ee, ee


def _r(value):
    return None if value is None else round(float(value), DECIMALS)


def _vec(value):
    return None if value is None else [_r(v) for v in value]


class Glow:
    name = NAME
    defaults = {
        "mode": "enforce",
        # A replay can produce every inconclusive reason on purpose (overexpose, crop
        # the background, drop frames), so inconclusive refuses. A genuine user in
        # direct sunlight gets a retryable LOW_QUALITY. Without a glow schedule the
        # check is skipped instead.
        "on_inconclusive": "refuse",
        "min_correlation": 0.6,
        # Gain is observed over expected log-chroma shift. Screen light worth a few
        # percent of the face's illumination gives 0.01-0.1; pixel noise alone stays
        # under 0.005 whatever its correlation.
        "min_gain": 0.006,
        # A +-1 frame lag must beat lag 0 by this much to be called `lag`.
        "lag_margin": 0.15,
        "min_baseline_frames": 2,
        "min_glow_frames": 3,
        "min_regions": 2,
        "guard_before_ms": 100,
        "guard_after_ms": 200,
        # Above this baseline luma (0-255) or clipped share, a phone screen's light is
        # lost in the ambient light.
        "bright_luma": 215,
        "bright_clipped": 0.25,
    }

    def run(self, ctx, config: dict) -> CheckResult:
        glow = _glow_of(ctx)
        if glow is None:
            return CheckResult(NAME, "skipped", None, "no_glow", {})
        cfg = {**self.defaults, **config}
        frames = ctx.frames
        origin = frames[0]["ts_ms"]
        offsets = [f["ts_ms"] - origin for f in frames]
        first = glow["steps"][0]["start_ms"]
        before = cfg["guard_before_ms"]
        after = glow["fade_ms"] + cfg["guard_after_ms"]
        changes = change_times(glow)
        tracked = ctx.tracked or [None] * len(frames)

        rows = []
        for i, t in enumerate(offsets):
            if t < first - before:
                state = "baseline"
            elif any(T - before <= t < T + after for T in changes):
                state = "fade"
            else:
                state = "glow"
            face = tracked[i]
            m = None if face is None or state == "fade" else measure(ctx.image(i), face)
            rows.append({"i": i, "t": int(t), "state": state, "m": m, "face": face is not None})

        detail = {
            "version": VERSION,
            "schedule": [[s.get("colour"), s["start_ms"]] for s in glow["steps"]]
            + [["end", glow["end_ms"]]],
            "thresholds": {k: v for k, v in cfg.items() if k not in {"mode", "on_inconclusive"}},
        }

        def finish(outcome, reason, score=None):
            detail["reason"] = reason
            detail["frames"] = [_frame_detail(row) for row in rows]
            return CheckResult(NAME, outcome, _r(score), reason, detail)

        if sum(row["face"] for row in rows) < cfg["min_baseline_frames"] + cfg[
            "min_glow_frames"
        ]:
            return finish("inconclusive", "no_face")
        base_rows = [r for r in rows if r["state"] == "baseline" and r["m"] is not None]
        lumas = [r["m"]["luma"] for r in base_rows if r["m"]["luma"] is not None]
        clipped = [r["m"]["clipped"] for r in base_rows if r["m"]["clipped"] is not None]
        if lumas:
            detail["baseline_luma"] = _r(np.mean(lumas))
            detail["baseline_clipped"] = _r(np.mean(clipped)) if clipped else None
            if np.mean(lumas) > cfg["bright_luma"] or (
                clipped and np.mean(clipped) > cfg["bright_clipped"]
            ):
                return finish("inconclusive", "too_bright")

        # Face minus background per region. A region counts only if it has a baseline.
        for row in rows:
            m = row["m"]
            row["diff"] = (
                None
                if m is None or m["background"] is None
                else [None if c is None else c - m["background"] for c in m["chroma"]]
            )
        base = [r for r in rows if r["state"] == "baseline" and r["diff"] is not None]
        base = [r for r in base if sum(d is not None for d in r["diff"]) >= cfg["min_regions"]]
        if len(base) < cfg["min_baseline_frames"]:
            reason = (
                "no_background"
                if any(r["m"] is not None and r["m"]["background"] is None for r in base_rows)
                else "no_baseline"
            )
            return finish("inconclusive", reason)
        reference = {}
        for k in range(3):
            values = [r["diff"][k] for r in base if r["diff"][k] is not None]
            if values:
                reference[k] = np.mean(values, axis=0)
        for row in rows:
            diff = row["diff"]
            shifts = (
                []
                if diff is None
                else [diff[k] - ref for k, ref in reference.items() if diff[k] is not None]
            )
            row["observed"] = (
                np.mean(shifts, axis=0) if len(shifts) >= cfg["min_regions"] else None
            )
            row["regions"] = len(shifts)
            row["expected"] = expected_shift(glow, row["t"])

        used = [r for r in rows if r["observed"] is not None]
        glowing = [r for r in used if r["state"] == "glow"]
        if len(glowing) < cfg["min_glow_frames"]:
            return finish("inconclusive", "too_few_frames")

        by_lag = {}
        for lag in (-1, 0, 1):
            # At lag k, frame i shows the schedule as of frame i - k. Before frame 0
            # that is neutral; frames whose i - k runs past the end are left out.
            pairs = [
                (r["observed"], _lagged(glow, offsets, r["i"] - lag))
                for r in used
                if r["i"] - lag < len(offsets)
            ]
            o = np.array([p[0] for p in pairs])
            e = np.array([p[1] for p in pairs])
            by_lag[lag] = _correlate(o, e)
        correlation, gain, spread = by_lag[0]
        detail.update(
            {
                "correlation": _r(correlation),
                "gain": _r(gain),
                "lags": {str(k): _r(v[0]) for k, v in by_lag.items()},
                "used": len(used),
                "glow_frames": len(glowing),
            }
        )
        if spread < EPS:
            return finish("inconclusive", "too_few_frames")
        strong = gain >= cfg["min_gain"]
        if correlation >= cfg["min_correlation"] and strong:
            return finish("pass", None, correlation)
        best = max((-1, 1), key=lambda k: by_lag[k][0])
        if (
            by_lag[best][0] >= cfg["min_correlation"]
            and by_lag[best][1] >= cfg["min_gain"]
            and by_lag[best][0] - correlation >= cfg["lag_margin"]
        ):
            return finish("fail", "lag", correlation)
        if correlation <= -cfg["min_correlation"] and -gain >= cfg["min_gain"]:
            return finish("fail", "negative_gain", correlation)
        if correlation >= cfg["min_correlation"]:
            return finish("fail", "low_gain", correlation)
        return finish("fail", "low_correlation", correlation)


def _lagged(glow, offsets, j) -> np.ndarray:
    if j < 0:
        return expected_shift(glow, -1.0)
    return expected_shift(glow, offsets[j])


def _glow_of(ctx):
    params = None
    if ctx is None:
        return None
    if ctx.verdict is not None and ctx.verdict.params is not None:
        params = ctx.verdict.params
    elif ctx.record is not None:
        params = ctx.record.get("params")
    glow = params.get("glow") if isinstance(params, dict) else None
    return glow if valid(glow) else None


def _frame_detail(row) -> dict:
    m = row["m"]
    out = {"t": row["t"], "state": row["state"]}
    if not row["face"]:
        out["why"] = "no_face"
    elif m is None and row["state"] != "fade":
        out["why"] = "no_landmarks"
    if m is not None:
        out["luma"] = _r(m["luma"]) if m["luma"] is not None else None
        out["regions"] = row.get("regions", sum(c is not None for c in m["chroma"]))
        if m["background"] is None:
            out["why"] = "no_background"
    if row.get("expected") is not None:
        out["expected"] = _vec(row["expected"])
    if row.get("observed") is not None:
        out["observed"] = _vec(row["observed"])
    return out


CHECKS = (Glow(),)
