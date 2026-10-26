"""Scan decision pipeline: challenge verdict, PAD, liveness, checks and embedding.

The only caller is facetech_auth.inference.FrozenAnalyzer, which owns transport,
authentication, nonce storage and templates. Failures come back as a Rejection in the
ScanResult rather than an exception, so the caller can record them as the outcome.
"""

import time
from dataclasses import dataclass, field

import numpy as np

from facetech_engine import (
    anti_spoof,
    challenge,
    checks,
    enrolment,
    errors,
    facenox,
    liveness,
    model_pins,
    trace,
)
from facetech_engine.checks.base import CheckResult
from facetech_engine.context import ScanContext
from facetech_engine.detect import detect_faces_image, get_detector
from facetech_engine.embed import (
    EMB_MODEL_FILE,
    cosine_similarity,
    embed_aligned_batch,
    get_embedder,
)
from facetech_engine.liveness import LivenessResult

# Both feed the template fingerprint in facetech_auth.inference, so changing either
# invalidates every stored template.
MODEL_VERSION = "det_500m+w600k_r50 (buffalo_sc/buffalo_l)"
ENGINE_VERSION = "0.2.0"
RECOGNITION_MODEL_ID = model_pins.SHA256[EMB_MODEL_FILE.name][:16]
# Not yet backed by a FAR/FRR evaluation.
MATCH_THRESHOLD = 0.55
# Rounded so the bound is 0.45 and not 0.45000000000000007. Not part of the fingerprint.
SECOND_MARGIN = 0.10
SECOND_THRESHOLD = round(MATCH_THRESHOLD - SECOND_MARGIN, 9)

# Queue limit for the single inference worker.
MAX_QUEUED_SCANS = 4
BUSY_RETRY_AFTER_S = 2

# 8x8 gives a 64-bit phash per aligned face crop.
FRAME_HASH_SIDE = 8
FRAME_PRINT_SIDE = 64

# Added to the PAD message when evidence was lost during the turn (over-rotation). The
# gateway turns it into the "turn_smaller" hint; users don't see it.
TURN_PHASE_SUFFIX = " (turn phase)"

VIRTUAL_CAMERA_MESSAGE = "camera check failed: not the device's own camera"

GEOMETRY_FAIL_MESSAGE = "liveness check failed: challenge"
GEOMETRY_TURN_MESSAGE = "liveness check inconclusive: turn not held — capture again"
GEOMETRY_TOO_FAR_MESSAGE = "liveness check inconclusive: turned too far — capture again"
SETTLE_SIGNAL = "settle"


@dataclass(frozen=True)
class Rejection:
    code: str
    message: str

    @property
    def status(self) -> int:
        return errors.HTTP_STATUS[self.code]


@dataclass(frozen=True)
class ScanResult:
    """Outcome of one scan. Either `rejection` or `embedding` is set, not both.

    `liveness` is set when the liveness step ran without an inference error. `checks`
    lists every CheckResult, pad_model and liveness first. `evidence["frame_hashes"]`
    has one phash per frame, None where no face was tracked."""

    rejection: Rejection | None
    embedding: object = None
    liveness: LivenessResult | None = None
    checks: list[CheckResult] = field(default_factory=list)
    evidence: dict = field(default_factory=dict)


@dataclass(frozen=True)
class MatchResult:
    matched: bool
    similarity: float


def match(embedding, vectors) -> MatchResult:
    """Match an embedding against stored templates and report the best similarity.

    The best similarity must reach MATCH_THRESHOLD. With two or more templates the
    second best must also reach SECOND_THRESHOLD, so extra templates don't each add an
    independent chance of a false accept.
    """
    similarities = sorted((cosine_similarity(embedding, v) for v in vectors), reverse=True)
    if not similarities:
        return MatchResult(False, -1.0)
    best = similarities[0]
    matched = best >= MATCH_THRESHOLD
    if len(similarities) >= 2:
        matched = matched and similarities[1] >= SECOND_THRESHOLD
    return MatchResult(bool(matched), best)


def warm_models() -> dict:
    get_detector()
    get_embedder()
    # Warm up at the scan's batch size so the first run's allocations, which take
    # seconds on a small host, don't land on a user's scan.
    embed_aligned_batch([np.zeros((112, 112, 3), np.uint8)] * 12)
    anti_spoof.get_pad()
    shadow = facenox.get_facenox() is not None
    return {"detector": True, "embedder": True, "pad": True, "shadow_pad": shadow}


def _reject(code: str, message: str, trace_reason: str | None = None) -> Rejection:
    trace.get().error(code, message if trace_reason is None else trace_reason)
    return Rejection(code, message)


def _challenge_failure(verdict) -> Rejection | None:
    if verdict.ok:
        return None
    return _reject(errors.CHALLENGE_FAIL, f"challenge check failed: {verdict.reason}")


def _liveness_failure(result) -> Rejection | None:
    if result.live:
        return None
    if result.retryable:
        return _reject(
            errors.LOW_QUALITY,
            "not enough usable frames to check liveness: "
            + ", ".join(result.failed)
            + " — capture again",
        )
    return _reject(
        errors.LIVENESS_FAIL,
        "liveness check failed: " + ", ".join(_failed_names(result)),
    )


def _failed_names(result) -> list[str]:
    challenge_detail = result.signals["challenge"].detail if "challenge" in result.signals else {}
    held_only = challenge_detail.get("failed_parts") == ["settle"]
    return [SETTLE_SIGNAL if n == "challenge" and held_only else n for n in result.failed]


def liveness_summary(result) -> dict:
    return {
        "live": result.live,
        "score": round(result.score, 4),
        "enforced": True,
        "failed_signals": result.failed,
    }


def secure_analysis(
    scan: dict,
    operation: str,
    user_id: str,
    challenge_record: dict | None,
    precheck=None,
    deadline: float | None = None,
) -> ScanResult:
    """Run one scan through the pipeline.

    `challenge_record` is the challenge the caller claims was issued. `precheck` is
    the page's raw pre-check reading and is only used by checks."""
    ctx = ScanContext(scan, operation, challenge_record, trace.precheck_of(precheck))
    verdict = ctx.verdict = challenge.verify(scan, challenge_record, (operation, user_id))
    trace.get().challenge(verdict)
    if (failure := _challenge_failure(verdict)) is not None:
        return ScanResult(failure)
    if verdict.action not in challenge.issuable_actions():
        return ScanResult(
            _reject(
                errors.CHALLENGE_FAIL,
                "current head sequence required"
                if challenge.selected_policy() == challenge.POLICY_HEAD_SEQUENCE
                else "current single turn required",
            )
        )
    results: list[CheckResult] = []
    evidence: dict = {}

    def done(rejection, embedding=None, live=None) -> ScanResult:
        trace.get().checks(checks.POLICY_ID, results)
        return ScanResult(rejection, embedding, live, results, evidence)

    def in_time(stage):
        if deadline is not None and time.monotonic() > deadline:
            raise TimeoutError(f"deadline before {stage}")

    try:
        with trace.get().step("detect"):
            found = [detect_faces_image(ctx.image(i)) for i in range(len(ctx.frames))]
        # Drop small background faces once, so every later stage sees the same faces.
        detections = ctx.detections = [anti_spoof.primary_faces(d) for d in found]
        if ignored := sum(len(a) - len(b) for a, b in zip(found, detections)):
            trace.get().set("secondary_faces_ignored", ignored)
        trace.get().frames(len(detections), sum(1 for dets in detections if dets))
        ctx.tracked = [d[0] if len(d) == 1 else None for d in detections]

        def embeddings(indices, timeout_s):
            # PAD only asks for single-face frames, so each crop is the tracked face.
            # Results are kept on the context for the enrolment photo.
            crops = [ctx.aligned(i) for i in indices]
            if any(crop is None for crop in crops):
                raise ValueError("alignment failed")
            vectors = embed_aligned_batch(crops, timeout_s)
            ctx.embeddings.update(zip(indices, vectors))
            return vectors

        ctx.policy = anti_spoof.policy_for(verdict.action)
        in_time("pad")
        with trace.get().step("pad_and_continuity"):
            pad, vector = anti_spoof.evaluate(
                ctx.frames, detections, embeddings, ctx.image, ctx.policy
            )
        trace.get().pad(pad)
        if pad["outcome"] != "inference_error":
            trace.get().shadow_pad(facenox.shadow(detections, ctx.image))
        trace.get().embedded(pad["usable"])
        with trace.get().step("liveness"):
            live = liveness.check_liveness(ctx)
        trace.get().liveness(live, liveness.LIVENESS_THRESHOLD)
        trace.get().sequence(live.signals["challenge"].detail)
        evidence["frame_hashes"] = _frame_hashes(ctx)
        evidence["frame_prints"] = _frame_prints(ctx)
        results += [_pad_result(pad), _liveness_result(live)]
        if pad["outcome"] != "live":
            if pad["reason"] == "multiple_faces":
                return done(
                    _reject(
                        errors.MULTI_FACE,
                        "exactly one face required throughout capture",
                    ),
                    live=live,
                )
            if pad["outcome"] == "insufficient_evidence" and not any(detections):
                return done(
                    _reject(errors.NO_FACE, "no usable face in capture"), live=live
                )
            code = (
                errors.MODEL_UNAVAILABLE
                if pad["outcome"] == "inference_error"
                else errors.LOW_QUALITY
                if pad["outcome"] == "insufficient_evidence"
                else errors.LIVENESS_FAIL
            )
            message = "PAD " + pad["outcome"] + ": " + str(pad["reason"])
            if pad.get("turn_phase"):
                message += TURN_PHASE_SUFFIX
            return done(_reject(code, message), live=live)
        if (failure := _liveness_failure(live)) is not None:
            return done(failure, live=live)
        in_time("checks")
        with trace.get().step("checks"):
            checked = checks.run_checks(ctx)
        results += checked
        if (refused := checks.refusal(checked)) is not None:
            return done(_check_refusal(refused, bool(pad.get("too_far"))), live=live)
        live = liveness.with_advisory(live, checked)
        if operation == "enroll":
            in_time("enrolment")
            failure, vector = _enrolment(ctx, vector, _geometry_record(checked))
            if failure is not None:
                return done(failure, live=live)
        return done(None, vector, live)
    except Exception as exc:
        return done(
            _reject(
                errors.MODEL_UNAVAILABLE,
                "required inference failed",
                trace_reason=type(exc).__name__,
            )
        )


def _check_refusal(refused: CheckResult, too_far: bool = False) -> Rejection:
    """Map a refusing check to a rejection. The check's name and reason go to the
    trace only, not the user-facing message."""
    trace_reason = f"check {refused.name}: {refused.reason}"
    if refused.name == "geometry" and refused.outcome == "fail":
        return _reject(errors.LIVENESS_FAIL, GEOMETRY_FAIL_MESSAGE, trace_reason)
    if refused.name == "geometry" and refused.reason == "turned_frames" and too_far:
        return _reject(errors.LOW_QUALITY, GEOMETRY_TOO_FAR_MESSAGE, trace_reason)
    if refused.name == "geometry" and refused.reason == "turned_frames":
        return _reject(errors.LOW_QUALITY, GEOMETRY_TURN_MESSAGE, trace_reason)
    if refused.outcome == "inconclusive":
        return _reject(
            errors.LOW_QUALITY, "liveness check inconclusive — capture again", trace_reason
        )
    if refused.outcome == "error":
        return _reject(errors.MODEL_UNAVAILABLE, "required inference failed", trace_reason)
    if refused.name == "virtual_camera":
        return _reject(errors.LIVENESS_FAIL, VIRTUAL_CAMERA_MESSAGE, trace_reason)
    return _reject(errors.LIVENESS_FAIL, "liveness check failed", trace_reason)


def _frame_hashes(ctx) -> list[int | None]:
    return [
        None
        if (aligned := ctx.aligned(i)) is None
        else liveness.phash(aligned, side=FRAME_HASH_SIDE)
        for i in range(len(ctx.frames))
    ]


def _frame_prints(ctx) -> list[int | None]:
    return [
        None
        if ctx.tracked[i] is None or (image := ctx.image(i)) is None
        else liveness.phash(image, side=FRAME_PRINT_SIDE)
        for i in range(len(ctx.frames))
    ]


_PAD_OUTCOMES = {"live": "pass", "spoof": "fail", "insufficient_evidence": "inconclusive"}


def _pad_result(pad: dict) -> CheckResult:
    """The PAD stage as a CheckResult for the trace. It doesn't drive the decision."""
    return CheckResult(
        "pad_model",
        _PAD_OUTCOMES.get(pad["outcome"], "error"),
        (pad.get("aggregate") or {}).get("minimum_live_score"),
        pad["reason"],
        {"policy": pad["policy"], "usable": pad["usable"], "coverage": pad["coverage"]},
    )


def _liveness_result(live) -> CheckResult:
    """The liveness result as a CheckResult for the trace."""
    return CheckResult(
        "liveness",
        "pass" if live.live else "inconclusive" if live.retryable else "fail",
        live.score,
        ", ".join(live.failed) or None,
        {"failed": live.failed, "retryable": live.retryable},
    )


def _geometry_record(results: list[CheckResult]) -> dict | None:
    """Geometry check detail for the enrolment bar, or None when the check is off."""
    result = next((r for r in results if r.name == "geometry"), None)
    if result is None or result.outcome == "skipped":
        return None
    if result.outcome == "error":
        return {"outcome": "error", "reason": result.reason}
    return result.detail


def _enrolment(ctx, vector, geometry_record):
    """Pick the enrolment photo and apply the stricter enrolment bar.

    Both are behind flags. With every flag off this is a no-op and the template stays
    the mean of the PAD frames."""
    wanted = enrolment.photo_wanted()
    decision = enrolment.bar(geometry_record)
    if not wanted and decision is None:
        return None, vector
    t = trace.get()
    record = {}
    photo = None
    if wanted:
        with t.step("photo"):
            photo = record["photo"] = enrolment.photo(ctx)
            if photo["index"] is not None:
                vector = _template(ctx, photo["indices"])
    if decision is not None:
        record["bar"] = decision
    t.enrolment(record)
    if decision is not None and decision["refuse"]:
        return (
            _reject(
                errors.LIVENESS_FAIL,
                "liveness check failed: " + ", ".join(decision["refuse"]),
            ),
            None,
        )
    if photo is not None and photo["index"] is None:
        message = enrolment.QUALITY_MESSAGES[photo["reason"]]
        return _reject(errors.LOW_QUALITY, message), None
    return None, vector


def _template(ctx, indices):
    missing = [i for i in indices if i not in ctx.embeddings]
    if missing:
        crops = [ctx.aligned(i) for i in missing]
        if any(crop is None for crop in crops):
            raise ValueError("alignment failed")
        ctx.embeddings.update(zip(missing, embed_aligned_batch(crops)))
    mean = np.mean([ctx.embeddings[i] for i in indices], axis=0)
    return mean / np.linalg.norm(mean)
