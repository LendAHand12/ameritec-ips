"""Pluggable scan checks, run in registry order after PAD and liveness pass.

A check has a `name`, `defaults` (including "mode") and `run(ctx, config)`. Add it to
its module's CHECKS tuple, and add the module to REGISTRY below.
"""

from facetech_engine.checks import (
    depth,
    geometry,
    glow,
    injection,
    moire,
    timing,
)
from facetech_engine.checks.base import UNCALIBRATED, CheckResult, run_check

REGISTRY = (
    *geometry.CHECKS,
    *depth.CHECKS,
    *moire.CHECKS,
    *glow.CHECKS,
    # Replay detection needs durable state, so it lives in face-auth
    # (operations.screen) and reads ScanResult.evidence["frame_hashes"].
    *injection.CHECKS,
    *timing.CHECKS,
)

# Imported after REGISTRY because policy validates the configuration against it.
from facetech_engine.checks import policy  # noqa: E402

POLICY_ID = policy.POLICY_ID


def run_checks(ctx, config: dict[str, dict] | None = None) -> list[CheckResult]:
    config = policy.POLICY if config is None else config
    return [run_check(check, ctx, config[check.name]) for check in REGISTRY]


def refuses(result: CheckResult, config: dict) -> bool:
    """Whether `result` refuses the scan under its check's `config`.

    Only enforced checks refuse. `fail` and `error` always do. `inconclusive` does when
    on_inconclusive is "refuse", unless the reason is UNCALIBRATED.
    """
    if config.get("mode") != "enforce":
        return False
    if result.outcome in {"fail", "error"}:
        return True
    return (
        result.outcome == "inconclusive"
        and result.reason != UNCALIBRATED
        and config.get("on_inconclusive", "pass") == "refuse"
    )


def refusal(results: list[CheckResult], config: dict[str, dict] | None = None):
    config = policy.POLICY if config is None else config
    return next((r for r in results if refuses(r, config.get(r.name, {}))), None)
