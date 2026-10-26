"""The FaceTec service the gateway calls at FACETEC_URL, answered by the face engine
(ai-engine/engine/facetech_engine), used unchanged.

The engine is driven the way face-auth drives it (ai-engine/packages/face-auth: inference.py
FrozenAnalyzer for scans and templates, operations.py for challenges), answering the
gateway's four calls:

  GET  /health                              {"mode": "engine"} once the models are loaded
  GET  /challenge?operation=enroll|verify   a challenge drawn by the engine's policy
  POST /template?operation=&challenge=      the engine's secure_analysis on the FaceScan bytes,
                                            with the face SDK's X-Facetech-Precheck when the
                                            gateway sent one: the 512-float embedding as the
                                            template, or a refusal
  POST /match {"a", "b"}                    cosine similarity of two templates, below 0 as 0

A challenge is kept in this process for CHALLENGE_TTL_MS and answers one scan. The gateway
has already bound its nonce to one session, one key and one operation. Run one worker.
"""

import base64
import ctypes
import logging
import logging.handlers
import os
import secrets
import threading
import time
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from concurrent.futures import TimeoutError as ScanOverBudget
from contextlib import asynccontextmanager

import numpy as np
from starlette.applications import Starlette
from starlette.concurrency import run_in_threadpool
from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.routing import Route

from facetech_auth.inference import refusal
from facetech_auth.operations import REPLAY_MIN_FRAMES, REPLAY_SCAN_LIMIT, REPLAY_SHIFT
from facetech_engine import challenge as challenges
from facetech_engine import enrolment, errors, facescan, model_pins, paths, pipeline, trace
from facetech_engine.embed import cosine_similarity

# Decrypted scans live in this process: it is never written out as a core dump, and its /proc
# files belong to root, so no other process can read its memory. 4 is PR_SET_DUMPABLE.
if ctypes.CDLL(None, use_errno=True).prctl(4, 0, 0, 0, 0) != 0:
    raise SystemExit("face-engine: core dumps could not be turned off")

logging.basicConfig(level=logging.INFO, format="%(message)s")
log = logging.getLogger("face-engine")

TTL_MS = 60_000  # CHALLENGE_TTL_MS, face-auth operations.py
PRECHECK_MAX = 256  # PRECHECK_MAX, face-auth http.py
MAX_CHALLENGES = 10_000  # open challenges kept at once; more is refused as busy
OPERATIONS = ("enroll", "verify")
GATEWAY_READ_S = 15.0
WAIT_S = 5.0
REPLY_MARGIN_S = 2.0
SCAN_BUDGET_S = GATEWAY_READ_S - WAIT_S - REPLY_MARGIN_S
REPLAY_WINDOW_S = 600
REPLAY_PRINT_MAX_DISTANCE = 24
ALLOW_NONCOMMERCIAL = "AMFATEC_ALLOW_NONCOMMERCIAL"
TRACE_FILE = "FACE_ENGINE_TRACE_FILE"
TRACE_FILE_BYTES = 10 * 1024 * 1024
TRACE_FILE_COUNT = 5
HINTS = {
    pipeline.GEOMETRY_TURN_MESSAGE: "turn_further",
    enrolment.QUALITY_MESSAGES["small"]: "face_in_frame",
    enrolment.QUALITY_MESSAGES["dark"]: "more_light",
    enrolment.QUALITY_MESSAGES["bright"]: "more_light",
}

_open: dict[str, dict] = {}  # nonce -> {op, action, params, issued_ms}
_open_lock = threading.Lock()
_worker = threading.Lock()  # the engine runs one scan at a time (FrozenAnalyzer._worker)
_scans = ThreadPoolExecutor(max_workers=1, thread_name_prefix="scan")
_waiting = 0
_waiting_lock = threading.Lock()
_recent: deque = deque(maxlen=REPLAY_SCAN_LIMIT)
_recent_lock = threading.Lock()
_ready = False


def now_ms() -> int:
    return int(time.time() * 1000)


def refused(code: str, message: str = "") -> dict:
    public, hint = refusal(code, message)
    if code == errors.LOW_QUALITY and message in HINTS:
        hint = HINTS[message]
    return {"error": public, "hint": hint}


def respond(status: int, body: dict) -> JSONResponse:
    busy = body.get("error") == errors.BUSY
    headers = {"Retry-After": str(pipeline.BUSY_RETRY_AFTER_S)} if busy else None
    return JSONResponse(body, status_code=status, headers=headers)


def refuse(code: str, status: int | None = None) -> JSONResponse:
    return respond(status or errors.HTTP_STATUS[code], refused(code))


def draw() -> tuple[str, dict]:
    """The engine's policy picks the action and its parameters (CHALLENGE_POLICY)."""
    if challenges.selected_policy() == challenges.POLICY_HEAD_SEQUENCE:
        # face-auth's gateway draws these for the head sequence; the engine only checks the echo.
        from facetech_auth.operations import head_sequence_parameters

        drawn = head_sequence_parameters()
        return drawn["action"], drawn["params"]
    action = secrets.choice(challenges.issuable_actions())
    return action, challenges.draw(action)


async def health(_: Request) -> JSONResponse:
    if not _ready:
        return JSONResponse({"status": "loading"}, status_code=503)
    return JSONResponse(
        {
            "status": "ok",
            "mode": "engine",
            "engine_version": pipeline.ENGINE_VERSION,
            "model": pipeline.RECOGNITION_MODEL_ID,
        }
    )


async def challenge(request: Request) -> JSONResponse:
    op = request.query_params.get("operation")
    if op not in OPERATIONS:
        return JSONResponse({"error": "operation must be enroll or verify"}, status_code=400)
    action, params = draw()
    issued = now_ms()
    nonce = secrets.token_hex(16)
    with _open_lock:
        for n in [n for n, r in _open.items() if issued - r["issued_ms"] > TTL_MS]:
            del _open[n]
        if len(_open) >= MAX_CHALLENGES:
            return refuse(errors.BUSY)
        _open[nonce] = {"op": op, "action": action, "params": params, "issued_ms": issued}
    return JSONResponse(
        {"nonce": nonce, "action": action, "params": params, "issued_ms": issued, "expires_ms": issued + TTL_MS}
    )


def encode(vector) -> bytes:
    """The engine's template encoding: 512 little-endian float32, unit length (FrozenAnalyzer)."""
    array = np.asarray(vector, dtype="<f4").ravel()
    if not valid(array):
        raise ValueError("embedding is not a unit 512-vector")
    return array.tobytes()


def decode(raw: bytes):
    array = np.frombuffer(raw, dtype="<f4")
    return array if valid(array) else None


def valid(array) -> bool:
    return (
        array.shape == (512,)
        and bool(np.isfinite(array).all())
        and abs(float(np.linalg.norm(array)) - 1.0) <= 1e-3
    )


def same_frames(prints, stored) -> bool:

    def near(i, p):
        return p is not None and any(
            stored[j] is not None and (p ^ stored[j]).bit_count() <= REPLAY_PRINT_MAX_DISTANCE
            for j in range(max(0, i - REPLAY_SHIFT), min(len(stored), i + REPLAY_SHIFT + 1))
        )

    return sum(1 for i, p in enumerate(prints) if near(i, p)) >= REPLAY_MIN_FRAMES


def seen_before(prints) -> bool:
    if not prints or all(p is None for p in prints):
        return False
    now = time.monotonic()
    with _recent_lock:
        while _recent and now - _recent[0][0] > REPLAY_WINDOW_S:
            _recent.popleft()
        return any(same_frames(prints, previous) for _, previous in _recent)


def remember(prints) -> None:
    if prints and any(p is not None for p in prints):
        with _recent_lock:
            _recent.append((time.monotonic(), tuple(prints)))


def analyse(
    op: str, raw: bytes, record: dict, precheck: str | None = None, deadline: float | None = None
) -> tuple[int, dict]:
    """One scan through the engine's pipeline, with its trace around it as face-auth does."""
    t, token = trace.start(op, trace.request_id_from(None))
    try:
        t.set("engine_version", pipeline.ENGINE_VERSION)
        t.precheck(precheck)
        try:
            scan = facescan.parse_facescan_bytes(raw)
        except facescan.FaceScanError as exc:
            t.error(exc.code, exc.message)
            t.emit(exc.status_code)
            return exc.status_code, refused(exc.code, exc.message)
        # The scan must answer the challenge the gateway forwarded, not another one.
        if not isinstance(scan.get("challenge"), dict) or scan["challenge"].get("nonce") != record["nonce"]:
            t.error(errors.CHALLENGE_FAIL, "scan answers another challenge")
            t.emit(422)
            return 422, refused(errors.CHALLENGE_FAIL)
        claimed = {
            "action": record["action"],
            "params": dict(record["params"]),
            "age_ms": now_ms() - record["issued_ms"],
            "binding": (op, ""),
        }
        result = pipeline.secure_analysis(scan, op, "", claimed, precheck=precheck, deadline=deadline)
        if result.rejection is not None:
            status = result.rejection.status
            t.emit(status)
            return status, refused(result.rejection.code, result.rejection.message)
        prints = result.evidence.get("frame_prints")
        if seen_before(prints):
            t.error(errors.LIVENESS_FAIL, "replay")
            t.emit(422)
            return 422, refused(errors.LIVENESS_FAIL)
        template = encode(result.embedding)
        remember(prints)
        t.set("outcome", "enrolled" if op == "enroll" else "analysed")
        t.emit(200)
        return 200, {
            "template": base64.b64encode(template).decode(),
            "liveness": "pass",
            "model": pipeline.RECOGNITION_MODEL_ID,
        }
    finally:
        trace.reset(token)


def run_one(op: str, raw: bytes, record: dict, precheck: str | None) -> tuple[int, dict]:
    if not _worker.acquire(timeout=WAIT_S):
        return errors.HTTP_STATUS[errors.BUSY], refused(errors.BUSY)
    deadline = time.monotonic() + SCAN_BUDGET_S
    try:
        scan = _scans.submit(analyse, op, raw, record, precheck, deadline)
    except BaseException:
        _worker.release()
        raise
    scan.add_done_callback(lambda _: _worker.release())
    try:
        return scan.result(timeout=SCAN_BUDGET_S)
    except ScanOverBudget:
        log.warning("scan over its %.0f s budget: answered as %s", SCAN_BUDGET_S, errors.MODEL_UNAVAILABLE)
        return errors.HTTP_STATUS[errors.MODEL_UNAVAILABLE], refused(errors.MODEL_UNAVAILABLE)


def precheck_of(request: Request) -> str | None:
    """The face SDK's pre-check header (the camera label the virtual-camera check reads), if
    short and printable; otherwise none, as face-auth does (http.py precheck)."""
    value = request.headers.get("x-facetech-precheck")
    if value is None or len(value) > PRECHECK_MAX or not value.isprintable():
        return None
    return value


async def template(request: Request) -> JSONResponse:
    global _waiting
    if not _ready:
        return refuse(errors.MODEL_UNAVAILABLE)
    op = request.query_params.get("operation")
    nonce = request.query_params.get("challenge", "")
    with _open_lock:
        record = _open.pop(nonce, None)  # single use, answered or not
    if record is None or record["op"] != op or now_ms() - record["issued_ms"] > TTL_MS:
        return refuse(errors.CHALLENGE_FAIL)
    raw = await request.body()
    if len(raw) > facescan.MAX_BYTES:
        return refuse(errors.PAYLOAD_TOO_LARGE, 422)
    with _waiting_lock:
        if _waiting >= pipeline.MAX_QUEUED_SCANS:
            return refuse(errors.BUSY)
        _waiting += 1
    try:
        status, body = await run_in_threadpool(run_one, op, raw, {**record, "nonce": nonce}, precheck_of(request))
    finally:
        with _waiting_lock:
            _waiting -= 1
    return respond(status, body)


async def match(request: Request) -> JSONResponse:
    try:
        body = await request.json()
        a = decode(base64.b64decode(body["a"], validate=True))
        b = decode(base64.b64decode(body["b"], validate=True))
    except (ValueError, KeyError, TypeError):
        a = b = None
    if a is None or b is None:
        return JSONResponse({"error": "a and b must be base64 templates"}, status_code=400)
    return JSONResponse({"score": max(0.0, float(cosine_similarity(a, b)))})


def licence_gate() -> None:
    rows = model_pins.licenses(paths.model_dir())
    blocked = model_pins.commercial_blockers(rows)
    if not blocked:
        return
    names = ", ".join(row["file"] for row in blocked)
    log.info(model_pins.license_table(rows))
    if os.environ.get(ALLOW_NONCOMMERCIAL) != "1":
        message = (
            f"licence check FAILED: not cleared for commercial use: {names}; "
            f"set {ALLOW_NONCOMMERCIAL}=1 only for a non-commercial deployment"
        )
        log.error(message)
        raise RuntimeError(message)
    log.warning(
        f"WARNING: {ALLOW_NONCOMMERCIAL}=1: serving models NOT cleared for commercial use: "
        f"{names}. This deployment must not serve commercial traffic."
    )


def keep_traces() -> None:
    path = os.environ.get(TRACE_FILE, "")
    if not path:
        return
    decisions = logging.getLogger(trace.LOGGER_NAME)
    if any(getattr(h, "baseFilename", None) == os.path.abspath(path) for h in decisions.handlers):
        return
    try:
        handler = logging.handlers.RotatingFileHandler(
            path, maxBytes=TRACE_FILE_BYTES, backupCount=TRACE_FILE_COUNT, encoding="utf-8"
        )
    except OSError as e:
        log.warning("decision records stay on stdout only: %s: %s", path, e)
        return
    handler.setFormatter(logging.Formatter("%(message)s"))
    decisions.addHandler(handler)


@asynccontextmanager
async def lifespan(_app):
    global _ready
    licence_gate()
    keep_traces()
    # Loads and checks every pinned model; a missing or changed file stops here.
    await run_in_threadpool(pipeline.warm_models)
    _ready = True
    yield


app = Starlette(
    routes=[
        Route("/health", health),
        Route("/challenge", challenge),
        Route("/template", template, methods=["POST"]),
        Route("/match", match, methods=["POST"]),
    ],
    lifespan=lifespan,
)
