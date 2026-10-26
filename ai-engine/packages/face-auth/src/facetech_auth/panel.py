"""Serves the AmFatec face-check page in front of the gateway.

The gateway app is wrapped, not modified, and keeps its own CSP. This layer adds
what a browser needs:

* A fixed list of static files with a page CSP that allows the camera. The list
  includes the face guide and its MediaPipe detector. The detector is
  WebAssembly, which is why the CSP has 'wasm-unsafe-eval'. That permits
  compiling WebAssembly, not eval of script.
* ``subject_id`` in ``GET /auth/session``, so the page knows which subject to
  address. The gateway still authorizes every /v2 call against the session.
* A redirect to the page after sign-in, instead of the JSON session document.
* An ``Origin`` header on the same-origin challenge GET. Browsers leave Origin
  off same-origin GETs, which would fail the gateway's origin check. We use
  ``Sec-Fetch-Site: same-origin`` instead, which scripts cannot forge. The
  CSRF token is still checked.
* Removal of ``Forwarded`` and ``X-Forwarded-*`` headers, which the gateway
  rejects.
"""

import hashlib
import json
import re
import time
from datetime import timezone
from email.utils import formatdate, parsedate_to_datetime
from pathlib import Path
from typing import NamedTuple

import sqlalchemy as sa

from . import schema as s
from .http import SOURCE_KEY, HardenedApp
from .sessions import LOGIN_COOKIE

PAGE_HEADERS = {
    "content-security-policy": (
        "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; img-src 'self'; "
        "connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
    ),
    "permissions-policy": "camera=(self), microphone=(), geolocation=(), display-capture=()",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "cross-origin-opener-policy": "same-origin",
    "cross-origin-resource-policy": "same-origin",
    "cache-control": "no-cache",
    "strict-transport-security": "max-age=31536000; includeSubDomains",
}
TYPES = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".png": "image/png",
    ".mjs": "text/javascript; charset=utf-8",
    ".wasm": "application/wasm",
    ".tflite": "application/octet-stream",
}
PAGE_FILES = (
    "index.html", "workspace.html", "verify.css", "logo.png", "main.js", "workspace.js", "account.js",
    "camera.js", "cues.js", "flow.js", "framing.js", "head-guide.js", "outcome.js", "view.js",
    "glow.js",
)  # fmt: skip
# Served from next to the page folder (apps/shared and apps/vendor).
GUIDE_FILES = (
    "shared/face-guide.js", "shared/face-detector.js",
    "shared/messages.js",  # hint texts, used by outcome.js
    "vendor/mediapipe/vision_bundle.mjs", "vendor/mediapipe/blaze_face_short_range.tflite",
    "vendor/mediapipe/wasm/vision_wasm_internal.js", "vendor/mediapipe/wasm/vision_wasm_internal.wasm",
)  # fmt: skip
CHALLENGE = re.compile(r"/v2/subjects/[A-Za-z0-9_-]{1,128}/challenge\Z")
DROPPED = (b"forwarded", b"x-forwarded-", b"x-real-ip")


class Static(NamedTuple):
    """A static file and its cache validators.

    Everything is no-cache because the URLs are unversioned. Browsers revalidate
    and get a 304 when nothing changed.
    """

    content: bytes
    media: str
    etag: str  # strong, a hash of the bytes
    modified: int  # whole seconds, as in Last-Modified


def static_file(path):
    content = path.read_bytes()
    etag = '"' + hashlib.sha256(content).hexdigest()[:32] + '"'
    return Static(content, TYPES[path.suffix], etag, int(path.stat().st_mtime))


def static_table(page_root, sdk_bundle):
    """Load every static file at startup, keyed by URL. A missing file fails startup."""
    root = Path(page_root)
    table = {"/" + name: root / name for name in PAGE_FILES}
    table.update({"/" + name: root.parent / name for name in GUIDE_FILES})
    table["/"] = table.pop("/index.html")
    table["/workspace"] = table.pop("/workspace.html")
    table["/sdk/index.js"] = Path(sdk_bundle)
    return {url: static_file(path) for url, path in table.items()}


def not_modified(names, entry):
    """RFC 9110 13.1. If-None-Match takes precedence over If-Modified-Since."""
    tags = names.get(b"if-none-match")
    if tags is not None:
        values = {t.strip().removeprefix("W/") for t in tags.decode("latin1").split(",")}
        return "*" in values or entry.etag in values
    since = names.get(b"if-modified-since")
    if since is None:
        return False
    try:
        when = parsedate_to_datetime(since.decode("latin1"))
    except (TypeError, ValueError, IndexError, OverflowError):
        return False
    if when.tzinfo is None:
        when = when.replace(tzinfo=timezone.utc)
    return entry.modified <= when.timestamp()


class Panel:
    def __init__(
        self,
        gateway,
        *,
        repository,
        origin,
        page_root,
        sdk_bundle,
        trusted_proxies=(),
    ):
        if not origin.startswith("https://"):
            raise ValueError("HTTPS origin required")
        self.gateway, self.repo, self.origin = gateway, repository, origin
        self.static = static_table(page_root, sdk_bundle)
        self.trusted_proxies = frozenset(trusted_proxies)

    def source(self, scope):
        """The address the rate limiter counts, or None to refuse the request.

        A direct client counts as itself. Behind a trusted proxy we take the
        rightmost X-Forwarded-For entry, which the proxy added; forged entries sit
        further left. Anything else is refused rather than counted as the peer,
        which behind a proxy would lump every visitor together.
        """
        peer = (scope.get("client") or ("unknown",))[0]
        hops = [
            hop.strip()
            for name, value in scope["headers"]
            if name.lower() == b"x-forwarded-for"
            for hop in value.decode("latin1").split(",")
            if hop.strip()
        ]
        if peer in self.trusted_proxies:
            return hops[-1] if hops else None
        return None if hops else peer

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.gateway(scope, receive, send)
        source = self.source(scope)
        headers = [
            (k, v) for k, v in scope["headers"] if not k.lower().startswith(DROPPED)
        ]
        names = {k.lower(): v for k, v in headers}
        path, method = scope["path"], scope["method"]

        if method == "GET" and path in self.static:
            started = time.perf_counter()
            trusted = (
                scope.get("scheme") == "https"
                and b"https://" + names.get(b"host", b"") == self.origin.encode()
            )
            entry = self.static[path] if trusted else None
            status = await self.file(
                send, entry, entry is not None and not_modified(names, entry)
            )
            # Safe as a metric label, since only listed paths get here.
            return HardenedApp.observe(scope, path, status, started)

        if (
            method == "GET"
            and CHALLENGE.fullmatch(path)
            and b"origin" not in names
            and names.get(b"sec-fetch-site") == b"same-origin"
        ):
            headers.append((b"origin", self.origin.encode()))
        scope = {**scope, "headers": headers, SOURCE_KEY: source}

        if method == "GET" and path in {"/auth/session", "/auth/callback"}:
            return await self.rewritten(scope, receive, send, path)
        return await self.gateway(scope, receive, send)

    async def file(self, send, entry=None, fresh=False):
        """Send the file, a 304, or a 400 if the request was for another origin."""
        head = dict(PAGE_HEADERS)
        body = b""
        if entry is None:
            status = 400
        else:
            status = 304 if fresh else 200
            head["etag"] = entry.etag
            head["last-modified"] = formatdate(entry.modified, usegmt=True)
            if not fresh:
                body = entry.content
                head["content-type"] = entry.media
        if status != 304:
            head["content-length"] = str(len(body))
        await send(
            {
                "type": "http.response.start",
                "status": status,
                "headers": [(k.encode(), v.encode()) for k, v in head.items()],
            }
        )
        await send({"type": "http.response.body", "body": body})
        return status

    async def rewritten(self, scope, receive, send, path):
        start, chunks = {}, []

        async def capture(message):
            if message["type"] == "http.response.start":
                start.update(message)
            else:
                chunks.append(message.get("body", b""))

        await self.gateway(scope, receive, capture)
        body, headers = b"".join(chunks), list(start.get("headers", []))
        if path == "/auth/callback" and start.get("status") == 303:
            headers = [
                (k, b"/" if k.lower() == b"location" and v == b"/auth/session" else v)
                for k, v in headers
            ]
        elif (
            path == "/auth/callback"
            and start.get("status") == 401
            and LOGIN_COOKIE.encode() + b"=" not in dict(scope["headers"]).get(b"cookie", b"")
        ):
            # The login cookie expired after 5 minutes, usually on a slow sign-up
            # form, but the provider session is still live, so start over. The
            # new cookie means a second failure is shown rather than looping.
            start["status"], body = 302, b""
            headers = [(b"location", b"/auth/login"), (b"content-length", b"0")]
        elif path == "/auth/session" and start.get("status") == 200:
            document = json.loads(body)
            document["subject_id"] = await self.subject(
                document["tenant_id"], document["actor_id"]
            )
            body = json.dumps(document).encode()
            headers = [(k, v) for k, v in headers if k.lower() != b"content-length"]
            headers.append((b"content-length", str(len(body)).encode()))
        await send({**start, "headers": headers})
        await send({"type": "http.response.body", "body": body})

    async def subject(self, tenant, actor):
        """The actor's active subject. Reviewers and admins have none."""

        def find(connection):
            return connection.execute(
                sa.select(s.resources.c.id).where(
                    s.resources.c.tenant == tenant,
                    s.resources.c.kind == "subject",
                    s.resources.c.owner_actor_id == actor,
                    s.resources.c.active.is_(True),
                )
            ).scalar_one_or_none()

        return await self.repo.run(find)
