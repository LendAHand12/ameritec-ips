"""Adapter from the Analyzer interface to the face engine.

Every scan goes through `pipeline.secure_analysis`, and `pipeline.match` decides
verification. PAD, liveness, embedding and matching all stay in the engine and
are not reimplemented here. Nonce use, expiry and binding are enforced by the
challenge store before we get here; the engine receives the spent challenge as
a plain record. Templates are the engine's normalized float32 vectors.
"""

import asyncio
import hashlib
import json
import re
import secrets
import sys
import threading
from pathlib import Path

import numpy as np

from .contracts import LIVE, PAD_LIVE, Unavailable, public_hint
from .limits import PAD_SCAN_TIMEOUT_S, Admission
from .operations import Analysis

TEMPLATE_FORMAT = "arcface-512-float32-le"

# Liveness failures the participant can fix by turning differently. These go to
# the client as CHALLENGE_FAIL with a turn hint. Every other liveness failure,
# including PAD spoofs, replays and no-matches, is reported as LIVENESS_FAIL with
# "try_again", so the client cannot tell which stage refused. LOW_QUALITY keeps
# its capture hints because it means too little evidence, not a spoof verdict.
# A turn hint does reveal that PAD passed, since PAD runs first, but each of
# these refusals counts toward the lockout.
SIGNAL_HINTS = {"challenge": "turn_further", "landmarks": "turn_smaller", "settle": "hold_still"}
_FAILED = re.compile(r"liveness check failed: ([a-z_]+(?:, [a-z_]+)*)")
# PAD ran short of evidence only once the turn began (see the engine's
# TURN_PHASE_SUFFIX). The head turned too far, rather than the light being bad.
_TURN_PHASE = re.compile(r"PAD insufficient_evidence: [a-z_]+ \(turn phase\)")
VIRTUAL_CAMERA = "camera check failed: not the device's own camera"
GEOMETRY_HINTS = {
    "liveness check inconclusive: turn not held — capture again": "turn_further",
    "liveness check inconclusive: turned too far — capture again": "turn_smaller",
}


def refusal(code, message):
    """Map an engine refusal to the code and hint the client sees."""
    message = message if isinstance(message, str) else ""
    if code == "NO_FACE":
        hint = "face_in_frame"
    elif code == "MULTI_FACE":
        hint = "one_face_only"
    elif code == "LOW_QUALITY":
        if _TURN_PHASE.fullmatch(message):
            hint = "turn_smaller"
        elif message in GEOMETRY_HINTS:
            hint = GEOMETRY_HINTS[message]
        else:
            hint = "more_light" if message.startswith("PAD") else "hold_still"
    elif code == "LIVENESS_FAIL" and message == VIRTUAL_CAMERA:
        hint = "device_camera"
    elif code == "LIVENESS_FAIL":
        failed = _FAILED.fullmatch(message)
        names = failed[1].split(", ") if failed else []
        if names and all(n in SIGNAL_HINTS for n in names):
            return "CHALLENGE_FAIL", public_hint(SIGNAL_HINTS[names[0]])
        hint = "try_again"
    elif code in {"CHALLENGE_FAIL", "MALFORMED_SCAN"}:
        hint = "try_again"
    else:
        hint = None
    return code, public_hint(hint)


def hint_for(code, message):
    return refusal(code, message)[1]


class FrozenAnalyzer:
    def __init__(self, engine_root, *, warm=True):
        root = Path(engine_root).resolve()
        if str(root) not in sys.path:
            sys.path.insert(0, str(root))
        from facetech_engine import (
            anti_spoof,
            challenge,
            embed,
            facescan,
            liveness,
            paths,
            pipeline,
            trace,
        )

        self.pipeline, self.pad, self.challenge = pipeline, anti_spoof, challenge
        self.liveness = liveness
        self.facescan, self.trace, self.embed = facescan, trace, embed
        self.format_id = TEMPLATE_FORMAT + "/" + self.fingerprint(
            root, paths.model_dir()
        )
        if anti_spoof.SCAN_TIMEOUT_S > PAD_SCAN_TIMEOUT_S:
            # The gateway would give up on a scan the engine is still running.
            raise SystemExit("engine PAD deadline exceeds limits.PAD_SCAN_TIMEOUT_S")
        # One scan running plus MAX_QUEUED_SCANS waiting.
        self._admission = Admission(
            pipeline.MAX_QUEUED_SCANS + 1,
            retry_after=pipeline.BUSY_RETRY_AFTER_S,
            message="engine is at capacity; retry shortly",
        )
        self._worker = threading.Lock()  # one inference at a time
        if warm:
            pipeline.warm_models()

    def challenge_parameters(self):
        """Draw a challenge with the engine's own code under the single-turn policy.

        Returns None under any other policy, and the caller uses HEAD_SEQUENCE.
        """
        ch = self.challenge
        if ch.selected_policy() not in ch.SINGLE_TURN_POLICIES:
            return None
        action = secrets.choice(ch.issuable_actions())
        return {"action": action, "params": ch.draw(action)}

    def params_match(self, presented, issued):
        return self.challenge.params_match(presented, issued)

    def fingerprint(self, root, models):
        """Hash the pinned model files and version labels into a short fingerprint.

        Each file is checked against the engine's own pins first. Stored templates
        carry this value, so a model change is caught before any match.
        """
        from facetech_engine import model_pins

        expected = dict(model_pins.SHA256)
        manifest = json.loads((models / "anti_spoof/manifest.json").read_text("utf-8"))
        for model in manifest["models"]:
            expected["anti_spoof/" + model["onnx"]] = model["onnx_sha256"]
        digest = hashlib.sha256()
        for name in sorted(expected):
            path = models / name
            if not path.is_file():
                raise Unavailable()
            with path.open("rb") as stream:
                actual = hashlib.file_digest(stream, "sha256").hexdigest()
            if actual != expected[name]:
                raise Unavailable()
            digest.update(f"{name}:{actual}\n".encode())
        digest.update(
            "|".join(
                (
                    self.pipeline.MODEL_VERSION,
                    self.pad.MODEL_VERSION,
                    self.pad.POLICY_VERSION,
                    str(self.embed.EMBED_DIM),
                    str(self.pipeline.MATCH_THRESHOLD),
                )
            ).encode()
        )
        return digest.hexdigest()[:24]

    @staticmethod
    def encode(vector):
        array = np.asarray(vector, dtype="<f4").ravel()
        FrozenAnalyzer.check(array)
        return array.tobytes()

    @staticmethod
    def decode(raw):
        array = np.frombuffer(raw, dtype="<f4")
        FrozenAnalyzer.check(array)
        return array

    @staticmethod
    def check(array):
        if (
            array.shape != (512,)
            or not np.isfinite(array).all()
            or abs(float(np.linalg.norm(array)) - 1.0) > 1e-3
        ):
            raise Unavailable()

    def admit(self):
        """Reserve a place in the engine queue. Called before the nonce is spent."""
        return self._admission.hold()

    async def analyze(
        self, operation, scan, templates, *, request_id, challenge, precheck=None
    ):
        return await asyncio.to_thread(
            self._run, operation, scan, templates, request_id, challenge, precheck
        )

    def _run(self, operation, raw, templates, request_id, challenge, precheck=None):
        pipeline, trace = self.pipeline, self.trace
        t, token = trace.start(operation, trace.request_id_from(request_id))
        t.set("engine_version", pipeline.ENGINE_VERSION)
        t.set("enforced", True)
        t.set("model_fingerprint", self.format_id)
        t.fields["thresholds"] = {
            "match": pipeline.MATCH_THRESHOLD,
            "liveness": self.liveness.LIVENESS_THRESHOLD,
        }
        t.transport("msgpack")
        t.precheck(precheck)
        try:
            with self._worker:
                return self._decide(t, operation, raw, templates, challenge, precheck)
        finally:
            trace.reset(token)

    def _decide(self, t, operation, raw, templates, challenge, precheck=None):
        pipeline = self.pipeline
        try:
            with t.step("parse"):
                scan = self.facescan.parse_facescan_bytes(raw)
        except self.facescan.FaceScanError as exc:
            t.error(exc.code, exc.message)
            return self._rejected(t, exc.code, exc.message, exc.status_code)
        try:
            vectors = tuple(self.decode(raw_template) for raw_template in templates)
        except Unavailable:
            t.error("MODEL_UNAVAILABLE", "stored template is not a valid vector")
            return self._rejected(t, "MODEL_UNAVAILABLE", "template unreadable", 503)
        user_id = "" if operation == "liveness" else challenge["subject"]
        # The challenge store has already enforced single use, binding and expiry.
        # The engine uses this record for its echo and capture-timing checks.
        record = {
            "action": challenge["action"],
            "params": dict(challenge["params"]),
            "age_ms": int(challenge["age_ms"]),
            "binding": (operation, user_id),
        }
        scanned = pipeline.secure_analysis(
            scan, operation, user_id, record, precheck=precheck
        )
        failure, embedding = scanned.rejection, scanned.embedding
        # One perceptual hash per frame, for replay detection in operations.py.
        hashes = tuple(scanned.evidence.get("frame_hashes") or ())
        if failure is not None:
            return self._rejected(
                t, failure.code, failure.message, failure.status, hashes
            )
        # Scores and thresholds go to the trace only. The response gets constants.
        passed = {"liveness": dict(LIVE), "pad": dict(PAD_LIVE)}
        if operation == "enroll" and vectors:
            # An added template has to match the face already enrolled.
            with t.step("match"):
                decided = pipeline.match(embedding, vectors)
            t.match(decided.similarity, decided.matched, pipeline.MATCH_THRESHOLD)
            if not decided.matched:
                t.set("outcome", "no_match")
                t.emit(200)
                return Analysis(False, {"enrolled": False}, frame_hashes=hashes)
        if operation == "enroll":
            t.set("outcome", "enrolled")
            t.emit(200)
            return Analysis(
                True,
                {"enrolled": True, **passed},
                self.encode(embedding),
                frame_hashes=hashes,
            )
        if operation == "verify":
            with t.step("match"):
                decided = pipeline.match(embedding, vectors)
            score, matched = decided.similarity, decided.matched
            t.match(score, matched, pipeline.MATCH_THRESHOLD)
            t.set("outcome", "match" if matched else "no_match")
            t.emit(200)
            return Analysis(matched, {"match": matched, **passed}, frame_hashes=hashes)
        t.set("outcome", "live")
        t.emit(200)
        return Analysis(True, {"live": True, **passed}, frame_hashes=hashes)

    @staticmethod
    def _rejected(t, code, message, status, hashes=()):
        """Build a refusal. The engine's message is kept as the internal `reason`."""
        t.emit(status)
        code, hint = refusal(code, message)  # the trace already has the engine's code
        return Analysis(
            False,
            {"error": code, "hint": hint},
            error=code,
            status=status,
            reason=message,
            frame_hashes=hashes,
        )
