"""Capture timing check. Frame timestamps and the challenge's age must fit the SDK's
capture loop.

`ts_ms` comes from the client's performance.now(), so an attacker can write anything.
The check only enforces what the SDK loop makes impossible, anchored where it can be on
the server-measured `age_ms`.

The SDK loop (packages/face-sdk/src/camera/capture.ts) reads t0, grabs a frame and
waits until t0 + cadence. So for frames j < k, ts_k - ts_j is at least
(k - j) * cadence minus frame j's grab time, whatever the timers do. For 12 single-turn
frames that puts first to last at 7350 ms or more. `age_ms` is measured on the server,
so a capture longer than the challenge's age can't be explained away.

Gap jitter is logged but not enforced. Identical gaps look scripted, but coarse clocks
such as Firefox's resistFingerprinting produce them too.
"""

import statistics

from facetech_engine import challenge, head_sequence, liveness
from facetech_engine.checks.base import CheckResult, action_of

RULES = (
    "non_monotonic",
    "negative_timestamp",
    "too_fast",
    "gap_too_long",
    "span_exceeds_age",
)


def cadence_ms(action: str | None) -> int:
    """The SDK's capture interval for a challenge action."""
    if action == challenge.HEAD_SEQUENCE:
        return head_sequence.INTERVAL_MS
    if action in challenge.SINGLE_TURN_ACTIONS:
        return liveness.SINGLE_TURN_CADENCE_MS
    return liveness.CAPTURE_CADENCE_MS


def timing_reading(ts: list[int], action, age_ms, config: dict) -> dict:
    cadence = cadence_ms(action)
    slack = config["cadence_slack_ratio"] * cadence
    gaps = [b - a for a, b in zip(ts, ts[1:])]
    violations: dict[str, list] = {}
    if any(g <= 0 for g in gaps):
        violations["non_monotonic"] = [i + 1 for i, g in enumerate(gaps) if g <= 0][:6]
    if ts and ts[0] < 0:
        violations["negative_timestamp"] = [ts[0]]
    fast = [
        [j, k, ts[k] - ts[j]]
        for j in range(len(ts))
        for k in range(j + 1, len(ts))
        if ts[k] - ts[j] < (k - j) * cadence - slack
    ]
    if fast:
        violations["too_fast"] = fast[:6]
    long = [[i + 1, g] for i, g in enumerate(gaps) if g > config["max_gap_ratio"] * cadence]
    if long:
        violations["gap_too_long"] = long[:6]
    span = ts[-1] - ts[0] if ts else 0
    if age_ms is not None and span > int(age_ms) + challenge.CAPTURE_SLACK_MS:
        violations["span_exceeds_age"] = [span, int(age_ms)]
    detail: dict = {
        "cadence_ms": cadence,
        "slack_ms": round(slack, 1),
        "span_ms": span,
        "age_ms": age_ms,
        "violations": {r: violations[r] for r in RULES if r in violations},
    }
    if len(gaps) >= 2:
        detail.update(
            {
                "min_gap_ms": min(gaps),
                "max_gap_ms": max(gaps),
                "gap_jitter_ms": round(statistics.pstdev(gaps), 2),
                "distinct_gaps": len(set(gaps)),
                "identical_gaps": len(set(gaps)) == 1,
                "median_overshoot_ms": round(statistics.median(gaps) - cadence, 1),
            }
        )
    return detail


class CaptureTiming:
    name = "capture_timing"
    defaults = {
        "mode": "enforce",
        # Only fewer than two timestamps is inconclusive, which no genuine capture
        # produces.
        "on_inconclusive": "refuse",
        # Grab-time allowance as a fraction of the cadence.
        "cadence_slack_ratio": 0.5,
        # In cadences. PAD's own gap limits are tighter.
        "max_gap_ratio": 4.0,
        # Gap jitter below this is too regular to be real. None means uncalibrated.
        "min_gap_jitter_ms": None,
        "enforce_statistical": 0,
    }

    def run(self, ctx, config: dict) -> CheckResult:
        ts = ctx.ts_ms
        if len(ts) < 2:
            return CheckResult(self.name, "inconclusive", None, "too_few_frames", {})
        detail = timing_reading(ts, action_of(ctx), ctx.age_ms, config)
        violated = list(detail["violations"])
        floor = config["min_gap_jitter_ms"]
        if floor is not None and "gap_jitter_ms" in detail:
            if detail["gap_jitter_ms"] < floor:
                detail["too_regular"] = True
                if config["enforce_statistical"] == 1:
                    violated.append("too_regular")
        if violated:
            return CheckResult(self.name, "fail", 0.0, violated[0], detail)
        return CheckResult(self.name, "pass", 1.0, None, detail)


CHECKS = (CaptureTiming(),)
