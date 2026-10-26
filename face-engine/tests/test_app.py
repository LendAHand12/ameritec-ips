"""The adapter through its HTTP interface, on the real face engine and the real models
(FACETECH_MODEL_DIR). face.jpg is the engine's still-photo fixture (public domain, see
ai-engine/tests/fixtures/README.md)."""

import base64
import json
import logging
import re
import threading
import time
from collections import deque
from pathlib import Path

import cv2
import msgpack
import numpy as np
import pytest
from starlette.testclient import TestClient

import app as service
from facetech_engine import challenge as challenges
from facetech_engine import enrolment, errors, facescan, model_pins, pipeline

# Half size, so twelve frames fit the engine's 350 KiB scan limit the way a camera frame does.
_img = cv2.imdecode(np.frombuffer((Path(__file__).parent / "face.jpg").read_bytes(), np.uint8), cv2.IMREAD_COLOR)
PHOTO = cv2.imencode(".jpg", cv2.resize(_img, (240, 300), interpolation=cv2.INTER_AREA), [cv2.IMWRITE_JPEG_QUALITY, 85])[1].tobytes()
assert 12 * len(PHOTO) < facescan.MAX_BYTES


@pytest.fixture(scope="module")
def client():
    with pytest.MonkeyPatch.context() as mp:
        mp.setenv(service.ALLOW_NONCOMMERCIAL, "1")
        with TestClient(service.app) as c:
            yield c


@pytest.fixture(autouse=True)
def no_recent_scans():
    service._recent.clear()
    yield
    service._recent.clear()


def issue(client, op="enroll"):
    r = client.get("/challenge", params={"operation": op})
    assert r.status_code == 200, r.text
    return r.json()


def scan_for(ch, nonce=None, gap_ms=700):
    """12 copies of the still photo, echoing the challenge the way the face SDK does."""
    return msgpack.packb(
        {
            "version": 1,
            "device": {},
            "challenge": {"nonce": nonce or ch["nonce"], "action": ch["action"], "params": ch["params"]},
            "frames": [{"jpeg_bytes": PHOTO, "ts_ms": 10_000 + i * gap_ms} for i in range(12)],
        },
        use_bin_type=True,
    )


def send(client, ch, body, op="enroll"):
    return client.post("/template", params={"operation": op, "challenge": ch["nonce"]}, content=body)


def captured_for(ch, ms=10_000):
    """As if the person spent `ms` capturing after the challenge was issued."""
    service._open[ch["nonce"]]["issued_ms"] -= ms


def test_health_once_models_loaded(client):
    r = client.get("/health")
    assert r.status_code == 200 and r.json()["mode"] == "engine"
    model = r.json()["model"]
    assert re.fullmatch(r"[0-9a-f]{16}", model)
    assert model_pins.SHA256["w600k_r50.onnx"].startswith(model)


def test_service_refuses_to_start_on_non_commercial_models(monkeypatch, caplog):
    monkeypatch.delenv(service.ALLOW_NONCOMMERCIAL, raising=False)
    warmed = []
    monkeypatch.setattr(pipeline, "warm_models", lambda: warmed.append(1))
    with caplog.at_level(logging.INFO, logger="face-engine"), pytest.raises(RuntimeError, match="licence check FAILED"):
        with TestClient(service.app):
            pass
    assert warmed == []
    failed = [r.getMessage() for r in caplog.records if r.levelno == logging.ERROR]
    assert failed and "licence check FAILED" in failed[0] and "w600k_r50.onnx" in failed[0]
    assert service.ALLOW_NONCOMMERCIAL + "=1" in failed[0]


def test_non_commercial_deployment_starts_with_a_warning(monkeypatch, caplog):
    monkeypatch.setenv(service.ALLOW_NONCOMMERCIAL, "1")
    with caplog.at_level(logging.INFO, logger="face-engine"):
        service.licence_gate()
    warned = [r.getMessage() for r in caplog.records if r.levelno == logging.WARNING]
    assert warned and "NOT cleared for commercial use" in warned[0]
    monkeypatch.setenv(service.ALLOW_NONCOMMERCIAL, "yes")
    with pytest.raises(RuntimeError):
        service.licence_gate()


def test_cleared_models_start_without_the_flag(monkeypatch):
    monkeypatch.delenv(service.ALLOW_NONCOMMERCIAL, raising=False)
    monkeypatch.setattr(model_pins, "commercial_blockers", lambda rows: [])
    service.licence_gate()


def test_challenge_comes_from_his_policy(client):
    ch = issue(client)
    assert re.fullmatch(r"[0-9a-f]{32}", ch["nonce"])
    assert ch["action"] in challenges.issuable_actions()
    assert isinstance(ch["params"], dict) and ch["params"]
    assert ch["expires_ms"] - ch["issued_ms"] == service.TTL_MS
    assert client.get("/challenge", params={"operation": "result"}).status_code == 400


def test_head_sequence_policy_takes_his_gateway_parameters(client, monkeypatch):
    monkeypatch.setenv("CHALLENGE_POLICY", "head-sequence")
    ch = issue(client)
    assert ch["action"] == "HEAD_SEQUENCE"
    assert set(ch["params"]) == {"settle_ms", "switch_ms", "first_sign", "target"}


def test_unknown_and_spent_challenges_are_refused(client):
    unknown = client.post("/template", params={"operation": "enroll", "challenge": "0" * 32}, content=b"x")
    assert unknown.status_code == 422 and unknown.json()["error"] == errors.CHALLENGE_FAIL
    ch = issue(client)
    captured_for(ch)
    first = send(client, ch, b"not msgpack")
    assert first.status_code == 422 and first.json()["error"] == errors.MALFORMED_SCAN
    again = send(client, ch, scan_for(ch))
    assert again.status_code == 422 and again.json()["error"] == errors.CHALLENGE_FAIL


def test_challenge_for_another_operation_is_refused(client):
    ch = issue(client, "verify")
    captured_for(ch)
    r = send(client, ch, scan_for(ch), op="enroll")
    assert r.status_code == 422 and r.json()["error"] == errors.CHALLENGE_FAIL


def test_expired_challenge_is_refused(client):
    ch = issue(client)
    captured_for(ch, service.TTL_MS + 1)
    r = send(client, ch, scan_for(ch))
    assert r.status_code == 422 and r.json()["error"] == errors.CHALLENGE_FAIL


def test_scan_answering_another_challenge_is_refused(client):
    ch, other = issue(client), issue(client)
    captured_for(ch)
    r = send(client, ch, scan_for(ch, nonce=other["nonce"]))
    assert r.status_code == 422 and r.json()["error"] == errors.CHALLENGE_FAIL


def test_capture_longer_than_the_challenge_has_existed_is_refused(client):
    # The engine's timing check: 12 frames 700 ms apart cannot have been taken in the
    # moment since the challenge was issued.
    ch = issue(client)
    r = send(client, ch, scan_for(ch))
    assert r.status_code == 422 and r.json()["error"] == errors.CHALLENGE_FAIL


def test_still_photo_is_refused_by_his_liveness(client):
    ch = issue(client)
    captured_for(ch)
    r = send(client, ch, scan_for(ch))
    assert r.status_code == 422 and r.json()["error"] == errors.LIVENESS_FAIL, r.text
    assert r.json()["hint"] == "try_again"


def test_refusal_carries_the_hint_his_page_shows(client):
    blank = cv2.imencode(".jpg", np.full((300, 240, 3), 128, np.uint8))[1].tobytes()
    ch = issue(client)
    captured_for(ch)
    body = msgpack.packb(
        {
            "version": 1,
            "device": {},
            "challenge": {"nonce": ch["nonce"], "action": ch["action"], "params": ch["params"]},
            "frames": [{"jpeg_bytes": blank, "ts_ms": 10_000 + i * 700} for i in range(12)],
        },
        use_bin_type=True,
    )
    r = send(client, ch, body)
    assert r.status_code == 422 and r.json() == {"error": errors.NO_FACE, "hint": "face_in_frame"}, r.text


def test_precheck_reaches_his_pipeline_and_his_log(client, monkeypatch, caplog):
    # The camera label the virtual-camera check reads, forwarded by the gateway as the face
    # SDK sent it. One over the limit is ignored, as face-auth does.
    label = '{"camera":"OBS Virtual Camera"}'
    seen = []
    real = pipeline.secure_analysis
    monkeypatch.setattr(pipeline, "secure_analysis", lambda *a, **k: seen.append(k.get("precheck")) or real(*a, **k))
    with caplog.at_level(logging.INFO, logger="facetech.decision"):
        for header in (label, "x" * 257):
            ch = issue(client)
            captured_for(ch)
            r = client.post("/template", params={"operation": "enroll", "challenge": ch["nonce"]},
                            content=scan_for(ch), headers={"X-Facetech-Precheck": header})
            assert r.status_code == 422 and r.json()["error"] == errors.LIVENESS_FAIL, r.text
    assert seen == [label, None]
    decisions = [json.loads(rec.getMessage()) for rec in caplog.records if rec.name == "facetech.decision"]
    assert decisions[-2]["precheck"]["camera"] == "OBS Virtual Camera"
    assert "precheck" not in decisions[-1]


def test_scan_over_his_size_limit_is_refused(client):
    # 422, which the gateway reports as a refused scan, not face-auth's 413.
    ch = issue(client)
    r = send(client, ch, b"\0" * (facescan.MAX_BYTES + 1))
    assert r.status_code == 422 and r.json()["error"] == errors.PAYLOAD_TOO_LARGE


def test_busy_when_his_queue_or_the_challenge_store_is_full(client, monkeypatch):
    ch = issue(client)
    monkeypatch.setattr(service, "_waiting", pipeline.MAX_QUEUED_SCANS)
    r = send(client, ch, scan_for(ch))
    assert r.status_code == 503 and r.json()["error"] == errors.BUSY
    assert r.headers["retry-after"] == str(pipeline.BUSY_RETRY_AFTER_S)
    monkeypatch.setattr(service, "MAX_CHALLENGES", 0)
    r = client.get("/challenge", params={"operation": "enroll"})
    assert r.status_code == 503 and r.json()["error"] == errors.BUSY
    assert r.headers["retry-after"] == str(pipeline.BUSY_RETRY_AFTER_S)


def test_scan_that_cannot_start_in_time_is_refused_as_busy(client, monkeypatch):
    monkeypatch.setattr(service, "WAIT_S", 0.2)
    ch = issue(client)
    captured_for(ch)
    assert service._worker.acquire(timeout=5)
    try:
        r = send(client, ch, scan_for(ch))
    finally:
        service._worker.release()
    assert r.status_code == 503 and r.json()["error"] == errors.BUSY, r.text
    assert r.headers["retry-after"] == str(pipeline.BUSY_RETRY_AFTER_S)


def test_scan_budget_leaves_the_gateway_its_margin():
    assert service.WAIT_S + service.SCAN_BUDGET_S + service.REPLY_MARGIN_S <= service.GATEWAY_READ_S
    assert service.SCAN_BUDGET_S > 0


def passed(prints, seen=None):

    def analysis(*args, **kwargs):
        if seen is not None:
            seen.append(kwargs)
        return pipeline.ScanResult(None, unit(7), evidence={"frame_prints": list(prints)})

    return analysis


def hashes(seed):
    rng = np.random.default_rng(seed)
    return [int.from_bytes(rng.bytes(pipeline.FRAME_PRINT_SIDE**2 // 8), "big") for _ in range(12)]


def test_template_carries_the_recognition_model(client, monkeypatch):
    seen = []
    monkeypatch.setattr(pipeline, "secure_analysis", passed(hashes(1), seen))
    ch = issue(client)
    captured_for(ch)
    r = send(client, ch, scan_for(ch))
    assert r.status_code == 200, r.text
    assert r.json()["model"] == pipeline.RECOGNITION_MODEL_ID and r.json()["liveness"] == "pass"
    assert np.allclose(np.frombuffer(base64.b64decode(r.json()["template"]), "<f4"), unit(7))
    left = seen[0]["deadline"] - time.monotonic()
    assert 0 < left <= service.SCAN_BUDGET_S


def test_scan_repeating_a_recent_scan_is_refused_as_a_replay(client, monkeypatch, caplog):
    monkeypatch.setattr(pipeline, "secure_analysis", passed(hashes(2)))
    first = issue(client)
    captured_for(first)
    assert send(client, first, scan_for(first)).status_code == 200
    again = issue(client)
    captured_for(again)
    with caplog.at_level(logging.INFO, logger="facetech.decision"):
        r = send(client, again, scan_for(again))
    assert r.status_code == 422 and r.json() == {"error": errors.LIVENESS_FAIL, "hint": "try_again"}
    decision = json.loads([rec for rec in caplog.records if rec.name == "facetech.decision"][-1].getMessage())
    assert decision["reason"] == "replay"
    monkeypatch.setattr(pipeline, "secure_analysis", passed(hashes(3)))
    other = issue(client)
    captured_for(other)
    assert send(client, other, scan_for(other)).status_code == 200


def test_replay_window_and_bound(monkeypatch):
    first, second, third = hashes(4), hashes(5), hashes(6)
    assert not service.seen_before(first)
    service.remember(first)
    assert service.seen_before(first)
    service.remember([None] * 12)
    assert not service.seen_before([None] * 12) and len(service._recent) == 1
    service._recent[0] = (service._recent[0][0] - service.REPLAY_WINDOW_S - 1, service._recent[0][1])
    assert not service.seen_before(first)
    monkeypatch.setattr(service, "_recent", deque(maxlen=2))
    for scan in (first, second, third):
        service.remember(scan)
    assert len(service._recent) == 2
    assert not service.seen_before(first) and service.seen_before(third)


def test_refused_scan_keeps_its_own_refusal_and_is_not_remembered(client, monkeypatch):
    refusal = pipeline.Rejection(errors.LOW_QUALITY, "liveness check inconclusive — capture again")
    monkeypatch.setattr(
        pipeline, "secure_analysis",
        lambda *a, **k: pipeline.ScanResult(refusal, evidence={"frame_prints": hashes(8)}),
    )
    for _ in range(2):
        ch = issue(client)
        captured_for(ch)
        r = send(client, ch, scan_for(ch))
        assert r.status_code == 422 and r.json() == {"error": errors.LOW_QUALITY, "hint": "hold_still"}
    assert len(service._recent) == 0
    monkeypatch.setattr(pipeline, "secure_analysis", passed(hashes(8)))
    ch = issue(client)
    captured_for(ch)
    assert send(client, ch, scan_for(ch)).status_code == 200


def capture(turn_shift_px=0):
    rng = np.random.default_rng(0)
    background = cv2.GaussianBlur((rng.random((480, 640, 3)) * 255).astype(np.uint8), (0, 0), 6)
    face = cv2.resize(_img, (240, 300), interpolation=cv2.INTER_AREA)
    frames = []
    for i in range(12):
        frame = background.copy()
        x = 200 if i < 6 else 200 + 12 * (i - 5) + turn_shift_px
        frame[90:390, x : x + 240] = face
        frames.append(cv2.imdecode(cv2.imencode(".jpg", frame, [cv2.IMWRITE_JPEG_QUALITY, 85])[1], 1))
    return frames


def test_a_resent_capture_is_a_replay_and_a_genuine_retry_is_not():
    from facetech_engine.liveness import phash

    def prints(frames):
        return [phash(f, side=pipeline.FRAME_PRINT_SIDE) for f in frames]

    first = capture()
    stored = prints(first)
    resent = [cv2.imdecode(cv2.imencode(".jpg", f, [cv2.IMWRITE_JPEG_QUALITY, 60])[1], 1) for f in first]
    assert service.same_frames(prints(resent), stored)
    resized = [cv2.resize(cv2.resize(f, (480, 360)), (640, 480)) for f in first]
    assert service.same_frames(prints(resized), stored)
    assert not service.same_frames(prints(capture(turn_shift_px=3)), stored)


def test_scan_over_its_budget_is_answered_in_time(client, monkeypatch):
    monkeypatch.setattr(service, "SCAN_BUDGET_S", 0.3)
    release = threading.Event()

    def stuck(*args, **kwargs):
        release.wait(10)
        return passed(hashes(9))()

    monkeypatch.setattr(pipeline, "secure_analysis", stuck)
    ch = issue(client)
    captured_for(ch)
    started = time.monotonic()
    r = send(client, ch, scan_for(ch))
    assert time.monotonic() - started < 3
    assert r.status_code == 503 and r.json() == {"error": errors.MODEL_UNAVAILABLE, "hint": None}, r.text
    assert service._worker.locked()
    release.set()
    assert service._worker.acquire(timeout=5)
    service._worker.release()
    monkeypatch.setattr(pipeline, "secure_analysis", passed(hashes(10)))
    ch = issue(client)
    captured_for(ch)
    assert send(client, ch, scan_for(ch)).status_code == 200


@pytest.mark.parametrize(
    ("code", "message", "public", "hint"),
    [
        (errors.LIVENESS_FAIL, pipeline.GEOMETRY_FAIL_MESSAGE, errors.CHALLENGE_FAIL, "turn_further"),
        (errors.LOW_QUALITY, pipeline.GEOMETRY_TURN_MESSAGE, errors.LOW_QUALITY, "turn_further"),
        (errors.LOW_QUALITY, pipeline.GEOMETRY_TOO_FAR_MESSAGE, errors.LOW_QUALITY, "turn_smaller"),
        (errors.LIVENESS_FAIL, "liveness check failed: " + pipeline.SETTLE_SIGNAL, errors.CHALLENGE_FAIL, "hold_still"),
        (errors.LOW_QUALITY, enrolment.QUALITY_MESSAGES["small"], errors.LOW_QUALITY, "face_in_frame"),
        (errors.LOW_QUALITY, enrolment.QUALITY_MESSAGES["dark"], errors.LOW_QUALITY, "more_light"),
        (errors.LOW_QUALITY, enrolment.QUALITY_MESSAGES["bright"], errors.LOW_QUALITY, "more_light"),
        (errors.LOW_QUALITY, enrolment.QUALITY_MESSAGES["blurry"], errors.LOW_QUALITY, "hold_still"),
        (errors.LOW_QUALITY, enrolment.QUALITY_MESSAGES["frames"], errors.LOW_QUALITY, "hold_still"),
        (errors.LIVENESS_FAIL, "liveness check failed", errors.LIVENESS_FAIL, "try_again"),
        (errors.LOW_QUALITY, "PAD insufficient_evidence: frontal_coverage", errors.LOW_QUALITY, "more_light"),
    ],
)
def test_refusals_carry_the_hint_for_what_the_person_can_change(code, message, public, hint):
    assert service.refused(code, message) == {"error": public, "hint": hint}


def unit(seed):
    v = np.random.default_rng(seed).standard_normal(512).astype("<f4")
    return v / np.linalg.norm(v)


def b64(v):
    return base64.b64encode(np.asarray(v, dtype="<f4").tobytes()).decode()


def test_match_is_his_cosine_similarity(client):
    a, b = unit(1), unit(2)
    same = client.post("/match", json={"a": b64(a), "b": b64(a)})
    assert same.status_code == 200 and abs(same.json()["score"] - 1.0) < 1e-5
    other = client.post("/match", json={"a": b64(a), "b": b64(b)}).json()["score"]
    assert abs(other - max(0.0, float(np.dot(a, b)))) < 1e-5
    assert client.post("/match", json={"a": b64(a), "b": b64(-a)}).json()["score"] == 0.0
    assert client.post("/match", json={"a": b64(a[:100]), "b": b64(a)}).status_code == 400
    assert client.post("/match", json={"a": b64(a * 2), "b": b64(a)}).status_code == 400
    assert client.post("/match", json={"a": "not base64!", "b": b64(a)}).status_code == 400


def test_decision_records_are_kept_in_a_file_when_asked(monkeypatch, tmp_path):
    decisions = logging.getLogger(trace_logger_name())
    before = list(decisions.handlers)
    path = tmp_path / "decisions.jsonl"
    monkeypatch.setenv(service.TRACE_FILE, str(path))
    try:
        service.keep_traces()
        service.keep_traces()
        assert len(decisions.handlers) == len(before) + 1
        decisions.info('{"op":"verify"}')
        for h in decisions.handlers:
            h.flush()
        assert path.read_text(encoding="utf-8") == '{"op":"verify"}\n'
    finally:
        for h in decisions.handlers[len(before):]:
            decisions.removeHandler(h)
            h.close()


def test_decision_records_stay_on_stdout_when_the_file_cannot_be_opened(monkeypatch, tmp_path):
    decisions = logging.getLogger(trace_logger_name())
    before = list(decisions.handlers)
    monkeypatch.setenv(service.TRACE_FILE, str(tmp_path / "missing" / "decisions.jsonl"))
    service.keep_traces()
    assert decisions.handlers == before
    monkeypatch.delenv(service.TRACE_FILE)
    service.keep_traces()
    assert decisions.handlers == before


def trace_logger_name():
    from facetech_engine import trace

    return trace.LOGGER_NAME
