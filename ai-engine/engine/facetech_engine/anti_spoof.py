"""RGB presentation attack detection with the MiniFASNet ensemble.

The crop arithmetic (imaging.crop with minivision=True) is adapted from Minivision's
CropImage, Apache-2.0, licence bundled with the model. Crops go to the model as raw
BGR pixels, with no alignment, normalisation or score calibration.
"""

import hashlib
import json
import os
import threading
import time

import numpy as np
import onnxruntime as ort

from facetech_engine import imaging, runtime
from facetech_engine.paths import model_dir

MODEL_DIR = model_dir() / "anti_spoof"
POLICY_VERSION = "pad-sequence-v2-slow"
MODEL_VERSION = "MiniFASNet-b6d5f04ad787"
MIN_USABLE = 9
MAX_GAP_MS = 3800
# MiniFASNet is trained on frontal faces and scores genuine turned heads as spoof (on
# phones, 0.04-0.24 live on the turn against 0.57-0.92 before it). Under the single-turn
# policy a frame turned by TURNED_YAW_MIN or more from the scan's own baseline is only
# refused below TURNED_LIVE_FLOOR. The gap limit allows one missing 700 ms sample.
SINGLE_POLICY_VERSION = "pad-single-v3"
SINGLE_MAX_GAP_MS = 2000
# Must stay between geometry.TURN_MIN and liveness.YAW_DELTA_FLOOR (pinned in
# test_checks.py), so every relaxed frame is one the geometry check measures.
TURNED_YAW_MIN = 0.2
# A live-class probability; equal to TURNED_YAW_MIN only by coincidence.
TURNED_LIVE_FLOOR = 0.2
MIN_FRONTAL = 4
# Smaller secondary faces (a poster, a passer-by) are ignored.
SECONDARY_AREA_MAX = 0.2
# PAD_TIMEOUT_S covers the PAD runs alone so a slow embedder isn't blamed on PAD.
# SCAN_TIMEOUT_S covers all of `evaluate` and is mirrored in facetech_auth.limits.
PAD_TIMEOUT_S = 3.0
SCAN_TIMEOUT_S = 7.0
RUN_TIMEOUT_S = 2.0
# Same value as MATCH_THRESHOLD but kept separate: continuity is not identity matching.
CONTINUITY_MIN = 0.55
PINNED_SHA256 = {
    "2.7_80x80_MiniFASNetV2.onnx": "6f27a4194ecaf355b5ee43afca868e271ddeff1535f65824d1cf14ebad748257",
    "4_0_0_80x80_MiniFASNetV1SE.onnx": "6f2e77cb8aca3789a1ecdae0cf647937a2c24aac2040aea367c6a0c61d04e0f7",
}
TURN_FAR_ENV = "PAD_TURN_FAR"
TOO_FAR_YAW = 1.5
BASELINE_FRAMES = 4
FORGIVE_ENV = "PAD_FORGIVE"
FORGIVE_MAX = 1
FORGIVE_FRONTAL_FLOOR = 0.10
_model = None
_lock = threading.Lock()


def tensor_of(patch):
    return np.ascontiguousarray(patch.transpose(2, 0, 1)[None], dtype=np.float32)


def checked_scores(scores):
    value = np.asarray(scores, dtype=np.float64)
    if value.shape != (1, 3) or not np.isfinite(value).all():
        raise ValueError("invalid PAD output")
    if (
        (value < 0).any()
        or (value > 1).any()
        or not np.allclose(value.sum(), 1, atol=1e-5)
    ):
        raise ValueError("invalid PAD softmax")
    return value[0]


class PadDeadline(Exception):
    """Raised by MiniFASNetPAD.predict when the PAD pass runs past its deadline."""


class MiniFASNetPAD:
    def __init__(self, directory=MODEL_DIR):
        manifest = json.loads((directory / "manifest.json").read_text())
        if manifest["revision"] != "b6d5f04ad78778917853b25c778acef6d5626d15":
            raise ValueError("unrecognized PAD revision")
        self.sessions = []
        for entry in manifest["models"]:
            want = PINNED_SHA256.get(entry["onnx"])
            if want is None or entry["onnx_sha256"] != want:
                raise ValueError("PAD checksum mismatch")
            model = (directory / entry["onnx"]).read_bytes()
            if hashlib.sha256(model).hexdigest() != want:
                raise ValueError("PAD checksum mismatch")
            session = runtime.create_session(model)
            # The pinned files fix the batch size at 1, so each crop is its own run.
            if session.get_inputs()[0].shape != [1, 3, 80, 80]:
                raise ValueError("invalid PAD model input")
            self.sessions.append((session, float(entry["scale"])))
        if len(self.sessions) != 2 or [s for _, s in self.sessions] != [2.7, 4.0]:
            raise ValueError("incomplete PAD ensemble")
        self.predict(np.zeros((160, 120, 3), np.uint8), [30, 40, 90, 120])

    def predict(self, image, bbox, deadline=None):
        """Return both members' scores and their mean.

        `deadline` is a time.perf_counter() value for the whole PAD pass. Each run gets
        what is left of it, capped at RUN_TIMEOUT_S, and PadDeadline is raised once it
        has passed."""
        results = []
        for session, scale in self.sessions:
            timeout = RUN_TIMEOUT_S
            if deadline is not None:
                timeout = min(timeout, deadline - time.perf_counter())
                if timeout <= 0:
                    raise PadDeadline
            patch = tensor_of(imaging.crop(image, bbox, scale, 80, minivision=True))
            options = ort.RunOptions()
            timer = threading.Timer(
                timeout,
                lambda options=options: setattr(options, "terminate", True),
            )
            timer.daemon = True
            timer.start()
            try:
                output = session.run(None, {session.get_inputs()[0].name: patch}, options)[0]
            except Exception:
                # Terminated by the pass deadline rather than RUN_TIMEOUT_S.
                if deadline is not None and time.perf_counter() >= deadline:
                    raise PadDeadline from None
                raise
            finally:
                timer.cancel()
            results.append(checked_scores(output))
        ensemble = np.mean(results, axis=0)
        return results, ensemble


def _area(face) -> float:
    x1, y1, x2, y2 = face["bbox"]
    return max(0.0, x2 - x1) * max(0.0, y2 - y1)


def primary_faces(faces):
    """Drop faces smaller than SECONDARY_AREA_MAX of the largest, keeping order."""
    if len(faces) < 2:
        return faces
    floor = SECONDARY_AREA_MAX * max(_area(f) for f in faces)
    return [f for f in faces if _area(f) >= floor]


def yaw_deltas(detections):
    """Each frame's yaw relative to the median of the first four frames.

    None where it can't be measured, which treats the frame as frontal."""
    from facetech_engine.pose import yaw_log_ratio  # noqa: PLC0415

    yaws = [yaw_log_ratio(faces[0]) if len(faces) == 1 else None for faces in detections]
    early = [y for y in yaws[:4] if y is not None]
    if len(early) < 2:
        return [None] * len(yaws)
    baseline = float(np.median(early))
    return [None if y is None else y - baseline for y in yaws]


def _switch(env: str) -> bool:
    value = os.environ.get(env, "").strip().lower()
    if value in {"", "on"}:
        return True
    if value == "off":
        return False
    raise ValueError(f"{env} must be on or off, not {value!r}")


def turn_far() -> bool:
    return _switch(TURN_FAR_ENV)


def forgive() -> bool:
    return _switch(FORGIVE_ENV)


turn_far()
forgive()


def too_far_frames(detections, deltas):
    from facetech_engine.pose import nose_crossed  # noqa: PLC0415

    return {
        i
        for i, faces in enumerate(detections)
        if i >= BASELINE_FRAMES
        and len(faces) == 1
        and (
            nose_crossed(faces[0]) != 0
            or (deltas[i] is not None and abs(deltas[i]) >= TOO_FAR_YAW)
        )
    }


def policy_for(action):
    from facetech_engine import challenge  # noqa: PLC0415

    if action in challenge.SINGLE_TURN_ACTIONS:
        return SINGLE_POLICY_VERSION
    return POLICY_VERSION


def get_pad():
    global _model
    if _model is None:
        with _lock:
            if _model is None:
                _model = MiniFASNetPAD()
    return _model


def evaluate(frames, detections, embed_faces, image_of, policy=POLICY_VERSION):
    """Run PAD and identity continuity over every single-face frame.

    `image_of(i)` decodes frame i, or returns None. `embed_faces(indices, timeout_s)`
    returns the recognition embeddings for those frames in one batch and raises
    TimeoutError when it runs out of time.

    Returns private diagnostics and the mean embedding. The caller must reject any
    outcome other than live, whatever the other scores say.
    """
    start = time.perf_counter()
    result = {
        "model": MODEL_VERSION,
        "policy": policy,
        "outcome": "inference_error",
        "reason": None,
        "frames": [],
        "usable": 0,
        "coverage": [],
        "aggregate": None,
    }
    vectors, indices, scores = [], [], []
    detections = [primary_faces(faces) for faces in detections]
    single = policy == SINGLE_POLICY_VERSION
    max_gap = SINGLE_MAX_GAP_MS if single else MAX_GAP_MS
    deltas = yaw_deltas(detections) if single else [None] * len(detections)
    turned = {
        i for i, d in enumerate(deltas) if d is not None and abs(d) >= TURNED_YAW_MIN
    }
    skip_far = single and turn_far()
    far = too_far_frames(detections, deltas) if skip_far else set()
    turned |= far
    too_far = set()
    may_forgive = single and forgive()
    forgiven = set()
    if single:
        result["turn_far"] = skip_far
        result["forgive"] = may_forgive

    def refused(i, ensemble):
        if i in turned:
            return float(ensemble[1]) < TURNED_LIVE_FLOOR
        return int(np.argmax(ensemble)) != 1

    def forgivable(i, ensemble):
        return i >= BASELINE_FRAMES and (
            i in turned or float(ensemble[1]) >= FORGIVE_FRONTAL_FLOOR
        )

    def lost_in_turn(reason):
        """True when every frame short of evidence comes after the first turned one.

        That is what over-rotation looks like: SCRFD loses the profile face and ArcFace
        drifts on it. The gateway uses it to tell the user to turn less."""
        if not single or not turned:
            return False
        if reason == "face_discontinuity":
            short = [
                f["index"]
                for f in result["frames"]
                if f.get("continuity_min", 1) < CONTINUITY_MIN
            ]
        elif reason in {"temporal_coverage", "coverage_gap"}:
            short = [i for i in range(len(detections)) if i not in indices]
        else:
            return False
        return bool(short) and min(short) >= min(turned)

    def finish(outcome, reason, embedding=None):
        if outcome == "insufficient_evidence" and lost_in_turn(reason):
            result["turn_phase"] = True
        if too_far:
            result["too_far"] = sorted(too_far)
        if forgiven:
            result["forgiven"] = sorted(forgiven)
        result.update(
            outcome=outcome,
            reason=reason,
            usable=len(indices),
            coverage=[sum(i // 4 == third for i in indices) for third in range(3)],
            latency_ms=round((time.perf_counter() - start) * 1000, 2),
        )
        return result, embedding

    def elapsed():
        return time.perf_counter() - start

    try:
        model = get_pad()
        if len(frames) != 12 or len(detections) != 12:
            return finish("insufficient_evidence", "frame_count")
        # Pass 1 runs PAD on every frame back to back, so the PAD sessions and the
        # recognition model don't alternate. `stop` holds the (outcome, reason) or
        # exception that ends the walk.
        pad_of, stop = [], None
        deadline = start + PAD_TIMEOUT_S
        for i, faces in enumerate(detections):
            if elapsed() > PAD_TIMEOUT_S:
                stop = ("inference_error", "deadline")
                break
            if len(faces) > 1:
                stop = ("insufficient_evidence", "multiple_faces")
                break
            if not faces:
                pad_of.append("no_face")
                continue
            image = image_of(i)
            if image is None:
                stop = ("inference_error", "decode")
                break
            try:
                members, ensemble = model.predict(image, faces[0]["bbox"], deadline=deadline)
            except PadDeadline:
                stop = ("inference_error", "deadline")
                break
            except ValueError as exc:
                if "face box" in str(exc):
                    pad_of.append("invalid_crop")
                    continue
                stop = exc
                break
            try:
                # Checked again here in case predict is swapped for another backend.
                pad_of.append((members, checked_scores(np.asarray(ensemble)[None])))
            except Exception as exc:
                stop = exc
                break
        # Pass 2 embeds every PAD-scored frame in one batch for the continuity check.
        # It is skipped when pass 1 already decided the outcome, so an attack scan does
        # no recognition work and its frame records carry no continuity.
        scored = [i for i, entry in enumerate(pad_of) if not isinstance(entry, str)]
        too_far.update(i for i in scored if i in far and refused(i, pad_of[i][1]))
        scored = [i for i in scored if i not in too_far]
        bad = [i for i in scored if refused(i, pad_of[i][1])]
        if (
            may_forgive
            and 0 < len(bad) <= FORGIVE_MAX
            and all(forgivable(i, pad_of[i][1]) for i in bad)
        ):
            forgiven.update(bad)
            scored = [i for i in scored if i not in forgiven]
        spoofed = any(refused(i, pad_of[i][1]) for i in scored)
        embedded = {}
        if stop is None and not spoofed and scored:
            try:
                batch = embed_faces(scored, SCAN_TIMEOUT_S - elapsed())
            except TimeoutError:
                return finish("inference_error", "deadline")
            if len(batch) != len(scored):
                raise ValueError("invalid continuity embedding")
            for i, vector in zip(scored, batch):
                vector = np.array(vector, dtype=np.float32)
                norm = np.linalg.norm(vector)
                if vector.shape != (512,) or not np.isfinite(vector).all() or norm < 1e-6:
                    raise ValueError("invalid continuity embedding")
                vector /= norm
                embedded[i] = vector
        for i, entry in enumerate(pad_of):
            if isinstance(entry, str):
                result["frames"].append({"index": i, "outcome": entry})
                continue
            members, ensemble = entry
            record = {
                "index": i,
                "outcome": "spoof" if refused(i, ensemble) else "live",
                "scores": ensemble.round(6).tolist(),
                "members": [np.asarray(v).round(6).tolist() for v in members],
            }
            if single:
                record["turned"] = i in turned
                if deltas[i] is not None:
                    record["yaw_delta"] = round(float(deltas[i]), 4)
            if i in too_far:
                record["outcome"] = "too_far"
                result["frames"].append(record)
                continue
            if i in forgiven:
                record["outcome"] = "forgiven"
                result["frames"].append(record)
                continue
            if i in embedded:
                vector = embedded[i]
                similarities = [float(np.dot(vector, other)) for other in vectors]
                lowest = min(similarities, default=1.0)
                if i in far and lowest < CONTINUITY_MIN:
                    record.update(outcome="too_far", continuity_skipped=round(lowest, 5))
                    too_far.add(i)
                    result["frames"].append(record)
                    continue
                record["continuity_min"] = round(lowest, 5)
                vectors.append(vector)
            indices.append(i)
            scores.append(ensemble)
            result["frames"].append(record)
        if isinstance(stop, Exception):
            raise stop
        if stop is not None:
            return finish(*stop)
        if elapsed() > SCAN_TIMEOUT_S:
            return finish("inference_error", "deadline")
        if scores:
            result["minimum_detection_score"] = min(
                float(detections[i][0]["det_score"]) for i in indices
            )
            result["aggregate"] = {
                "mean_scores": np.mean(scores, axis=0).round(6).tolist(),
                "minimum_live_score": round(float(min(s[1] for s in scores)), 6),
                "live_frames": sum(int(np.argmax(s)) == 1 for s in scores),
            }
            if single:
                on_turn = [float(s[1]) for i, s in zip(indices, scores) if i in turned]
                result["aggregate"]["turned_frames"] = len(on_turn)
                # Not enforced; the per-frame floor decides. Logged so field data can
                # calibrate an aggregate threshold (see tools/calibrate_checks.py).
                result["aggregate"]["turned_median_live"] = (
                    round(float(np.median(on_turn)), 6) if on_turn else None
                )
                frontal = [float(s[1]) for i, s in zip(indices, scores) if i not in turned]
                result["aggregate"]["frontal_median_live"] = (
                    round(float(np.median(frontal)), 6) if frontal else None
                )
        if any(f.get("continuity_min", 1) < CONTINUITY_MIN for f in result["frames"]):
            return finish("insufficient_evidence", "face_discontinuity")
        if any(refused(i, s) for i, s in zip(indices, scores)):
            return finish("spoof", "non_live_frame")
        if single and sum(i not in turned for i in indices) < MIN_FRONTAL:
            return finish("insufficient_evidence", "frontal_coverage")
        coverage = [sum(i // 4 == third for i in indices) for third in range(3)]
        if (
            len(indices) < MIN_USABLE
            or min(coverage) < 2
            or indices[0] > 1
            or indices[-1] < 10
        ):
            return finish("insufficient_evidence", "temporal_coverage")
        if any(
            frames[b]["ts_ms"] - frames[a]["ts_ms"] > max_gap
            for a, b in zip(indices, indices[1:])
        ):
            return finish("insufficient_evidence", "coverage_gap")
        mean = np.mean(vectors, axis=0)
        return finish("live", None, mean / np.linalg.norm(mean))
    except Exception as exc:
        return finish("inference_error", type(exc).__name__)
