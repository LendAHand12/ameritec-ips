import hashlib
import statistics
from dataclasses import dataclass

import cv2
import numpy as np

from facetech_engine import challenge as challenge_mod
from facetech_engine.anti_spoof import SINGLE_POLICY_VERSION
from facetech_engine.pose import face_lengths, yaw_log_ratio

LIVENESS_THRESHOLD = 0.5

PHASH_SIDE = 64

PHASH_NEAR_HAMMING = 8

DUPLICATE_CROP_EPS = 0.75

MAX_IDENTICAL_FRAMES = 3

MOTION_FLOOR = 0.75

MOTION_LIVE = 3.0

# Single turn (LOOK_LEFT / LOOK_RIGHT) only. The SDK samples every 700 ms; a still hold
# of up to SINGLE_TURN_SETTLE_MS_MAX gives 6 near-identical frames, so the hold may
# repeat, and motion compares frames SINGLE_MOTION_STRIDE apart (1400 ms).
SINGLE_TURN_CADENCE_MS = 700
SINGLE_MAX_IDENTICAL_FRAMES = 6
SINGLE_MOTION_STRIDE = 2

LANDMARK_JITTER_FLOOR = 0.004
LANDMARK_JITTER_LIVE = 0.02
LANDMARK_JITTER_CEILING = 0.60

CENTRE_DRIFT_LIVE = 0.01
CENTRE_DRIFT_CEILING = 0.50

MIN_USABLE_FRAMES = 4

# In log(eye-nose ratio) units, about 2.4 x tan(yaw): 0.35 is ~8 deg, 0.60 ~14 deg.
# Issued targets sit in the lower half of the band (0.35-0.475). Live phone turns
# measured on 26 Sep 2026 reached 0.94-2.39, so genuine users clear it easily, while a
# tilted photo or screen can't reach it by perspective alone. Keep this above
# anti_spoof.TURNED_YAW_MIN so the relaxed turn PAD starts below the floor.
YAW_DELTA_FLOOR = 0.35
YAW_DELTA_LIVE = 0.60

YAW_OPPOSITE_CEILING = 0.20

SCALE_DELTA_FLOOR = 0.22
SCALE_DELTA_LIVE = 0.47

SCALE_OPPOSITE_CEILING = 0.15

SCALE_SETTLE_CEILING = 0.08

YAW_SETTLE_CEILING = 0.10

# A yaw turn is scored on its best run of TURN_HOLD_FRAMES consecutive usable frames
# (1.4 s at 700 ms), so a one-frame peak or landmark glitch doesn't count.
TURN_HOLD_FRAMES = 2
# A wrong-way start that the person then corrects is tolerated up to this fraction of
# the correct turn's peak. A clip that turns fully both ways fails either direction, as
# does any wrong-way move once the held turn has started.
CORRECTION_RATIO = 0.5
# From this many hold frames up, the one furthest from the median is ignored for stillness.
SETTLE_OUTLIER_MIN_FRAMES = 4

SCALE_RAMP_SPAN = SCALE_DELTA_LIVE - SCALE_DELTA_FLOOR
YAW_RAMP_SPAN = YAW_DELTA_LIVE - YAW_DELTA_FLOOR

MIN_SETTLE_FRAMES = 2

INSUFFICIENT_SETTLE_REASON = "insufficient frames in settle window"

MIN_APPROACH_FRAMES = 2

CAPTURE_CADENCE_MS = 500

MIN_FRAME_GAP_MS = 12
MAX_FRAME_GAP_MS = 1500

MAX_IMPLAUSIBLE_GAP_FRACTION = 0.25

MAX_SCAN_SPAN_MS = 30_000

@dataclass(frozen=True)
class Signal:
    name: str
    score: float | None
    detail: dict
    advisory: bool = False

    @property
    def ok(self) -> bool | None:
        return None if self.score is None else self.score >= LIVENESS_THRESHOLD

    @property
    def votes(self) -> bool:
        return not self.advisory and self.score is not None

    def as_dict(self) -> dict:
        body = {
            "score": None if self.score is None else round(self.score, 4),
            "ok": self.ok,
            **self.detail,
        }
        if self.advisory:
            body["advisory"] = True
        return body


@dataclass(frozen=True)
class LivenessResult:
    score: float
    signals: dict[str, Signal]

    @property
    def live(self) -> bool:
        return self.score >= LIVENESS_THRESHOLD

    @property
    def failed(self) -> list[str]:
        voting = [s for s in self.signals.values() if s.votes]
        ordered = sorted(voting, key=lambda s: s.score)
        return [s.name for s in ordered if not s.ok]

    @property
    def retryable(self) -> bool:
        failing = [s for s in self.signals.values() if s.votes and not s.ok]
        return bool(failing) and all(s.detail.get("retryable") for s in failing)

    def as_dict(self) -> dict:
        return {
            "live": self.live,
            "score": round(self.score, 4),
            "threshold": LIVENESS_THRESHOLD,
            "signals": {name: s.as_dict() for name, s in self.signals.items()},
        }


def check_liveness(ctx) -> LivenessResult:
    """Score the voting liveness signals for a ScanContext.

    Depth and moire live in checks/; with_advisory adds them to the result as
    non-voting signals."""
    frames, detections, challenge = ctx.frames, ctx.tracked, ctx.verdict
    if len(frames) != len(detections):
        raise ValueError(
            f"frames/detections length mismatch: {len(frames)} vs {len(detections)}"
        )
    images = [ctx.image(i) for i in range(len(frames))]
    crops = gray_crops(ctx)
    single = ctx.policy == SINGLE_POLICY_VERSION
    signals = {
        s.name: s
        for s in (
            _duplicate_signal(frames, images, crops, single),
            _motion_signal(crops, single),
            _landmark_signal(detections),
            _timing_signal(frames, challenge),
            _challenge_signal(frames, detections, challenge),
        )
    }
    voting = [s.score for s in signals.values() if s.votes]

    return LivenessResult(score=min(voting, default=0.0), signals=signals)


ADVISORY_CHECKS = ("depth", "moire")


def with_advisory(result: LivenessResult, checks) -> LivenessResult:
    """Return `result` with the advisory checks added as non-voting signals."""
    extra = {
        c.name: Signal(name=c.name, score=c.score, detail=c.detail, advisory=True)
        for name in ADVISORY_CHECKS
        for c in checks
        if c.name == name and c.outcome in {"pass", "fail", "inconclusive"}
    }
    return LivenessResult(score=result.score, signals={**result.signals, **extra})


def _ramp(value: float, fail_at: float, pass_at: float) -> float:
    return max(0.0, min(1.0, 0.5 + 0.5 * (value - fail_at) / (pass_at - fail_at)))


def _band(value: float, floor: float, live: float, ceiling: float) -> float:
    return min(_ramp(value, floor, live), _ramp(value, ceiling, live))


def phash(img, side: int = PHASH_SIDE) -> int:
    """side x side bits: each pixel of the downscaled grey image above its mean, first
    pixel most significant."""
    gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
    small = cv2.resize(
        gray, (side, side), interpolation=cv2.INTER_AREA
    ).astype(np.float32)
    bits = (small > small.mean()).ravel()
    packed = np.packbits(bits)  # big-endian bit order, zero-padded to whole bytes
    return int.from_bytes(packed.tobytes(), "big") >> (8 * packed.size - bits.size)


def _same_picture(digests, hashes, crops, i: int, j: int) -> bool:
    if digests[i] == digests[j]:
        return True
    if hashes[i] is None or hashes[j] is None:
        return False
    if (hashes[i] ^ hashes[j]).bit_count() > PHASH_NEAR_HAMMING:
        return False
    if crops[i] is None or crops[j] is None:
        return True
    return float(np.mean(np.abs(crops[i] - crops[j]))) <= DUPLICATE_CROP_EPS


def _duplicate_signal(
    frames: list[dict], images: list, crops: list, single: bool = False
) -> Signal:
    digests = [hashlib.sha256(f["jpeg_bytes"]).hexdigest() for f in frames]
    hashes = [None if img is None else phash(img) for img in images]

    group = list(range(len(frames)))
    for i in range(len(frames)):
        for j in range(i + 1, len(frames)):
            if group[j] == j and _same_picture(digests, hashes, crops, i, j):
                group[j] = group[i]
    sizes: dict[int, int] = {}
    for owner in group:
        sizes[owner] = sizes.get(owner, 0) + 1

    limit = SINGLE_MAX_IDENTICAL_FRAMES if single else MAX_IDENTICAL_FRAMES
    detail = {
        "frames": len(frames),
        "distinct_sha256": len(set(digests)),
        "distinct_images": len(sizes),
        "largest_identical_group": max(sizes.values(), default=0),
        "undecodable_frames": sum(h is None for h in hashes),
    }
    if single:
        detail["max_identical_frames"] = limit
    return Signal(
        name="duplicates",
        score=_ramp(max(sizes.values(), default=0), limit + 0.5, 1.0),
        detail=detail,
    )


def gray_crops(ctx) -> list:
    """Grey float32 crops of the tracked faces, None where a frame has no face.

    Cached on the context because the moire check reads them too, so callers must not
    modify the arrays."""
    cached = getattr(ctx, "gray_crops", None)
    if cached is not None:
        return cached
    crops = [
        None
        if (aligned := ctx.aligned(i)) is None
        else cv2.cvtColor(aligned, cv2.COLOR_BGR2GRAY).astype(np.float32)
        for i in range(len(ctx.frames))
    ]
    if hasattr(ctx, "gray_crops"):
        ctx.gray_crops = crops
    return crops


def _motion_signal(crops: list, single: bool = False) -> Signal:
    stride = SINGLE_MOTION_STRIDE if single else 1
    diffs = [
        float(np.mean(np.abs(a - b)))
        for a, b in zip(crops, crops[stride:])
        if a is not None and b is not None
    ]
    usable = sum(c is not None for c in crops)
    if not diffs or usable < MIN_USABLE_FRAMES:
        return Signal(
            name="motion",
            score=0.0,
            detail={
                "usable_frames": usable,
                "pairs": len(diffs),
                "reason": f"fewer than {MIN_USABLE_FRAMES} frames with a usable face",
            },
        )
    mean_diff = statistics.fmean(diffs)
    detail = {
        "usable_frames": usable,
        "pairs": len(diffs),
        "mean_abs_diff": round(mean_diff, 4),
        "min_abs_diff": round(min(diffs), 4),
    }
    if single:
        detail["pair_stride"] = stride
    return Signal(
        name="motion",
        score=_ramp(mean_diff, MOTION_FLOOR, MOTION_LIVE),
        detail=detail,
    )


def _landmark_signal(detections: list[dict | None]) -> Signal:
    usable = [d for d in detections if d is not None]
    if len(usable) < MIN_USABLE_FRAMES:
        return Signal(
            name="landmarks",
            score=0.0,
            detail={
                "usable_frames": len(usable),
                "reason": f"fewer than {MIN_USABLE_FRAMES} frames with a usable face",
            },
        )

    points = np.asarray([d["landmarks_5"] for d in usable], dtype=np.float64)
    boxes = np.asarray([d["bbox"] for d in usable], dtype=np.float64)

    interocular = float(np.mean(np.linalg.norm(points[:, 0] - points[:, 1], axis=1)))
    centres = np.stack(
        [(boxes[:, 0] + boxes[:, 2]) / 2.0, (boxes[:, 1] + boxes[:, 3]) / 2.0], axis=1
    )
    diagonal = float(
        np.mean(np.hypot(boxes[:, 2] - boxes[:, 0], boxes[:, 3] - boxes[:, 1]))
    )
    if interocular <= 0.0 or diagonal <= 0.0:
        return Signal(
            name="landmarks",
            score=0.0,
            detail={
                "usable_frames": len(usable),
                "reason": "degenerate face geometry (zero inter-ocular or bbox)",
            },
        )

    jitter = float(np.mean(np.std(points, axis=0))) / interocular
    drift = float(np.mean(np.std(centres, axis=0))) / diagonal
    return Signal(
        name="landmarks",
        score=min(
            _band(
                jitter,
                LANDMARK_JITTER_FLOOR,
                LANDMARK_JITTER_LIVE,
                LANDMARK_JITTER_CEILING,
            ),
            _ramp(drift, CENTRE_DRIFT_CEILING, CENTRE_DRIFT_LIVE),
        ),
        detail={
            "usable_frames": len(usable),
            "landmark_jitter": round(jitter, 5),
            "centre_drift": round(drift, 5),
        },
    )


def _timing_signal(frames: list[dict], challenge=None) -> Signal:
    gaps = [b["ts_ms"] - a["ts_ms"] for a, b in zip(frames, frames[1:])]
    if not gaps:
        return Signal(
            name="timing", score=0.0, detail={"reason": "fewer than 2 frames"}
        )
    cadence, max_gap, max_span = CAPTURE_CADENCE_MS, MAX_FRAME_GAP_MS, MAX_SCAN_SPAN_MS
    if challenge is not None and challenge.ok and challenge.action in challenge_mod.SINGLE_TURN_ACTIONS:
        cadence = SINGLE_TURN_CADENCE_MS
    if challenge is not None and challenge.ok and challenge.action == challenge_mod.HEAD_SEQUENCE:
        from facetech_engine import head_sequence

        cadence, max_gap, max_span = (
            head_sequence.INTERVAL_MS, head_sequence.MAX_GAP_MS, head_sequence.MAX_SPAN_MS
        )
    implausible = sum(not (MIN_FRAME_GAP_MS <= g <= max_gap) for g in gaps)
    fraction = implausible / len(gaps)
    span = frames[-1]["ts_ms"] - frames[0]["ts_ms"]
    nominal_span = len(gaps) * cadence
    return Signal(
        name="timing",
        score=min(
            _ramp(fraction, MAX_IMPLAUSIBLE_GAP_FRACTION, 0.0),
            _ramp(span, max_span, nominal_span),
        ),
        detail={
            "median_gap_ms": round(statistics.median(gaps), 1),
            "min_gap_ms": min(gaps),
            "max_gap_ms": max(gaps),
            "span_ms": span,
            "implausible_gaps": implausible,
            "expected_cadence_ms": cadence,
        },
    )


def _scale_proxy(detection: dict) -> float | None:
    lengths = face_lengths(detection)
    if lengths is None:
        return None
    interocular, eye_to_mouth, _, _ = lengths
    return float(np.log((interocular + eye_to_mouth) / 2.0))


@dataclass(frozen=True)
class _Verifier:
    proxy: object
    label: str
    default_floor: float
    ramp_span: float

    opposite_ceiling: float

    settle_ceiling: float
    sign: int
    # Above 1, the yaw rules apply: held turn, bounded correction, one hold outlier.
    hold_frames: int = 1


_VERIFIERS = {
    challenge_mod.LOOK_LEFT: _Verifier(
        yaw_log_ratio,
        "yaw",
        YAW_DELTA_FLOOR,
        YAW_RAMP_SPAN,
        YAW_OPPOSITE_CEILING,
        YAW_SETTLE_CEILING,
        +1,
        TURN_HOLD_FRAMES,
    ),
    challenge_mod.LOOK_RIGHT: _Verifier(
        yaw_log_ratio,
        "yaw",
        YAW_DELTA_FLOOR,
        YAW_RAMP_SPAN,
        YAW_OPPOSITE_CEILING,
        YAW_SETTLE_CEILING,
        -1,
        TURN_HOLD_FRAMES,
    ),
    challenge_mod.MOVE_CLOSER: _Verifier(
        _scale_proxy,
        "scale",
        SCALE_DELTA_FLOOR,
        SCALE_RAMP_SPAN,
        SCALE_OPPOSITE_CEILING,
        SCALE_SETTLE_CEILING,
        +1,
    ),
}


def _settle_split(
    frames: list[dict],
    values: list[float | None],
    settle_ms: int | None,
) -> tuple[list[float], list[float]]:
    pairs = [(f["ts_ms"], v) for f, v in zip(frames, values) if v is not None]
    if not pairs or not frames:
        return [], []
    if settle_ms is None:
        return [pairs[0][1]], [v for _, v in pairs[1:]]
    origin = frames[0]["ts_ms"]
    settle = [v for ts, v in pairs if ts - origin <= settle_ms]
    approach = [v for ts, v in pairs if ts - origin > settle_ms]
    return settle, approach


def _challenge_signal(
    frames: list[dict],
    detections: list[dict | None],
    verdict: "challenge_mod.ChallengeVerdict | None",
) -> Signal:
    if verdict is None:
        return Signal(
            name="challenge",
            score=0.0,
            detail={"nonce_ok": False, "reason": "no challenge was checked"},
        )
    if not verdict.ok:
        return Signal(name="challenge", score=0.0, detail=verdict.as_dict())

    if verdict.action == challenge_mod.HEAD_SEQUENCE:
        from facetech_engine import head_sequence

        detail = head_sequence.validate_for(frames, detections, verdict.params)
        return Signal(
            name="challenge", score=1.0 if detail["ok"] else 0.0, detail=detail
        )

    action = verdict.action
    if action not in _VERIFIERS:
        return Signal(
            name="challenge",
            score=0.0,
            detail={
                **verdict.as_dict(),
                "reason": f"{action} is not verifiable with a 5-point detector",
            },
        )
    v = _VERIFIERS[action]
    settle_ms, target = _challenge_params(verdict, v)

    values = [None if d is None else v.proxy(d) for d in detections]
    usable = [x for x in values if x is not None]
    if len(usable) < MIN_USABLE_FRAMES:
        return Signal(
            name="challenge",
            score=0.0,
            detail={
                **verdict.as_dict(),
                "usable_frames": len(usable),
                "reason": f"fewer than {MIN_USABLE_FRAMES} frames with a usable pose",
            },
        )

    settle, approach = _settle_split(frames, values, settle_ms)
    evidence = {
        **verdict.as_dict(),
        "usable_frames": len(usable),
        "settle_frames": len(settle),
        "approach_frames": len(approach),
        "target": round(target, 4),
    }
    if len(approach) < MIN_APPROACH_FRAMES:
        return Signal(
            name="challenge",
            score=0.0,
            detail={
                **evidence,
                "reason": (
                    f"fewer than {MIN_APPROACH_FRAMES} usable frames after the "
                    "settle window"
                ),
            },
        )

    if len(settle) >= MIN_SETTLE_FRAMES:
        still = _drop_outlier(settle) if v.hold_frames > 1 else settle
        spread = max(still) - min(still)
        settle_score = _ramp(spread, v.settle_ceiling, 0.0)
        evidence[f"{v.label}_settle_spread"] = round(spread, 4)
    elif settle_ms is not None:
        return Signal(
            name="challenge",
            score=0.0,
            detail={
                **evidence,
                "settle_checked": False,
                "retryable": True,
                "reason": INSUFFICIENT_SETTLE_REASON,
            },
        )
    else:
        settle_score = 1.0
        evidence["settle_checked"] = False

    baseline = statistics.median(settle) if settle else usable[0]
    deltas = [(x - baseline) * v.sign for x in approach]
    evidence[f"{v.label}_baseline"] = round(baseline, 4)
    if v.hold_frames > 1:
        return _held_turn(deltas, v, target, settle_score, evidence)
    toward, away = max(deltas), -min(deltas)
    evidence.update(
        {
            f"{v.label}_toward": round(toward + 0.0, 4),
            f"{v.label}_away": round(away + 0.0, 4),
        }
    )
    parts = {
        "settle": settle_score,
        "turn": _ramp(toward, target, target + v.ramp_span),
        "away": _ramp(away, v.opposite_ceiling, 0.0),
    }
    return Signal(name="challenge", score=min(parts.values()), detail=_with_failed_parts(evidence, parts))


def _drop_outlier(values: list[float]) -> list[float]:
    if len(values) < SETTLE_OUTLIER_MIN_FRAMES:
        return values
    centre = statistics.median(values)
    worst = max(range(len(values)), key=lambda i: abs(values[i] - centre))
    return values[:worst] + values[worst + 1 :]


def _held_turn(
    deltas: list[float], v: _Verifier, target: float, settle_score: float, evidence: dict
) -> Signal:
    """Score a yaw turn from direction-signed deltas (positive = the asked direction)."""
    held = [min(deltas[i : i + v.hold_frames]) for i in range(len(deltas) - v.hold_frames + 1)]
    toward = max(held, default=0.0)
    start = next((i for i, h in enumerate(held) if h >= target), len(deltas))
    before, after = deltas[:start], deltas[start:]
    away_before = max([0.0, *(-d for d in before)])
    away_after = max([0.0, *(-d for d in after)])
    peak = max(deltas)
    allowance = max(v.opposite_ceiling, CORRECTION_RATIO * peak)
    evidence.update(
        {
            f"{v.label}_toward": round(toward + 0.0, 4),
            f"{v.label}_peak": round(peak + 0.0, 4),
            f"{v.label}_away": round(max(away_before, away_after) + 0.0, 4),
            f"{v.label}_away_before_turn": round(away_before + 0.0, 4),
            f"{v.label}_away_after_turn": round(away_after + 0.0, 4),
            "hold_frames": v.hold_frames,
        }
    )
    parts = {
        "settle": settle_score,
        "turn": _ramp(toward, target, target + v.ramp_span),
        "away": min(
            _ramp(away_after, v.opposite_ceiling, 0.0),
            _ramp(away_before, allowance, 0.0),
        ),
    }
    return Signal(name="challenge", score=min(parts.values()), detail=_with_failed_parts(evidence, parts))


def _with_failed_parts(evidence: dict, parts: dict) -> dict:
    failed = sorted(name for name, score in parts.items() if score < LIVENESS_THRESHOLD)
    return {**evidence, "failed_parts": failed} if failed else evidence


def _challenge_params(
    verdict: "challenge_mod.ChallengeVerdict",
    verifier: _Verifier,
) -> tuple[int | None, float]:
    params = verdict.params if isinstance(verdict.params, dict) else {}
    settle = params.get("settle_ms")
    target = params.get("target")
    return (
        settle if isinstance(settle, int) and not isinstance(settle, bool) else None,
        float(target)
        if isinstance(target, (int, float)) and not isinstance(target, bool)
        else verifier.default_floor,
    )
