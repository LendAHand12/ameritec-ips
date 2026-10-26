"""The check protocol and its result type.

A check reads a ScanContext and returns a CheckResult. It doesn't reject anything
itself; the pipeline decides with checks.refuses. A check that raises is recorded as
`error`, so it fails closed.
"""

from dataclasses import dataclass, field
from typing import Protocol

OUTCOMES = ("pass", "fail", "inconclusive", "error", "skipped")
# An inconclusive result with this reason has no threshold to judge against yet. It
# doesn't refuse whatever on_inconclusive says, so a policy can enforce a check before
# it is calibrated.
UNCALIBRATED = "uncalibrated"
ON_INCONCLUSIVE = ("refuse", "pass")


@dataclass(frozen=True)
class CheckResult:
    name: str
    outcome: str
    score: float | None = None
    reason: str | None = None
    detail: dict = field(default_factory=dict)

    def __post_init__(self):
        if self.outcome not in OUTCOMES:
            raise ValueError(f"unknown check outcome: {self.outcome!r}")


class Check(Protocol):
    name: str
    # Every config key the check accepts, with its built-in value. Includes "mode".
    defaults: dict

    def run(self, ctx, config: dict) -> CheckResult: ...


def scored(name: str, score: float | None, detail: dict, threshold: float):
    """Judge a [0, 1] score against `threshold`. A missing score is inconclusive."""
    outcome = (
        "inconclusive" if score is None else "pass" if score >= threshold else "fail"
    )
    return CheckResult(name, outcome, score, detail.get("reason"), detail)


def action_of(ctx) -> str | None:
    """The challenge action from the verdict, falling back to the claimed record."""
    verdict = getattr(ctx, "verdict", None)
    if verdict is not None and verdict.action:
        return verdict.action
    return (getattr(ctx, "record", None) or {}).get("action")


def run_check(check: Check, ctx, config: dict) -> CheckResult:
    """Run one check, turning any exception into an `error` result."""
    if config["mode"] == "off":
        return CheckResult(check.name, "skipped", None, "off", {})
    try:
        result = check.run(ctx, config)
        if not isinstance(result, CheckResult) or result.name != check.name:
            raise TypeError("check returned no CheckResult of its own")
        return result
    except Exception as exc:
        return CheckResult(check.name, "error", None, type(exc).__name__, {})
