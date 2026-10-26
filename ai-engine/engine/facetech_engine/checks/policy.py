"""Per-check configuration: built-in defaults, optionally overridden by a JSON file.

FACETECH_CHECKS_FILE holds only the keys that change, for example
{"depth": {"mode": "enforce", "floor": 0.1}}. Anything unknown stops startup.
"""

import hashlib
import json
import os
from pathlib import Path

from facetech_engine import challenge

# checks/__init__.py imports this module after building REGISTRY.
from facetech_engine.checks import REGISTRY
from facetech_engine.checks.base import ON_INCONCLUSIVE

CHECKS_FILE_ENV = "FACETECH_CHECKS_FILE"
MODES = ("enforce", "log", "off")


class PolicyError(ValueError):
    pass


def load(registry, path: str | os.PathLike | None = None) -> dict[str, dict]:
    """Config for every registered check, with the file's values over the defaults."""
    effective = {check.name: dict(check.defaults) for check in registry}
    for config in effective.values():
        _validate_mode(config.get("mode"))
        if "on_inconclusive" in config:
            _validate_inconclusive(config["on_inconclusive"])
    if not path:
        return effective
    try:
        override = json.loads(Path(path).read_text("utf-8"))
    except (OSError, ValueError) as exc:
        raise PolicyError(f"{CHECKS_FILE_ENV}: unreadable: {exc}") from exc
    if not isinstance(override, dict):
        raise PolicyError(f"{CHECKS_FILE_ENV}: must be a JSON object of checks")
    for name, values in override.items():
        if name not in effective:
            raise PolicyError(f"{CHECKS_FILE_ENV}: unknown check {name!r}")
        if not isinstance(values, dict):
            raise PolicyError(f"{CHECKS_FILE_ENV}: {name} must be an object")
        for key, value in values.items():
            if key not in effective[name]:
                raise PolicyError(f"{CHECKS_FILE_ENV}: {name}: unknown key {key!r}")
            if key == "mode":
                _validate_mode(value)
            elif key == "on_inconclusive":
                _validate_inconclusive(value)
            elif isinstance(effective[name][key], tuple):
                if not isinstance(value, list) or not all(
                    isinstance(v, str) and v for v in value
                ):
                    raise PolicyError(
                        f"{CHECKS_FILE_ENV}: {name}.{key} must be a list of strings"
                    )
                values = {**values, key: tuple(value)}
            elif value is not None and (
                isinstance(value, bool) or not isinstance(value, (int, float))
            ):
                raise PolicyError(f"{CHECKS_FILE_ENV}: {name}.{key} must be a number")
        effective[name].update(values)
    return effective


def _validate_mode(mode) -> None:
    if mode not in MODES:
        raise PolicyError(f"check mode must be one of {MODES}, got {mode!r}")


def _validate_inconclusive(value) -> None:
    if value not in ON_INCONCLUSIVE:
        raise PolicyError(
            f"on_inconclusive must be one of {ON_INCONCLUSIVE}, got {value!r}"
        )


def policy_id(effective: dict[str, dict]) -> str:
    canonical = json.dumps(effective, sort_keys=True, separators=(",", ":"))
    return "checks-" + hashlib.sha256(canonical.encode()).hexdigest()[:16]


def require_geometry(effective: dict[str, dict], challenge_policy: str) -> None:
    """Refuse to start a single-turn policy unless the geometry check is enforced.

    It is the only defence against a tilted print, so it must also be calibrated and
    refuse what it can't score. PAD_GEOMETRY=log is fine if the policy file enforces."""
    if challenge_policy not in challenge.SINGLE_TURN_POLICIES:
        return
    config = effective["geometry"]
    if (
        config["mode"] != "enforce"
        or config["min_residual"] is None
        or config["on_inconclusive"] != "refuse"
    ):
        raise PolicyError(
            f"{challenge.POLICY_ENV}={challenge_policy} requires the geometry check "
            'enforced ({"mode": "enforce", "min_residual": <number>, '
            f'"on_inconclusive": "refuse"}}), got {config} '
            f"(check PAD_GEOMETRY and {CHECKS_FILE_ENV})"
        )


POLICY = load(REGISTRY, os.environ.get(CHECKS_FILE_ENV, "").strip() or None)
POLICY_ID = policy_id(POLICY)
require_geometry(POLICY, challenge.selected_policy())
