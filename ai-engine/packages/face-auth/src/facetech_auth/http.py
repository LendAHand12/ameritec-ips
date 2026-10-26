"""ASGI apps for the public gateway and the internal engine.

Requests are dispatched only through the fixed ROUTES table. There is no
wildcard proxy, static fallback, automatic HEAD or generated API docs.
"""

import asyncio
import base64
import contextlib
import hashlib
import hmac
import json
import logging
import re
import secrets
import time
from dataclasses import dataclass
from urllib.parse import parse_qsl

import httpx
import msgpack
from starlette.requests import ClientDisconnect, Request
from starlette.responses import JSONResponse, RedirectResponse, Response

from . import metrics
from .config import verified_tls
from .contracts import (
    Access,
    Audit,
    Denied,
    MalformedRequest,
    SchemaMismatch,
    Unavailable,
    UnconfiguredOperations,
    public_decision,
    public_error,
)
from .limits import BODY_LIMIT, BODY_SECONDS, ENGINE_TIMEOUT_S, Limits
from .logs import REQUEST_ID
from .operations import FrameBody
from .policy import Action, authorize
from .sessions import ABSOLUTE_SECONDS, COOKIE, LOGIN_COOKIE, Sessions, digest
from .upstream import Upstream


logger = logging.getLogger(__name__)
access_log = logging.getLogger("facetech_auth.access")


@dataclass(frozen=True)
class Route:
    method: str
    path: str
    action: str
    kind: str = ""
    mutates: bool = False
    engine: bool = True


ROUTES = (
    Route("GET", "/health", "health"),
    Route("GET", "/v2/info", "info"),
    Route("GET", "/auth/session", "session", engine=False),
    Route("GET", "/auth/login", "login", engine=False),
    Route("GET", "/auth/register", "register", engine=False),
    Route("GET", "/auth/options", "auth_options", engine=False),
    Route("GET", "/auth/callback", "callback", engine=False),
    Route("POST", "/auth/logout", "logout", mutates=True, engine=False),
    Route("POST", "/auth/backchannel-logout", "backchannel", engine=False),
    Route("GET", "/v2/subjects/{id}/challenge", "challenge", "subject", True),
    Route("POST", "/v2/subjects/{id}/enroll", Action.ENROLL, "subject", True),
    Route("POST", "/v2/subjects/{id}/templates", Action.ADD_TEMPLATE, "subject", True),
    Route("GET", "/v2/subjects/{id}/templates", Action.LIST_TEMPLATES, "subject"),
    Route(
        "DELETE",
        "/v2/subjects/{id}/templates",
        Action.REVOKE_TEMPLATES,
        "subject",
        True,
    ),
    Route("POST", "/v2/subjects/{id}/verify", Action.VERIFY, "subject", True),
    Route("POST", "/v2/subjects/{id}/liveness", Action.LIVENESS, "subject", True),
    Route(
        "POST",
        "/v2/subjects/{id}/consents/{scope}",
        Action.GRANT_CONSENT,
        "subject",
        True,
    ),
    Route(
        "DELETE",
        "/v2/subjects/{id}/consents/{scope}",
        Action.WITHDRAW_CONSENT,
        "subject",
        True,
    ),
    Route("GET", "/v2/receipts/{id}", Action.READ_RECEIPT, "receipt", engine=False),
    Route(
        "GET", "/v2/rounds/{id}/captures", Action.LIST_CAPTURES, "round", engine=False
    ),
    Route(
        "GET",
        "/v2/rounds/{id}/capture-status",
        Action.READ_AGGREGATES,
        "round",
        engine=False,
    ),
    Route("GET", "/v2/captures/{id}", Action.READ_CAPTURE, "capture", engine=False),
    Route(
        "GET",
        "/v2/captures/{id}/diagnostics",
        Action.READ_DIAGNOSTICS,
        "capture",
        engine=False,
    ),
    Route(
        "GET",
        "/v2/captures/{id}/frames/{index}",
        Action.READ_FRAME,
        "capture",
        engine=False,
    ),
    Route(
        "DELETE",
        "/v2/captures/{id}",
        Action.REQUEST_CAPTURE_DELETION,
        "capture",
        True,
        False,
    ),
)
PRECHECK_HEADER = "X-Facetech-Precheck"
PRECHECK_MAX = 256
SCAN_ACTIONS = {Action.ENROLL, Action.ADD_TEMPLATE, Action.VERIFY, Action.LIVENESS}
AUTH_ACTIONS = {"login", "register", "callback", "logout", "backchannel"}
SOURCE_KEY = "facetech.source"  # scope key set by the trusted-proxy layer
IDEMPOTENCY_KEY = re.compile(r"[A-Za-z0-9_-]{16,128}")
FORBIDDEN = {
    "forwarded",
    "x-actor-id",
    "x-tenant-id",
    "x-role",
    "x-roles",
    "x-auth-context",
}


REQUEST_ID_FORMAT = re.compile(rb"[0-9a-f]{32}")
DIGITS = re.compile(r"[0-9]{1,12}")
# Errors a parser raises on unreadable input. Deep nesting raises RecursionError.
PARSE_ERRORS = (
    ValueError, TypeError, UnicodeError, RecursionError, msgpack.UnpackException,
)  # fmt: skip


def unique_pairs(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise MalformedRequest()
        result[key] = value
    return result


@contextlib.contextmanager
def parsing():
    """Turn parse errors into a 400. Wrap client input only; elsewhere they are 500s."""
    try:
        yield
    except PARSE_ERRORS as exc:
        raise MalformedRequest() from exc


def route_pattern(path):
    pattern = re.escape(path)
    for name in ("id", "scope", "index"):
        pattern = pattern.replace(
            re.escape("{" + name + "}"), f"(?P<{name}>[A-Za-z0-9_-]{{1,128}})"
        )
    return re.compile(pattern + r"\Z")


class HardenedApp:
    def __init__(
        self,
        sessions: Sessions,
        *,
        engine: bool,
        operations=None,
        engine_transport=None,
        engine_tls_context=None,
        limits=None,
    ):
        if sessions.repo is None:
            raise ValueError("Explicit shared repository required")
        self.sessions, self.engine = sessions, engine
        self.limits = limits if limits is not None else Limits()
        self.operations = (
            operations if operations is not None else UnconfiguredOperations()
        )
        self.engine_tls = verified_tls(engine_tls_context)
        self.engine_http = Upstream(
            verify=self.engine_tls, timeout=ENGINE_TIMEOUT_S, transport=engine_transport
        )
        self.routes = tuple(r for r in ROUTES if not engine or r.engine)
        self._registry = tuple((r, route_pattern(r.path)) for r in self.routes)

    async def lifespan(self, receive, send):
        while True:
            message = await receive()
            if message["type"] == "lifespan.startup":
                # Refuse to start against the wrong schema revision. A database
                # that is only down is an outage, which /ready reports.
                try:
                    await self.sessions.repo.ready()
                except SchemaMismatch as exc:
                    logger.error("STARTUP_FAILED %s", exc.message)
                    await send(
                        {"type": "lifespan.startup.failed", "message": exc.message}
                    )
                    return
                except Unavailable:
                    logger.warning("STARTUP_DATABASE_UNAVAILABLE")
                for upstream in self.upstreams():
                    upstream.open()
                await send({"type": "lifespan.startup.complete"})
            elif message["type"] == "lifespan.shutdown":
                for upstream in self.upstreams():
                    with contextlib.suppress(Exception):
                        await upstream.aclose()
                self.sessions.repo.dispose()
                await send({"type": "lifespan.shutdown.complete"})
                return

    def upstreams(self):
        provider = getattr(self.sessions.provider, "http", None)
        return [
            *([provider] if provider is not None else []),
            *([] if self.engine else [self.engine_http]),
        ]

    def incoming_request_id(self, scope):
        """On the engine, reuse the gateway's request id if the engine key is valid."""
        if not self.engine:
            return None
        values = [v for k, v in scope["headers"] if k.lower() == b"x-request-id"]
        keys = [v for k, v in scope["headers"] if k.lower() == b"x-engine-key"]
        if (
            len(values) != 1
            or len(keys) != 1
            or not REQUEST_ID_FORMAT.fullmatch(values[0])
            or not self.engine_key_ok(keys[0].decode("latin-1"))
        ):
            return None
        return values[0].decode("ascii")

    def engine_key_ok(self, key):
        # During rotation two keys are valid. Compare against all of them without
        # short-circuiting, so timing does not reveal which one matched.
        accepted = False
        for candidate in self.sessions.provider.config.engine_keys:
            accepted |= hmac.compare_digest(key.encode(), candidate.encode())
        return accepted

    async def __call__(self, scope, receive, send):
        if scope["type"] == "lifespan":
            return await self.lifespan(receive, send)
        if scope["type"] != "http":
            return
        started = time.perf_counter()
        request = Request(scope, receive)
        request_id = self.incoming_request_id(scope) or secrets.token_hex(16)
        token = REQUEST_ID.set(request_id)
        context = {"actor": None, "action": "route.denied", "resource": None}
        status = 500
        try:
            response = await self.respond(request, request_id, context)
            status = response.status_code
            await response(scope, receive, send)
        finally:
            self.observe(scope, context.get("route", "unmatched"), status, started)
            REQUEST_ID.reset(token)

    @staticmethod
    def observe(scope, route, status, started):
        """Record metrics and an access line, labelled by route template, not raw path."""
        seconds = time.perf_counter() - started
        method = scope.get("method", "")
        metrics.REQUESTS.inc(route=route, method=method, status=status)
        metrics.REQUEST_SECONDS.observe(
            seconds, route=route, method=method, status=status
        )
        # Probes hit /health every few seconds; their lines are debug only.
        access_log.log(
            logging.DEBUG if route == "/health" else logging.INFO,
            "request",
            extra={
                "fields": {
                    "route": route,
                    "method": method,
                    "status": status,
                    "duration_ms": round(seconds * 1000, 1),
                }
            },
        )

    async def respond(self, request, request_id, context):
        try:
            response = await self.dispatch(request, request_id, context)
        except Denied as exc:
            if exc.code in {"BUSY", "RATE_LIMITED"}:
                metrics.REJECTIONS.inc(code=exc.code)
            try:
                await self.audit(context, request_id, "denied:" + exc.code)
            except Denied:
                exc = Unavailable()
            # The client sees the code and an allowlisted hint. exc.message stays
            # in the server trace and the operation row.
            response = JSONResponse(
                public_error(exc.code, exc.hint, request_id), status_code=exc.status
            )
            if exc.retry_after:
                response.headers["Retry-After"] = str(exc.retry_after)
        except Exception:
            # The operation is already marked failed. Answer generically, but keep
            # the audit row and security headers.
            logger.exception("UNHANDLED_ERROR request_id=%s", request_id)
            with contextlib.suppress(Exception):
                await self.audit(context, request_id, "failed:INTERNAL_ERROR")
            response = JSONResponse(
                public_error("INTERNAL_ERROR", None, request_id), status_code=500
            )
        response.headers.update(
            {
                "Cache-Control": "no-store",
                "Pragma": "no-cache",
                "X-Content-Type-Options": "nosniff",
                "Referrer-Policy": "no-referrer",
                "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
                "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
                "X-Request-Id": request_id,
            }
        )
        return response

    async def audit(self, context, request_id, outcome):
        await self.sessions.repo.audit(
            Audit(
                request_id,
                context["actor"],
                context["action"],
                context["resource"],
                outcome,
                int(self.sessions.clock()),
            )
        )

    def select(self, request):
        raw = request.scope.get("raw_path", request.url.path.encode()).split(b"?", 1)[0]
        if (
            not raw.isascii()
            or b"%" in raw
            or b"\\" in raw
            or b"//" in raw
            or any(p in {b".", b".."} for p in raw.split(b"/"))
            or raw.decode() != request.url.path
        ):
            raise Denied("NOT_FOUND", 404)
        for route, pattern in self._registry:
            match = pattern.fullmatch(request.url.path)
            if route.method == request.method and match:
                return route, match.groupdict()
        raise Denied("NOT_FOUND", 404)

    def headers(self, request):
        headers = unique_pairs((k.lower(), v) for k, v in request.scope["headers"])
        for raw in headers:
            with parsing():
                name = raw.decode("ascii")
            if name in FORBIDDEN or name.startswith("x-forwarded-"):
                raise Denied("UNTRUSTED_CONTEXT", 400)
            if not self.engine and name in {
                "authorization",
                "x-engine-key",
                "x-facetech-session",
            }:
                raise Denied("UNTRUSTED_CONTEXT", 400)
        config = self.sessions.provider.config
        origin = config.engine_origin if self.engine else config.origin
        if (
            request.scope["scheme"] != "https"
            or f"https://{request.headers.get('host')}" != origin
        ):
            raise Denied("UNTRUSTED_ORIGIN", 400)
        # A duplicated cookie name is refused. Frameworks disagree on which copy wins.
        cookies = request.headers.get("cookie", "")
        if cookies:
            unique_pairs(
                tuple(part.strip().split("=", 1))
                for part in cookies.split(";")
                if "=" in part
            )

    def origin(self, request):
        if request.headers.get("origin") != self.sessions.provider.config.origin:
            raise Denied("CSRF_REQUIRED", 403)

    async def read_body(self, request, limit=BODY_LIMIT):
        """Read the body under a byte cap and a deadline.

        The cap counts bytes received, so a false Content-Length cannot dodge it.
        """
        declared = request.headers.get("content-length", "")
        if DIGITS.fullmatch(declared) and int(declared) > limit:
            raise Denied("PAYLOAD_TOO_LARGE", 413)
        body = bytearray()
        try:
            async with asyncio.timeout(BODY_SECONDS):
                async for chunk in request.stream():
                    body.extend(chunk)
                    if len(body) > limit:
                        raise Denied("PAYLOAD_TOO_LARGE", 413)
        except TimeoutError:
            body.clear()
            raise Denied("REQUEST_TIMEOUT", 408) from None
        except ClientDisconnect:
            body.clear()
            raise MalformedRequest() from None
        return bytes(body)

    async def authenticate(self, request):
        if not self.engine:
            return await self.sessions.authenticate(cookie=request.cookies.get(COOKIE))
        if not self.engine_key_ok(request.headers.get("x-engine-key", "")):
            raise Denied()
        authorization = request.headers.get("authorization", "")
        if not authorization.startswith("Bearer "):
            raise Denied()
        return await self.sessions.authenticate(
            session_id=request.headers.get("x-facetech-session"),
            access_token=authorization[7:],
        )

    def source(self, request):
        """The caller's address from the transport or a trusted proxy.

        None means the proxy layer found no trusted source. Refuse, since
        counting it would put every caller in one rate-limit bucket.
        """
        if request.scope.get(SOURCE_KEY, "") is None:
            raise Denied("UNTRUSTED_CONTEXT", 400)
        client = request.scope.get("client") or ("unknown",)
        return request.scope.get(SOURCE_KEY) or client[0]

    async def dispatch(self, request, request_id, context):
        self.headers(request)
        route, params = self.select(request)
        context["action"], context["route"] = route.action, route.path
        # Source limits apply at the gateway only. The engine's one caller is the
        # gateway, so a source limit there would act as a global cap. /health is
        # exempt because it reads no state and serves as the liveness probe.
        if not self.engine and route.action != "health":
            source = self.source(request)
            self.limits.source.enforce(source)
            if route.action in AUTH_ACTIONS:
                self.limits.auth_source.enforce(source)
        with parsing():
            query = unique_pairs(parse_qsl(request.url.query, keep_blank_values=True))
        if route.action == "auth_options":
            if query:
                raise MalformedRequest()
            return JSONResponse(
                {"registration": self.sessions.registration is not None}
            )
        if route.action == "health":
            return JSONResponse({"status": "ok"})
        if route.action in {"login", "register", "callback", "logout", "backchannel"}:
            return await self.auth_route(
                route.action, request, query, request_id, context
            )
        auth = await self.authenticate(request)
        context["actor"] = auth.principal.actor_id
        # Keyed on the actor id, so starting a new session does not reset the limit.
        self.limits.actor.enforce(auth.principal.actor_id)
        if route.action in SCAN_ACTIONS:
            self.limits.scan.enforce(auth.principal.actor_id)
        if not self.engine and route.mutates:
            self.origin(request)
            self.sessions.csrf(auth.session, request.headers.get("x-csrf-token"))
        if not route.kind:
            if query:
                raise MalformedRequest()
            await self.audit(context, request_id, "authorized")
            if route.action == "session":
                return JSONResponse(
                    {
                        "actor_id": auth.principal.actor_id,
                        "tenant_id": auth.principal.tenant_id,
                        "csrf_token": self.sessions.vault.open(auth.session)["csrf"],
                        "expires_at": auth.principal.session_expires_at,
                        "preferred_username": auth.preferred_username,
                    }
                )
            return JSONResponse({"api_version": 2, "profile": "isolated-hardening"})
        action = route.action
        allowed_query = (
            {"operation"}
            if action == "challenge"
            else {"offset", "limit"}
            if action == Action.LIST_CAPTURES
            else set()
        )
        if set(query) - allowed_query:
            raise MalformedRequest()
        if action == "challenge":
            if query.get("operation") not in {"enroll", "verify", "liveness"}:
                raise MalformedRequest()
            action = "challenge." + query["operation"]
        if "scope" in params and params["scope"] not in {
            "template_authentication",
            "evaluation_recording",
        }:
            raise Denied("NOT_FOUND", 404)
        if "index" in params and (
            not params["index"].isdigit() or int(params["index"]) >= 12
        ):
            raise Denied("NOT_FOUND", 404)
        context["action"] = action

        async def resolve(current, *, own_deletion=False):
            target, grants = await self.sessions.repo.target_grants(
                current.principal.tenant_id,
                route.kind,
                params["id"],
                current.principal.actor_id,
            )
            if target is None or (not target.active and not own_deletion):
                raise Denied("NOT_FOUND", 404)
            decision = authorize(
                current.principal,
                action,
                target.resource,
                now=int(self.sessions.clock()),
                grants=grants,
            )
            if not decision.allowed:
                if decision.reason == "recent_login_required":
                    raise Denied("RECENT_LOGIN_REQUIRED", 403)
                raise Denied("NOT_FOUND", 404)
            return Access(current, action, target, grants, request_id)

        access = await resolve(auth)
        context["resource"] = access.target.id

        async def reauthorize(*, committed=False):
            current = await self.sessions.authenticate(
                session_id=auth.session.id, access_token=auth.access_token, touch=False
            )
            fresh = await resolve(
                current,
                own_deletion=committed and action == Action.REQUEST_CAPTURE_DELETION,
            )
            expected_generation = access.target.generation
            if committed and action in {
                Action.REVOKE_TEMPLATES,
                Action.REQUEST_CAPTURE_DELETION,
            }:
                expected_generation += 1
            if (
                fresh.target.generation != expected_generation
                or fresh.target.id != access.target.id
            ):
                raise Denied("RESOURCE_CHANGED", 409)
            return fresh

        payload = {"params": params, "query": query}
        for field in ("offset", "limit"):
            if field in query and (
                not DIGITS.fullmatch(query[field])
                or int(query[field]) > (100 if field == "limit" else 100000)
            ):
                raise MalformedRequest()
        raw = await self.read_body(request)
        media = request.headers.get("content-type", "").split(";", 1)[0]
        if action in SCAN_ACTIONS:
            key = request.headers.get("idempotency-key", "")
            if not IDEMPOTENCY_KEY.fullmatch(key):
                raise Denied("IDEMPOTENCY_KEY_REQUIRED", 400)
            payload["idempotency_key"] = key
            payload["scan"], payload["scan_bytes"] = self.scan(
                raw, media, params["id"], request.headers.get("x-user-id")
            )
            payload["scan_digest"] = hashlib.sha256(payload["scan_bytes"]).hexdigest()
            payload["precheck"] = self.precheck(request)
        else:
            if request.headers.get("x-user-id") is not None:
                raise Denied("UNTRUSTED_CONTEXT", 400)
            if raw:
                if media != "application/json":
                    raise Denied("UNSUPPORTED_MEDIA_TYPE", 415)
                with parsing():
                    payload["body"] = json.loads(raw, object_pairs_hook=unique_pairs)
                if not isinstance(payload["body"], dict) or set(payload["body"]) - {
                    "text_version"
                }:
                    raise MalformedRequest()
        # Nothing runs unless the audit row was written.
        await self.audit(context, request_id, "authorized")
        if not self.engine and route.engine:
            # Cap concurrent scans here, before reserving a recording or calling
            # the engine. The engine has its own queue limit as well.
            async with (
                self.limits.scans.hold()
                if action in SCAN_ACTIONS
                else contextlib.nullcontext()
            ):
                return await self.proxy(
                    request, request_id, context, access, auth, payload, raw, media,
                    reauthorize,
                )  # fmt: skip
        result = await self.operations.execute(access, payload, reauthorize)
        # Re-authorize before responding, in case an operation skipped its own check.
        changed = (
            isinstance(result, dict)
            and result.get("generation") == access.target.generation + 1
        )
        await reauthorize(committed=changed)
        await self.audit(context, request_id, "completed")
        if isinstance(result, FrameBody):
            return Response(result.content, media_type=result.media_type)
        return JSONResponse(result)

    async def proxy(
        self, request, request_id, context, access, auth, payload, raw, media,
        reauthorize,
    ):  # fmt: skip
        action = access.action
        recorder = (
            getattr(self.operations, "recording", None)
            if action in SCAN_ACTIONS
            else None
        )
        ticket = await recorder.begin(access, payload) if recorder else None
        response = await self.forward(request, request_id, auth, raw, media)
        if recorder:
            decision = json.loads(response.body)
            recording = await recorder.finish(
                access, payload, ticket, decision, reauthorize
            )
            response = JSONResponse(
                {**decision, "recording": recording},
                status_code=response.status_code,
            )
        changed = (
            response.status_code == 200
            and json.loads(response.body).get("generation")
            == access.target.generation + 1
        )
        await reauthorize(committed=changed)
        await self.audit(
            context,
            request_id,
            "completed" if response.status_code == 200 else "downstream_denied",
        )
        return response

    @staticmethod
    def precheck(request):
        """The page's pre-check header if short and printable. Used for tracing only."""
        value = request.headers.get(PRECHECK_HEADER)
        if value is None or len(value) > PRECHECK_MAX or not value.isprintable():
            return None
        return value

    @staticmethod
    def scan(raw, media, subject, selector):
        if selector is not None and selector != subject:
            raise Denied("NOT_FOUND", 404)
        if media == "application/json":
            with parsing():
                body = json.loads(raw, object_pairs_hook=unique_pairs)
            if not isinstance(body, dict) or set(body) - {
                "user_id",
                "subject_id",
                "facescan",
            }:
                raise MalformedRequest()
            if any(body[k] != subject for k in ("user_id", "subject_id") if k in body):
                raise Denied("NOT_FOUND", 404)
            if not isinstance(body.get("facescan"), str):
                raise MalformedRequest()
            with parsing():
                raw = base64.b64decode(body["facescan"], validate=True)
        elif media != "application/msgpack":
            raise Denied("UNSUPPORTED_MEDIA_TYPE", 415)
        if len(raw) > 350 * 1024:
            raise Denied("PAYLOAD_TOO_LARGE", 413)
        with parsing():
            scan = msgpack.unpackb(
                raw, raw=False, strict_map_key=True, object_pairs_hook=unique_pairs
            )
        if not isinstance(scan, dict):
            raise MalformedRequest()
        if any(scan[k] != subject for k in ("user_id", "subject_id") if k in scan):
            raise Denied("NOT_FOUND", 404)
        return scan, raw

    async def engine_reachable(self):
        config = self.sessions.provider.config
        try:
            response = await self.engine_http.open().get(
                config.engine_origin + "/health", timeout=2.0
            )
        except httpx.HTTPError as exc:
            raise Unavailable() from exc
        if response.status_code != 200:
            raise Unavailable()

    async def forward(self, request, request_id, auth, raw, media):
        config = self.sessions.provider.config
        headers = {
            "Authorization": "Bearer " + auth.access_token,
            "X-Engine-Key": config.engine_key,
            "X-Facetech-Session": auth.session.id,
            "X-Request-Id": request_id,
        }
        if media:
            headers["Content-Type"] = media
        if request.headers.get("idempotency-key"):
            headers["Idempotency-Key"] = request.headers["idempotency-key"]
        if (precheck := self.precheck(request)) is not None:
            headers[PRECHECK_HEADER] = precheck
        started, outcome = time.perf_counter(), "unavailable"
        try:
            response = await self.engine_http.open().request(
                request.method,
                config.engine_origin + request.url.path,
                params=list(request.query_params.multi_items()),
                content=raw,
                headers=headers,
                timeout=ENGINE_TIMEOUT_S,
            )
            outcome = str(response.status_code)
            if response.status_code not in {
                200,
                400,
                401,
                403,
                404,
                409,
                413,
                415,
                422,
                429,
                500,
                503,
            }:
                raise Unavailable()
            result = response.json()
            if not isinstance(result, dict):
                raise Unavailable()
            # Rebuild the engine's reply from allowlisted fields, in case an
            # engine of another version sends more than this gateway expects.
            if response.status_code != 200:
                result = public_error(
                    result.get("error"), result.get("hint"), result.get("request_id")
                )
            elif "decision" in result:
                result = {**result, "decision": public_decision(result["decision"])}
            forwarded = JSONResponse(result, status_code=response.status_code)
            # Pass through the engine's Retry-After if it is a plain number.
            if response.status_code in {429, 503} and "retry-after" in response.headers:
                advice = response.headers["retry-after"]
                if DIGITS.fullmatch(advice):
                    forwarded.headers["Retry-After"] = advice
            return forwarded
        except (httpx.HTTPError, ValueError) as exc:
            raise Unavailable() from exc
        finally:
            metrics.ENGINE_SECONDS.observe(
                time.perf_counter() - started, outcome=outcome
            )

    async def auth_route(self, action, request, query, request_id, context):
        if action in {"login", "register"}:
            if query:
                raise MalformedRequest()
            await self.audit(context, request_id, "started")
            url, browser = await self.sessions.begin(register=action == "register")
            response = RedirectResponse(url, status_code=302)
            response.set_cookie(
                LOGIN_COOKIE,
                browser,
                max_age=300,
                secure=True,
                httponly=True,
                samesite="lax",
                path="/",
            )
            return response
        if action == "callback":
            if (
                set(query) - {"state", "code", "iss", "session_state"}
                or query.get("iss", self.sessions.provider.config.issuer)
                != self.sessions.provider.config.issuer
            ):
                raise Denied()
            await self.audit(context, request_id, "started")
            cookie, session = await self.sessions.callback(
                query.get("state"),
                request.cookies.get(LOGIN_COOKIE),
                query.get("code"),
                request.cookies.get(COOKIE),
            )
            context["actor"] = session.actor_id
            await self.audit(context, request_id, "completed")
            response = RedirectResponse("/auth/session", status_code=303)
            response.set_cookie(
                COOKIE,
                cookie,
                max_age=ABSOLUTE_SECONDS,
                secure=True,
                httponly=True,
                samesite="lax",
                path="/",
            )
            response.delete_cookie(
                LOGIN_COOKIE, secure=True, httponly=True, samesite="lax", path="/"
            )
            return response
        if query:
            raise MalformedRequest()
        if action == "logout":
            self.origin(request)
            # Logout must work after the provider token has expired, so it checks
            # the local session cookie and CSRF token rather than the provider.
            local = await self.sessions.repo.session_by_cookie(
                digest(request.cookies.get(COOKIE, ""))
            )
            if local is None:
                raise Denied()
            self.sessions.csrf(local, request.headers.get("x-csrf-token"))
            context["actor"] = local.actor_id
            await self.audit(context, request_id, "started")
            delivered = await self.sessions.logout(
                request.cookies.get(COOKIE), request.headers.get("x-csrf-token")
            )
            await self.audit(context, request_id, "completed")
            response = JSONResponse(
                {"logged_out": True, "provider_logout_pending": not delivered}
            )
            response.delete_cookie(
                COOKIE, secure=True, httponly=True, samesite="lax", path="/"
            )
            return response
        if (
            request.headers.get("content-type", "").split(";", 1)[0]
            != "application/x-www-form-urlencoded"
        ):
            raise Denied("UNSUPPORTED_MEDIA_TYPE", 415)
        raw = await self.read_body(request, 20000)
        with parsing():
            body = unique_pairs(parse_qsl(raw.decode(), keep_blank_values=True))
        if set(body) != {"logout_token"}:
            raise MalformedRequest()
        await self.audit(context, request_id, "started")
        await self.sessions.backchannel(body["logout_token"])
        await self.audit(context, request_id, "completed")
        return JSONResponse({"logged_out": True})


def create_gateway(
    sessions: Sessions,
    *,
    operations=None,
    engine_transport=None,
    engine_tls_context=None,
    limits=None,
):
    return HardenedApp(
        sessions,
        engine=False,
        operations=operations,
        engine_transport=engine_transport,
        engine_tls_context=engine_tls_context,
        limits=limits,
    )


def create_engine(sessions: Sessions, *, operations=None, limits=None):
    return HardenedApp(sessions, engine=True, operations=operations, limits=limits)
