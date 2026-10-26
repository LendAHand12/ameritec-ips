"""Shared types, errors and the repository interface.

Repositories must keep their state in a shared durable store. There is no
in-memory implementation. Store failures raise Unavailable.
"""

import re
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import Protocol

from .policy import Principal, Resource, ReviewGrant, Role

HINTS = frozenset(
    {
        "turn_further",
        "turn_smaller",
        "hold_still",
        "more_light",
        "face_in_frame",
        "one_face_only",
        "device_camera",
        "try_again",
    }
)
CODE_PATTERN = re.compile(r"[A-Z][A-Z0-9_]{1,63}")

def public_hint(value):
    return value if isinstance(value, str) and value in HINTS else None

class Denied(Exception):
    """A refused request. `message` is for logs only; `hint` must be in HINTS."""

    def __init__(
        self,
        code="AUTHENTICATION_REQUIRED",
        status=401,
        message=None,
        retry_after=None,
        *,
        hint=None,
    ):
        self.code, self.status, self.message = code, status, message
        self.retry_after = retry_after  # seconds, sent as Retry-After
        self.hint = public_hint(hint)
        super().__init__(code)

def public_error(code, hint=None, request_id=None):
    """The complete response body of a refusal."""
    body = {
        "error": code
        if isinstance(code, str) and CODE_PATTERN.fullmatch(code)
        else "DEPENDENCY_UNAVAILABLE",
        "hint": public_hint(hint),
    }
    if isinstance(request_id, str) and re.fullmatch(r"[0-9a-f]{8,64}", request_id):
        body["request_id"] = request_id
    return body

# A pass returns only these constants, which the SDK checks. Scores stay server-side.
LIVE = {"live": True, "enforced": True}
PAD_LIVE = {"outcome": "live"}

def public_decision(decision):
    """Keep only the boolean decision fields a client may see."""
    if not isinstance(decision, dict):
        return {}
    result = {
        key: decision[key]
        for key in ("match", "live", "enrolled", "enforced")
        if type(decision.get(key)) is bool
    }
    liveness = decision.get("liveness")
    if isinstance(liveness, dict) and type(liveness.get("live")) is bool:
        result["liveness"] = {
            "live": liveness["live"],
            "enforced": liveness.get("enforced") is True,
        }
    pad = decision.get("pad")
    if isinstance(pad, dict) and pad.get("outcome") == "live":
        result["pad"] = dict(PAD_LIVE)
    return result

class Unavailable(Denied):
    def __init__(self):
        super().__init__("DEPENDENCY_UNAVAILABLE", 503)

class SchemaMismatch(Unavailable):
    """The database is at another schema revision than this build expects."""

    def __init__(self, found, expected):
        super().__init__()
        self.message = f"schema revision {found}, this build needs {expected}"

class MalformedRequest(Denied):
    """The request body or query could not be parsed."""

    def __init__(self):
        super().__init__("MALFORMED_REQUEST", 400)

@dataclass(frozen=True)
class Actor:
    id: str
    issuer: str
    sub: str
    tenant: str
    roles: frozenset[Role]
    epoch: int = 0
    active: bool = True

@dataclass(frozen=True)
class LoginAttempt:
    state_hash: str
    browser_hash: str
    nonce: str = field(repr=False)
    verifier: str = field(repr=False)
    expires_at: int

@dataclass(frozen=True)
class Session:
    id: str
    cookie_hash: str
    actor_id: str
    epoch: int
    issuer: str
    sub: str
    provider_sid: str
    authenticated_at: int
    created_at: int
    touched_at: int
    expires_at: int
    csrf_hash: str
    token_ciphertext: bytes = field(repr=False)
    token_hash: str = field(repr=False)
    active: bool = True

@dataclass(frozen=True)
class Authenticated:
    principal: Principal
    session: Session
    access_token: str = field(repr=False)
    preferred_username: str | None = None

@dataclass(frozen=True)
class Target:
    """A resource as loaded from the store, scoped to the caller's tenant."""

    id: str
    resource: Resource
    generation: int = 0
    active: bool = True

@dataclass(frozen=True)
class Access:
    auth: Authenticated
    action: str
    target: Target
    grants: tuple[ReviewGrant, ...]
    request_id: str

@dataclass(frozen=True)
class Audit:
    request_id: str
    actor_id: str | None
    action: str
    resource_id: str | None
    outcome: str
    at: int

class Repository(Protocol):
    async def put_login(self, attempt: LoginAttempt) -> None: ...

    async def consume_login(
        self, state_hash: str, browser_hash: str, now: int
    ) -> LoginAttempt | None:
        """Delete and return the attempt if unexpired and from the same browser."""
        ...

    async def actor_by_identity(self, issuer: str, sub: str) -> Actor | None: ...

    async def actor(self, actor_id: str) -> Actor | None: ...

    async def replace_session(
        self, old_cookie_hash: str | None, session: Session
    ) -> None:
        """Insert the new session and revoke the old one in one transaction."""
        ...

    async def session_by_cookie(self, cookie_hash: str) -> Session | None: ...

    async def session(self, session_id: str) -> Session | None: ...

    async def session_actor(
        self, session_id: str
    ) -> tuple[Session | None, Actor | None]: ...

    async def touch(self, session_id: str, now: int) -> None:
        """Mark a live session as used. Does not extend its absolute expiry."""
        ...

    async def rotate_token(
        self,
        session_id: str,
        token_ciphertext: bytes,
        token_hash: str,
        *,
        expected_hash: str,
    ) -> None:
        """Store a refreshed token if the session still has `expected_hash`.

        Raises Denied otherwise. The session's timestamps are left alone.
        """
        ...

    async def revoke_and_enqueue(self, session_id: str) -> None:
        """Revoke the session and queue the provider logout in one transaction."""
        ...

    async def logout_delivered(self, session_id: str) -> None: ...

    async def backchannel_revoke(
        self, issuer: str, sub: str | None, sid: str | None, jti: str, expires_at: int
    ) -> bool:
        """Record the logout token id and revoke the matching sessions.

        With both sub and sid given, a session must match both. A repeated
        token returns False and changes nothing.
        """
        ...

    async def target(self, tenant: str, kind: str, selector: str) -> Target | None:
        """Resource metadata within the tenant. Never capture bytes."""
        ...

    async def grants(self, actor_id: str) -> tuple[ReviewGrant, ...]: ...

    async def target_grants(
        self, tenant: str, kind: str, selector: str, actor_id: str
    ) -> tuple[Target | None, tuple[ReviewGrant, ...]]:
        ...

    async def audit(self, event: Audit) -> None:
        """Append an audit row, raising Unavailable if it cannot be stored."""
        ...

class Operations(Protocol):
    async def execute(
        self,
        access: Access,
        payload: dict,
        reauthorize: Callable[[], Awaitable[Access]],
    ) -> dict:
        """Run an authorized action.

        Implementations call `reauthorize` before committing or returning data,
        and recheck the session, actor epoch, subject generation and grants in
        the same transaction that writes the result and audit row. Listings
        filter by tenant and round before paging.
        """
        ...

class UnconfiguredOperations:
    async def execute(self, access, payload, reauthorize):
        raise Unavailable()
