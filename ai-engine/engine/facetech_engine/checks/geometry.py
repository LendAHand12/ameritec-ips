"""Nose parallax check (see facetech_engine.geometry), enforced by default.

This is the only check that catches a flat print tilted to fake the single turn, which
MiniFASNet scores live. The engine won't start a single-turn policy without it.

MIN_RESIDUAL = 0.18 sits between synthetic tilted prints (0.11-0.15) and the first
genuine field scans on 2026-09-26 (0.236-0.321). It was measured on single-turn
captures only, so other actions are reported as uncalibrated.
"""

from facetech_engine import challenge, geometry
from facetech_engine.checks.base import UNCALIBRATED, CheckResult, action_of

MIN_RESIDUAL = 0.18
JUDGE_YAW = 1.1
SMALL_TURN = "small_turn"


class NoseGeometry:
    name = "geometry"

    @property
    def defaults(self) -> dict:
        return {
            "mode": geometry.mode(),
            "min_residual": MIN_RESIDUAL,
            "judge_yaw": JUDGE_YAW,
            # The challenge passes on 2 held frames but the residual needs 3, so a print
            # turned just enough for the challenge would otherwise slip through as
            # inconclusive. Genuine users who turn briefly get a retryable LOW_QUALITY.
            "on_inconclusive": "refuse",
        }

    def run(self, ctx, config: dict) -> CheckResult:
        record = geometry.nose_residual(ctx.tracked, ctx.ts_ms, ctx.settle_ms)
        score = record["score"]
        judge_yaw = config.get("judge_yaw")
        if action_of(ctx) not in challenge.SINGLE_TURN_ACTIONS:
            outcome, reason = "inconclusive", UNCALIBRATED
        elif record["outcome"] != "scored":
            outcome, reason = "inconclusive", record.get("reason")
        elif config["min_residual"] is None:
            outcome, reason = "inconclusive", UNCALIBRATED
        elif score >= config["min_residual"]:
            outcome, reason = "pass", None
        elif judge_yaw is not None and record.get("max_yaw", judge_yaw) < judge_yaw:
            outcome, reason = "fail", SMALL_TURN
        else:
            outcome, reason = "fail", "planar"
        return CheckResult(self.name, outcome, score, reason, record)


CHECKS = (NoseGeometry(),)
