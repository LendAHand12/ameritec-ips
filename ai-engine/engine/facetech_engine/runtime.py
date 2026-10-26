"""ONNX Runtime session creation with shared thread and optimisation settings.

Threads default to the CPUs the process can actually use, including any cgroup quota,
so a one-CPU container on a large host doesn't oversubscribe. FACETECH_THREADS
overrides it.
"""

import math
import os
from pathlib import Path

import onnxruntime as ort

THREADS_ENV = "FACETECH_THREADS"
PROVIDERS = ["CPUExecutionProvider"]
CGROUP_ROOT = Path("/sys/fs/cgroup")


def _quota_cpus(root: Path = CGROUP_ROOT) -> int | None:
    """CPUs granted by a cgroup v2 or v1 quota, or None when unlimited."""
    try:
        quota, period = (root / "cpu.max").read_text().split()[:2]
        if quota == "max":
            return None
        return max(1, math.ceil(int(quota) / int(period)))
    except (OSError, ValueError):
        pass
    try:
        quota = int((root / "cpu" / "cpu.cfs_quota_us").read_text())
        period = int((root / "cpu" / "cpu.cfs_period_us").read_text())
    except (OSError, ValueError):
        return None
    if quota <= 0 or period <= 0:
        return None
    return max(1, math.ceil(quota / period))


def available_cpus(root: Path = CGROUP_ROOT) -> int:
    try:
        count = len(os.sched_getaffinity(0))
    except (AttributeError, OSError):
        count = os.cpu_count() or 1
    quota = _quota_cpus(root)
    if quota is not None:
        count = min(count, quota)
    return max(1, count)


def intra_op_threads() -> int:
    raw = os.environ.get(THREADS_ENV, "").strip()
    if raw:
        try:
            value = int(raw)
        except ValueError:
            raise ValueError(f"{THREADS_ENV} must be a positive integer, got {raw!r}") from None
        if value < 1:
            raise ValueError(f"{THREADS_ENV} must be a positive integer, got {raw!r}")
        return value
    return available_cpus()


def session_options() -> ort.SessionOptions:
    options = ort.SessionOptions()
    options.intra_op_num_threads = intra_op_threads()
    options.inter_op_num_threads = 1
    options.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
    options.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
    # The three sessions and OpenCV take turns on the same few CPUs, and a spinning idle
    # pool would steal time from whichever runs next.
    options.add_session_config_entry("session.intra_op.allow_spinning", "0")
    return options


def create_session(model) -> ort.InferenceSession:
    """Create a CPU session for `model`, given as a path or as already verified bytes."""
    source = model if isinstance(model, bytes) else str(model)
    return ort.InferenceSession(
        source, sess_options=session_options(), providers=PROVIDERS
    )
