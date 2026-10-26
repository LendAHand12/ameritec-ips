"""Validates the HEAD_SEQUENCE challenge from SCRFD landmarks rather than client pose.

Five-point yaw is a relative proxy, not metric 3-D pose. Translation and uniform
scaling don't change it. It can't catch a tilted screen, video playback or injected
frames on its own; PAD covers those.
"""

import numpy as np

from facetech_engine.pose import yaw_ratios

INTERVAL_MS = 1400
REACTION_MS = 1600
MIN_SPAN_MS = 15000
MAX_SPAN_MS = 20000
MIN_GAP_MS = 1100
MAX_GAP_MS = 1900
# Settle limits: the median settle yaw must be within FRONTAL_LIMIT_V2 of zero and the
# settle frames' yaw range within STILL_RANGE_V2.
FRONTAL_LIMIT_V2 = 0.30
STILL_RANGE_V2 = 0.20


def validate(frames, detections, params):
    first, switch, target = params["first_sign"], params["switch_ms"], params["target"]
    settle = params["settle_ms"]
    origin = frames[0]["ts_ms"]
    span = frames[-1]["ts_ms"] - origin
    result = {
        "ok": False,
        "reason": "timing",
        "first_sign": first,
        "switch_ms": switch,
        "span_ms": span,
        "transition_ignored_frames": [],
        "phases": [],
        "yaw": [],
    }
    gaps = np.diff([f["ts_ms"] for f in frames])
    if span < MIN_SPAN_MS or span > MAX_SPAN_MS or min(gaps) < MIN_GAP_MS or max(gaps) > MAX_GAP_MS:
        return result
    phases = [[], [], []]
    for i, (frame, det) in enumerate(zip(frames, detections)):
        elapsed = frame["ts_ms"] - origin
        pose = yaw_ratios(det) if det is not None else None
        result["yaw"].append(None if pose is None else [round(v, 4) for v in pose])
        # Frames within REACTION_MS after each cue belong to no phase.
        phase = (
            0
            if elapsed <= settle
            else 1
            if settle + REACTION_MS <= elapsed < switch
            else 2
            if elapsed >= switch + REACTION_MS
            else None
        )
        if pose is not None and phase is not None:
            phases[phase].append((i, pose))
    result["phases"] = [len(p) for p in phases]
    if min(result["phases"]) < 2:
        result["reason"] = "phase_coverage"
        return result
    baseline = np.median([p for _, p in phases[0]], axis=0)
    if (
        max(abs(baseline)) > FRONTAL_LIMIT_V2
        or np.ptp([p for _, p in phases[0]], axis=0).max() > STILL_RANGE_V2
    ):
        result["reason"] = "not_frontal_and_still"
        return result
    # Each turn must hold for two consecutive frames with both ratios agreeing, so a
    # single peak or just moving the phone isn't enough.
    for phase, sign in ((1, first), (2, -first)):
        values = [(i, (np.asarray(p) - baseline) * sign) for i, p in phases[phase]]
        valid = [i for i, delta in values if min(delta) >= target]
        if not any(b == a + 1 for a, b in zip(valid, valid[1:])):
            result["reason"] = "action_order_or_rotation"
            return result
        # The first sample after the switch may still show the previous turn. A
        # reversal once the new turn has started still fails.
        ignored = [i for i, delta in values
                   if phase == 2 and i == values[0][0] and i < valid[0]
                   and min(delta) < -target]
        result["transition_ignored_frames"].extend(ignored)
        if any(min(delta) < -target for i, delta in values if i not in ignored):
            result["reason"] = "opposite_action_in_window"
            return result
    result.update(ok=True, reason=None)
    return result


POLICY_V2_SLOW = "pad-sequence-v2-slow"


def validate_for(frames, detections, params):
    """`validate`, with the policy name and applied limits added for the trace."""
    result = validate(frames, detections, params)
    result["policy"] = POLICY_V2_SLOW
    result["limits"] = {
        "still_range": STILL_RANGE_V2,
        "frontal": FRONTAL_LIMIT_V2,
        "turn": params["target"],
        "hold_frames": 2,
        "switch_grace_frames": 1,
    }
    return result
