"""Challenge drawing and verification of the scan's challenge echo.

This module is stateless. The store in facetech_auth owns nonce single use, expiry and
binding, and hands the claimed record to `verify`.
"""

import os
import secrets
from dataclasses import dataclass

SETTLE_MS_MIN = 900
SETTLE_MS_MAX = 2400

TARGET_DECIMALS = 3

TARGET_STEPS = 25

TARGET_BAND_FRACTION = 0.5

LOOK_LEFT = "LOOK_LEFT"
LOOK_RIGHT = "LOOK_RIGHT"

MOVE_CLOSER = "MOVE_CLOSER"
HEAD_SEQUENCE = "HEAD_SEQUENCE"

ACTIONS = (LOOK_LEFT, LOOK_RIGHT, MOVE_CLOSER, HEAD_SEQUENCE)

ISSUABLE_ACTIONS = (HEAD_SEQUENCE,)

# CHALLENGE_POLICY selects which action is drawn. Any value other than a single-turn
# policy name gives HEAD_SEQUENCE.
POLICY_ENV = "CHALLENGE_POLICY"
POLICY_HEAD_SEQUENCE = "head-sequence"
POLICY_SINGLE_TURN_V1 = "single-turn-v1"
# Adds a colour glow schedule in params["glow"] (see checks/glow.py).
POLICY_SINGLE_TURN_GLOW_V2 = "single-turn-glow-v2"
SINGLE_TURN_POLICIES = (POLICY_SINGLE_TURN_V1, POLICY_SINGLE_TURN_GLOW_V2)
GLOW_POLICIES = (POLICY_SINGLE_TURN_GLOW_V2,)
SINGLE_TURN_ACTIONS = (LOOK_LEFT, LOOK_RIGHT)

# Gives 5-6 settle frames at the 700 ms cadence for a stable baseline. A 1.2-2.0 s
# hold gave only 2-3 frames on phones.
SINGLE_TURN_SETTLE_MS_MIN = 3000
SINGLE_TURN_SETTLE_MS_MAX = 3900

MISSING_NONCE = "missing_nonce"

UNKNOWN_NONCE = "unknown_nonce"

ACTION_MISMATCH = "action_mismatch"

UNKNOWN_ACTION = "unknown_action"

PARAMS_MISMATCH = "params_mismatch"

BINDING_MISMATCH = "binding_mismatch"

CAPTURE_BEFORE_ISSUE = "capture_before_issue"
# Clock slack between the store's issue time and the client's frame timestamps.
CAPTURE_SLACK_MS = 250


def selected_policy() -> str:
    name = os.environ.get(POLICY_ENV, "").strip()
    return name if name in SINGLE_TURN_POLICIES else POLICY_HEAD_SEQUENCE


def issuable_actions() -> tuple[str, ...]:
    if selected_policy() in SINGLE_TURN_POLICIES:
        return SINGLE_TURN_ACTIONS
    return ISSUABLE_ACTIONS


def _target_band(action: str) -> tuple[float, float]:
    from facetech_engine import liveness  # noqa: PLC0415

    if action == MOVE_CLOSER:
        return liveness.SCALE_DELTA_FLOOR, liveness.SCALE_DELTA_LIVE
    return liveness.YAW_DELTA_FLOOR, liveness.YAW_DELTA_LIVE


def draw(action: str) -> dict:
    """Draw fresh parameters for a single-turn or MOVE_CLOSER challenge.

    Under a glow policy a single turn also gets a colour schedule in params["glow"]."""
    if action == HEAD_SEQUENCE:
        # The gateway draws these (facetech_auth.operations.head_sequence_parameters).
        raise ValueError("HEAD_SEQUENCE parameters are drawn by the gateway")
    floor, live = _target_band(action)
    live = floor + (live - floor) * TARGET_BAND_FRACTION
    step = secrets.randbelow(TARGET_STEPS + 1) / TARGET_STEPS
    low, high = (
        (SINGLE_TURN_SETTLE_MS_MIN, SINGLE_TURN_SETTLE_MS_MAX)
        if action in SINGLE_TURN_ACTIONS
        else (SETTLE_MS_MIN, SETTLE_MS_MAX)
    )
    params = {
        "settle_ms": low + secrets.randbelow(high - low + 1),
        "target": round(floor + (live - floor) * step, TARGET_DECIMALS),
    }
    if action in SINGLE_TURN_ACTIONS and selected_policy() in GLOW_POLICIES:
        from facetech_engine.checks import glow  # noqa: PLC0415

        params["glow"] = glow.draw_glow()
    return params


def _same(presented, issued) -> bool:
    """Structural equality that also compares types, so 1 != 1.0 and True != 1."""
    if isinstance(issued, dict):
        return (
            isinstance(presented, dict)
            and set(presented) == set(issued)
            and all(_same(presented[k], v) for k, v in issued.items())
        )
    if isinstance(issued, list):
        return (
            isinstance(presented, list)
            and len(presented) == len(issued)
            and all(_same(p, v) for p, v in zip(presented, issued))
        )
    return type(presented) is type(issued) and presented == issued


def params_match(presented: dict | None, issued: dict) -> bool:
    """Whether the presented parameters echo the issued ones.

    Shared by the gateway's nonce claim and by `verify`. Every issued key must come
    back as an equal int or float (booleans refused), and a single-turn settle_ms must
    be an int. The nested "glow" schedule must match key for key and type for type.
    """
    if not isinstance(presented, dict) or set(presented) != set(issued):
        return False
    if "glow" in issued and not _same(presented["glow"], issued["glow"]):
        return False
    if not all(
        type(presented[k]) in (int, float) and presented[k] == v
        for k, v in issued.items()
        if k != "glow"
    ):
        return False
    return "first_sign" in issued or type(presented.get("settle_ms")) is int


@dataclass(frozen=True)
class ChallengeVerdict:
    ok: bool
    reason: str | None
    action: str | None
    presented_action: str | None

    params: dict | None

    nonce_prefix: str

    consumed: bool

    def as_dict(self) -> dict:
        body = {
            "nonce_ok": self.ok,
            "nonce_prefix": self.nonce_prefix,
            "action": self.action,
            "params": self.params,
        }
        if not self.ok:
            body["reason"] = self.reason
            if self.presented_action != self.action:
                body["presented_action"] = self.presented_action
        return body


def _verdict(
    ok: bool,
    reason: str | None,
    action: str | None,
    presented_action: str | None,
    nonce: str,
    consumed: bool = False,
    params: dict | None = None,
) -> ChallengeVerdict:
    return ChallengeVerdict(
        ok=ok,
        reason=reason,
        action=action,
        presented_action=presented_action,
        params=params,
        nonce_prefix=nonce[:8],
        consumed=consumed,
    )


def _presented(scan: dict) -> tuple[str, str | None, dict | None]:
    raw = scan.get("challenge")
    if not isinstance(raw, dict):
        return "", None, None
    nonce = raw.get("nonce")
    action = raw.get("action")
    params = raw.get("params")
    return (
        nonce.strip() if isinstance(nonce, str) else "",
        action.strip() if isinstance(action, str) else None,
        params if isinstance(params, dict) else None,
    )


def verify(
    scan: dict, record: dict | None, binding: tuple[str, str] | None = None
) -> ChallengeVerdict:
    """Check the scan's challenge echo against the caller's claimed record.

    `record` has "action", "params", "age_ms" and "binding" (operation, user_id), or is
    None when nothing was claimed. If `binding` is given it must equal the record's."""
    nonce, presented_action, presented_params = _presented(scan)
    if not nonce:
        return _verdict(False, MISSING_NONCE, None, presented_action, "")
    if record is None:
        return _verdict(False, UNKNOWN_NONCE, None, presented_action, nonce)
    action, params = record["action"], dict(record["params"])

    def fail(reason: str) -> ChallengeVerdict:
        return _verdict(False, reason, action, presented_action, nonce, True, params)

    if binding is not None and record.get("binding") != binding:
        return fail(BINDING_MISMATCH)
    if presented_action not in ACTIONS:
        return fail(UNKNOWN_ACTION)
    if presented_action != action:
        return fail(ACTION_MISMATCH)
    if not params_match(presented_params, params):
        return fail(PARAMS_MISMATCH)
    frames = scan.get("frames", [])
    span = frames[-1]["ts_ms"] - frames[0]["ts_ms"] if frames else 0
    if int(record["age_ms"]) + CAPTURE_SLACK_MS < span:
        return fail(CAPTURE_BEFORE_ISSUE)
    return _verdict(True, None, action, presented_action, nonce, True, params)
