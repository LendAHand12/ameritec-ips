"""Authorized face operations.

Each scan is one durable operation. The idempotency claim and nonce spend commit
before analysis, which runs outside any transaction. A second transaction then
rechecks the actor, session, subject, consent and capacity before storing the
result.
"""

import base64
import contextlib
import hashlib
import json
import logging
import secrets
from dataclasses import dataclass, field
from typing import Protocol

import sqlalchemy as sa
from sqlalchemy.dialects.postgresql import insert

from . import schema as s
from .contracts import Audit, Denied, Unavailable, public_decision
from .encryption import DataCipher
from .lifecycle import revoke_templates, schedule, withdraw
from .policy import RECENT_VERIFY_SECONDS, Action
from .postgres import resource_filter, row
from .privacy import VERSIONS
from .provision import MAX_SUBJECTS

MAX_TEMPLATES = 5
OPERATION_TTL = 86400
# A capture takes about 15 s plus time to read the cue and frame the face. At 30 s,
# participants who hesitated for 10 s ran out of time.
CHALLENGE_TTL_MS = 60_000
# Nonce TTL plus the 16 s engine call plus some margin. A worker lost for longer
# leaves the operation interrupted and the participant captures again.
PROCESSING_LEASE = 120
KEY_VERSION = "v1"

# Five refused scans of one subject within the window (PAD, replay and no-match all
# refuse as LIVENESS_FAIL) lock the subject out with 429 before the nonce is spent.
# Scans still processing inside their lease count as failures until they finish, so
# a burst of parallel scans cannot all get past the count.
LOCKOUT_FAILURES = 5
LOCKOUT_WINDOW = 900  # seconds
LOCKOUT_CODES = ("LIVENESS_FAIL", "CHALLENGE_FAIL")
SOFT_LOCKOUT_FAILURES = 15
SOFT_LOCKOUT_CODES = ("LOW_QUALITY",)

# A scan is a replay when REPLAY_MIN_FRAMES of its frame hashes are within
# REPLAY_MAX_DISTANCE bits of the hash at the same position (give or take
# REPLAY_SHIFT) in one recent scan of the same tenant. The match is order-aligned
# and strict on purpose. A resent recording repeats the whole sequence almost bit
# for bit, while the same person verifying again still differs in timing and pose.
# These values are uncalibrated; loosen them only with field data.
REPLAY_WINDOW = 7 * 86400
REPLAY_SCAN_LIMIT = 1000
REPLAY_MAX_DISTANCE = 3
REPLAY_MIN_FRAMES = 9
REPLAY_SHIFT = 1
# A no-match looks the same to the client as a liveness or PAD refusal. Answering
# 200 with match=false would reveal that PAD passed, and would escape the lockout.
NO_MATCH = ("LIVENESS_FAIL", 422, "try_again")
# Refusals made here (no-match, replay) log to the engine's decision trace.
decisions = logging.getLogger("facetech.decision")


@dataclass(frozen=True)
class Analysis:
    """`result` is safe to return to the client. `reason` is internal detail and
    is stored only on the operation row."""

    accepted: bool
    result: dict
    template: bytes | None = field(default=None, repr=False)
    error: str | None = None
    status: int = 200
    reason: str | None = None
    frame_hashes: tuple = field(default=(), repr=False)


def signed64(value):
    """A 64-bit perceptual hash as a PostgreSQL BIGINT."""
    value = int(value) & 0xFFFFFFFFFFFFFFFF
    return value - (1 << 64) if value >= 1 << 63 else value


def replays(hashes, stored):
    """Whether `hashes` repeat a stored scan. A None hash (no face) matches nothing."""

    def near(i, h):
        return h is not None and any(
            stored[j] is not None
            and ((h ^ stored[j]) & 0xFFFFFFFFFFFFFFFF).bit_count() <= REPLAY_MAX_DISTANCE
            for j in range(max(0, i - REPLAY_SHIFT), min(len(stored), i + REPLAY_SHIFT + 1))
        )

    return sum(1 for i, h in enumerate(hashes) if near(i, h)) >= REPLAY_MIN_FRAMES


def refusal(access, operation_id, code, status, hint, reason):
    """Log and return a refusal made outside the engine (no-match or replay)."""
    decisions.info(
        json.dumps(
            {
                "request_id": access.request_id,
                "operation_id": operation_id,
                "error": {"code": code, "reason": reason},
                "status": status,
            },
            separators=(",", ":"),
            sort_keys=True,
        )
    )
    return Analysis(
        False, {"error": code, "hint": hint}, error=code, status=status, reason=reason
    )


@dataclass(frozen=True)
class FrameBody:
    content: bytes = field(repr=False)
    media_type: str = "image/jpeg"


class Analyzer(Protocol):
    format_id: str

    async def analyze(
        self,
        operation: str,
        scan: bytes,
        templates: tuple[bytes, ...],
        *,
        request_id: str,
        challenge: dict,
        precheck: str | None = None,
    ) -> Analysis:
        """Run every engine check on the raw scan. A refusal sets `error` and `status`."""
        ...

    def params_match(self, presented: dict | None, issued: dict) -> bool:
        """Whether the scan echoes the issued challenge parameters."""
        ...


class MissingAnalyzer:
    format_id = "unconfigured"

    async def analyze(
        self, operation, scan, templates, *, request_id, challenge, precheck=None
    ):
        raise Unavailable()

    def params_match(self, presented, issued):
        # No engine, no matcher: fail closed before the nonce is spent.
        raise Unavailable()


class MissingEvaluation:
    async def read(self, tenant, identity, *, subject, owner):
        raise Unavailable()


def head_sequence_parameters():
    # The engine only checks the echo for this action, so the values are drawn
    # here. The SDK's HEAD_SEQUENCE_FALLBACK mirrors the fixed ones.
    return {
        "action": "HEAD_SEQUENCE",
        "params": {
            "settle_ms": 3200,
            "switch_ms": 9000 + secrets.randbelow(3) * 200,
            "first_sign": secrets.choice((-1, 1)),
            "target": 0.18,
        },
    }


def active_templates(tenant, subject, now=None):
    return sa.and_(
        s.templates.c.tenant == tenant,
        s.templates.c.subject_id == subject,
        s.templates.c.active.is_(True),
        sa.true() if now is None else s.templates.c.expires_at > now,
    )


def spend_nonce(connection, nonce_digest, binding, now_ms, operation_id):
    """Spend a bound, unexpired nonce. Only one concurrent caller gets the row back."""
    return row(
        connection,
        s.challenges.update()
        .where(
            s.challenges.c.digest == nonce_digest,
            s.challenges.c.consumed.is_(False),
            s.challenges.c.expires_at >= now_ms,
            s.challenges.c.actor_id == binding["actor_id"],
            s.challenges.c.session_id == binding["session_id"],
            s.challenges.c.tenant == binding["tenant"],
            s.challenges.c.subject_id == binding["subject_id"],
            s.challenges.c.generation == binding["generation"],
            s.challenges.c.operation == binding["operation"],
        )
        .values(consumed=True, consumed_at=now_ms, operation_id=operation_id)
        .returning(s.challenges.c.parameters, s.challenges.c.issued_at),
    )


class PostgresOperations:
    def __init__(
        self,
        repository,
        cipher: DataCipher,
        *,
        analyzer=None,
        evaluation=None,
        recording=None,
        template_ttl=None,
    ):
        self.repo, self.cipher = repository, cipher
        self.recording = recording
        # Template lifetime in seconds from enrolment; the worker purges expired ones.
        self.template_ttl = template_ttl
        self.analyzer = analyzer if analyzer is not None else MissingAnalyzer()
        self.evaluation = evaluation if evaluation is not None else MissingEvaluation()

    def challenge_parameters(self):
        """The analyzer's own challenge draw, or None to use HEAD_SEQUENCE."""
        draw = getattr(self.analyzer, "challenge_parameters", None)
        return draw() if draw is not None else None

    def audit(self, connection, access, outcome="committed"):
        self.repo.append_audit(
            connection,
            Audit(
                access.request_id,
                access.auth.principal.actor_id,
                access.action,
                access.target.id,
                outcome,
                int(self.repo.clock()),
            ),
        )

    @staticmethod
    def kind(action):
        if action == Action.READ_RECEIPT:
            return "receipt"
        if action in {Action.LIST_CAPTURES, Action.READ_AGGREGATES}:
            return "round"
        if action in {
            Action.READ_CAPTURE,
            Action.READ_DIAGNOSTICS,
            Action.READ_FRAME,
            Action.REQUEST_CAPTURE_DELETION,
        }:
            return "capture"
        return "subject"

    def consent(self, connection, access):
        value = row(
            connection,
            sa.select(s.consents).where(
                s.consents.c.tenant == access.auth.principal.tenant_id,
                s.consents.c.subject_id == access.target.id,
                s.consents.c.scope == "template_authentication",
            ),
        )
        if (
            not value
            or not value["granted"]
            or value["actor_id"] != access.auth.principal.actor_id
            or value["text_version"] != "template-authentication-v1"
        ):
            raise Denied("CONSENT_REQUIRED", 403)
        return value["revision"]

    def template_capacity(self, connection, tenant, subject, active, *, lock):
        """Refuse past MAX_TEMPLATES per subject or MAX_SUBJECTS enrolled per tenant."""
        if active >= MAX_TEMPLATES:
            raise Denied("CAPACITY_EXCEEDED", 409)
        if active == 0:
            if lock:
                self.repo.tenant_lock(connection, tenant)
            # A count per first enrolment is cheap enough at current volumes.
            enrolled = connection.execute(
                sa.select(sa.func.count(sa.distinct(s.templates.c.subject_id))).where(
                    s.templates.c.tenant == tenant, s.templates.c.active.is_(True)
                )
            ).scalar_one()
            if enrolled >= MAX_SUBJECTS:
                raise Denied("CAPACITY_EXCEEDED", 409)

    @staticmethod
    def require_verify(connection, access, subject, active, now):
        """Adding a second template needs a recent face verify in this session."""
        if not active:
            return
        verified_at = connection.execute(
            sa.select(s.face_verifications.c.verified_at).where(
                s.face_verifications.c.session_id == access.auth.session.id,
                s.face_verifications.c.tenant == access.auth.principal.tenant_id,
                s.face_verifications.c.subject_id == subject,
            )
        ).scalar_one_or_none()
        if verified_at is None or verified_at <= now - RECENT_VERIFY_SECONDS:
            raise Denied("VERIFY_REQUIRED", 403)

    @staticmethod
    def active_count(connection, tenant, subject, now):
        return connection.execute(
            sa.select(sa.func.count())
            .select_from(s.templates)
            .where(active_templates(tenant, subject, now))
        ).scalar_one()

    @staticmethod
    def lockout(connection, tenant, subject, now):
        """Refuse with 429 while the subject has too many recent failures.

        `guard` has already locked the subject row, so claims for one subject are
        serialized and each sees the previous claim's operation row.
        """
        inflight = list(
            connection.execute(
                sa.select(s.operations.c.created_at)
                .where(
                    s.operations.c.tenant == tenant,
                    s.operations.c.subject_id == subject,
                    s.operations.c.state == "processing",
                    s.operations.c.created_at > now - PROCESSING_LEASE,
                )
                .order_by(s.operations.c.created_at)
                .limit(LOCKOUT_FAILURES)
            ).scalars()
        )
        def refused(codes, limit):
            return list(
                connection.execute(
                    sa.select(s.operations.c.created_at)
                    .where(
                        s.operations.c.tenant == tenant,
                        s.operations.c.subject_id == subject,
                        s.operations.c.created_at > now - LOCKOUT_WINDOW,
                        s.operations.c.state == "completed",
                        s.operations.c.result["error"].astext.in_(codes),
                    )
                    .order_by(s.operations.c.created_at.desc())
                    .limit(limit)
                ).scalars()
            )

        recent = refused(LOCKOUT_CODES, LOCKOUT_FAILURES)
        if len(recent) >= LOCKOUT_FAILURES:
            raise Denied(
                "TOO_MANY_ATTEMPTS",
                429,
                retry_after=max(1, recent[-1] + LOCKOUT_WINDOW - now),
            )
        retryable = refused(SOFT_LOCKOUT_CODES, SOFT_LOCKOUT_FAILURES)
        if len(retryable) >= SOFT_LOCKOUT_FAILURES:
            raise Denied(
                "TOO_MANY_ATTEMPTS",
                429,
                retry_after=max(1, retryable[-1] + LOCKOUT_WINDOW - now),
            )
        if len(recent) + len(inflight) >= LOCKOUT_FAILURES:
            # Retry once the oldest in-flight scan's lease has run out.
            raise Denied(
                "TOO_MANY_ATTEMPTS",
                429,
                retry_after=max(1, inflight[0] + PROCESSING_LEASE - now),
            )

    @staticmethod
    def recent_fingerprints(connection, tenant, now, *columns):
        return connection.execute(
            sa.select(*columns)
            .where(
                s.scan_fingerprints.c.tenant == tenant,
                s.scan_fingerprints.c.created_at > now - REPLAY_WINDOW,
            )
            .order_by(
                s.scan_fingerprints.c.created_at.desc(),
                s.scan_fingerprints.c.operation_id.desc(),
            )
            .limit(REPLAY_SCAN_LIMIT)
        )

    def replay_snapshot(self, connection, tenant, hashes):
        """Unlocked pass: ids of the recent scans read, and of those this one repeats."""
        fingerprint = s.scan_fingerprints.c
        read, matched = set(), set()
        for identity, previous in self.recent_fingerprints(
            connection, tenant, int(self.repo.clock()), fingerprint.operation_id,
            fingerprint.hashes,
        ):  # fmt: skip
            read.add(identity)
            if replays(hashes, previous or ()):
                matched.add(identity)
        return read, matched

    def fingerprint(self, connection, tenant, subject, operation_id, hashes):
        """Check this scan against recent ones, then store it.

        Under the lock only scans committed since the unlocked snapshot are
        compared, which gives the same answer as comparing everything there.
        """
        read, matched = self.replay_snapshot(connection, tenant, hashes)
        digest = hashlib.sha256(f"replay\0{tenant}".encode()).digest()
        connection.execute(
            sa.text("SELECT pg_advisory_xact_lock(:key)"),
            {"key": int.from_bytes(digest[:8], "big", signed=True)},
        )
        now = int(self.repo.clock())
        fingerprint = s.scan_fingerprints.c
        recent = set(
            self.recent_fingerprints(
                connection, tenant, now, fingerprint.operation_id
            ).scalars()
        )
        seen = bool(recent & matched)
        if not seen and recent - read:
            seen = any(
                replays(hashes, previous or ())
                for previous in connection.execute(
                    sa.select(fingerprint.hashes).where(
                        fingerprint.tenant == tenant,
                        fingerprint.operation_id.in_(recent - read),
                    )
                ).scalars()
            )
        connection.execute(
            s.scan_fingerprints.insert().values(
                tenant=tenant,
                subject_id=subject,
                operation_id=operation_id,
                created_at=now,
                hashes=list(hashes),
            )
        )
        return seen

    async def execute(self, access, payload, reauthorize):
        action = access.action
        if action in {
            Action.ENROLL,
            Action.ADD_TEMPLATE,
            Action.VERIFY,
            Action.LIVENESS,
        }:
            return await self.scan(access, payload, reauthorize)
        # Stored captures come through the evaluation port, and only after the
        # guard has authorized the read. Nothing biometric is decoded before that.
        evaluation = None
        if action in {
            Action.READ_RECEIPT,
            Action.READ_CAPTURE,
            Action.READ_DIAGNOSTICS,
            Action.READ_FRAME,
        }:

            def reference(connection):
                self.repo.guard(connection, access, self.kind(action))
                # The record is sealed to its subject and owner, so a data_ref
                # pointing at someone else's recording fails to decrypt.
                return row(
                    connection,
                    sa.select(
                        s.resources.c.data_ref,
                        s.resources.c.owner_actor_id,
                        s.recordings.c.subject_id,
                    )
                    .join(
                        s.recordings,
                        sa.and_(
                            s.recordings.c.tenant == s.resources.c.tenant,
                            s.recordings.c.id == s.resources.c.data_ref,
                        ),
                        isouter=True,
                    )
                    .where(
                        resource_filter(
                            access.auth.principal.tenant_id,
                            self.kind(action),
                            access.target.id,
                        )
                    ),
                )

            stored = await self.repo.run(reference)
            evaluation = await self.evaluation.read(
                access.auth.principal.tenant_id,
                stored["data_ref"],
                subject=stored["subject_id"],
                owner=stored["owner_actor_id"],
            )
        fresh = await reauthorize()

        def operation(connection):
            target = self.repo.guard(connection, fresh, self.kind(action))
            tenant, subject = fresh.auth.principal.tenant_id, target.id
            actor_id = fresh.auth.principal.actor_id
            now = int(self.repo.clock())
            if action.startswith("challenge."):
                if action == Action.CHALLENGE_ENROLL:
                    active = self.active_count(connection, tenant, subject, now)
                    self.require_verify(connection, fresh, subject, active, now)
                issued_ms = int(self.repo.clock() * 1000)
                nonce = secrets.token_hex(16)
                # Stored with the nonce so the scan must echo these exact values.
                parameters = self.challenge_parameters() or head_sequence_parameters()
                connection.execute(
                    s.challenges.insert().values(
                        digest=hashlib.sha256(nonce.encode()).hexdigest(),
                        actor_id=actor_id,
                        session_id=fresh.auth.session.id,
                        tenant=tenant,
                        subject_id=subject,
                        generation=target.generation,
                        operation=action.split(".")[1],
                        parameters=parameters,
                        issued_at=issued_ms,
                        expires_at=issued_ms + CHALLENGE_TTL_MS,
                        consumed=False,
                    )
                )
                result = {
                    "nonce": nonce,
                    **parameters,
                    "issued_ms": issued_ms,
                    "expires_ms": issued_ms + CHALLENGE_TTL_MS,
                }
            elif action == Action.LIST_TEMPLATES:
                rows = connection.execute(
                    sa.select(
                        s.templates.c.id,
                        s.templates.c.created_at,
                        s.templates.c.model_fingerprint,
                    )
                    .where(active_templates(tenant, subject, now))
                    .order_by(s.templates.c.id)
                ).mappings()
                result = {"templates": [dict(v) for v in rows]}
            elif action == Action.REVOKE_TEMPLATES:
                connection.execute(
                    s.resources.update()
                    .where(resource_filter(tenant, "subject", subject))
                    .values(generation=s.resources.c.generation + 1)
                )
                ids = revoke_templates(
                    connection, tenant, subject, actor_id, now,
                    error="SUBJECT_REVOKED", unexpired=True,
                )  # fmt: skip
                result = {"revoked": len(ids), "generation": target.generation + 1}
            elif action in {Action.GRANT_CONSENT, Action.WITHDRAW_CONSENT}:
                scope = payload["params"]["scope"]
                version = payload.get("body", {}).get("text_version")
                expected = VERSIONS[scope]
                if action == Action.GRANT_CONSENT and version != expected:
                    raise Denied("CONSENT_VERSION_REQUIRED", 400)
                values = {
                    "tenant": tenant,
                    "subject_id": subject,
                    "scope": scope,
                    "actor_id": actor_id,
                    "text_version": expected,
                    "granted": action == Action.GRANT_CONSENT,
                    "revision": 1,
                    "at": now,
                }
                statement = (
                    insert(s.consents)
                    .values(**values)
                    .on_conflict_do_update(
                        index_elements=["tenant", "subject_id", "scope"],
                        set_={
                            k: v
                            for k, v in values.items()
                            if k not in {"tenant", "subject_id", "scope", "revision"}
                        }
                        | {"revision": s.consents.c.revision + 1},
                    )
                    .returning(s.consents.c.revision)
                )
                revision = connection.execute(statement).scalar_one()
                connection.execute(
                    s.consent_events.insert().values(
                        **{**values, "revision": revision}, authority="self"
                    )
                )
                if action == Action.WITHDRAW_CONSENT:
                    withdraw(connection, tenant, subject, actor_id, scope, now)
                result = {
                    "scope": scope,
                    "granted": values["granted"],
                    "revision": revision,
                }
            elif action in {Action.LIST_CAPTURES, Action.READ_AGGREGATES}:
                # Filter in SQL before paging so hidden rows cannot shift the offsets.
                filters = (
                    s.resources.c.tenant == tenant,
                    s.resources.c.kind == "capture",
                    s.resources.c.round_id == target.resource.round_id,
                    s.resources.c.active.is_(True),
                    s.resources.c.expires_at > now,
                )
                if action == Action.READ_AGGREGATES:
                    result = {
                        "count": connection.execute(
                            sa.select(sa.func.count())
                            .select_from(s.resources)
                            .where(*filters)
                        ).scalar_one()
                    }
                else:
                    query = payload.get("query", {})
                    rows = connection.execute(
                        sa.select(s.resources.c.id)
                        .where(*filters)
                        .order_by(s.resources.c.id)
                        .limit(int(query.get("limit", 20)))
                        .offset(int(query.get("offset", 0)))
                    ).scalars()
                    result = {"captures": [{"id": identity} for identity in rows]}
            elif action == Action.REQUEST_CAPTURE_DELETION:
                schedule(connection, tenant, "capture", target.id, actor_id, now)
                result = {
                    "deletion_requested": True,
                    "generation": target.generation + 1,
                }
            elif action == Action.READ_RECEIPT:
                # Receipts carry storage status only, for owners and reviewers alike.
                result = {"recording_status": evaluation["recording_status"]}
            elif action == Action.READ_CAPTURE:
                result = {"id": target.id, "metadata": evaluation["metadata"]}
            elif action == Action.READ_DIAGNOSTICS:
                result = {"id": target.id, "diagnostics": evaluation["diagnostics"]}
            elif action == Action.READ_FRAME:
                index = int(payload["params"]["index"])
                if index >= len(evaluation["frames"]):
                    raise Denied("NOT_FOUND", 404)
                result = FrameBody(
                    base64.b64decode(evaluation["frames"][index], validate=True)
                )
            else:
                raise Denied("NOT_FOUND", 404)
            self.audit(connection, fresh)
            return result

        return await self.repo.run(operation)

    async def scan(self, access, payload, reauthorize):
        action = access.action
        operation = (
            "enroll"
            if action in {Action.ENROLL, Action.ADD_TEMPLATE}
            else "verify"
            if action == Action.VERIFY
            else "liveness"
        )
        challenge = payload["scan"].get("challenge")
        if not isinstance(challenge, dict) or not isinstance(
            challenge.get("nonce"), str
        ):
            raise Denied("CHALLENGE_INVALID", 409)
        nonce_digest = hashlib.sha256(challenge["nonce"].encode()).hexdigest()
        key, digest = payload["idempotency_key"], payload["scan_digest"]
        # Admit before spending the nonce, so a request refused as busy can retry
        # with the same challenge.
        admit = getattr(self.analyzer, "admit", None)
        async with admit() if admit else contextlib.nullcontext():
            return await self.operate(
                access, payload, reauthorize, operation, nonce_digest, key, digest
            )

    async def operate(
        self, access, payload, reauthorize, operation, nonce_digest, key, digest
    ):
        challenge = payload["scan"]["challenge"]
        actor_id = access.auth.principal.actor_id
        tenant = access.auth.principal.tenant_id

        def claim(connection):
            target = self.repo.guard(connection, access, "subject")
            now, now_ms = int(self.repo.clock()), int(self.repo.clock() * 1000)
            revision = (
                self.consent(connection, access)
                if operation in {"enroll", "verify"}
                else None
            )
            existing = row(
                connection,
                sa.select(s.operations)
                .where(s.operations.c.actor_id == actor_id, s.operations.c.key == key)
                .with_for_update(),
            )
            if existing:
                if (
                    existing["request_digest"],
                    existing["subject_id"],
                    existing["operation"],
                ) != (digest, target.id, operation):
                    raise Denied("IDEMPOTENCY_CONFLICT", 409)
                if existing["expires_at"] <= now:
                    raise Denied("OPERATION_EXPIRED", 409)
                if existing["state"] == "processing":
                    if existing["created_at"] + PROCESSING_LEASE > now:
                        raise Denied("OPERATION_IN_PROGRESS", 409)
                    connection.execute(
                        s.operations.update()
                        .where(s.operations.c.id == existing["id"])
                        .values(
                            state="failed",
                            status=409,
                            result={"error": "OPERATION_INTERRUPTED"},
                        )
                    )
                    self.audit(connection, access, "interrupted")
                    raise Denied("OPERATION_INTERRUPTED", 409)
                self.audit(connection, access, "replayed")
                return "replay", existing
            # Checked before the operation row exists, so a locked-out attempt keeps
            # its challenge and does not add to the count.
            self.lockout(connection, tenant, target.id, now)
            templates = (
                [
                    dict(v)
                    for v in connection.execute(
                        sa.select(s.templates).where(
                            active_templates(tenant, target.id, int(self.repo.clock()))
                        )
                    ).mappings()
                ]
                if operation != "liveness"
                else []
            )
            if any(
                t["model_fingerprint"] != self.analyzer.format_id for t in templates
            ):
                raise Denied("MODEL_VERSION_MISMATCH", 409)
            # Refused before the nonce spend, in the same order as the engine, so
            # the challenge is not burned on a subject with nothing to match.
            if operation == "verify" and not templates:
                raise Denied("USER_NOT_FOUND", 404)
            if operation == "enroll":
                self.require_verify(connection, access, target.id, len(templates), now)
                self.template_capacity(
                    connection, tenant, target.id, len(templates), lock=False
                )
            operation_id = secrets.token_hex(16)
            # A double submit that raced past the lookup above blocks on the unique
            # (actor_id, key) index and then inserts nothing. It gets the same 409 a
            # retry during processing gets, not a 503 from a unique violation, and
            # this transaction rolls back with the nonce unspent.
            inserted = connection.execute(
                insert(s.operations)
                .values(
                    id=operation_id,
                    tenant=tenant,
                    actor_id=actor_id,
                    subject_id=target.id,
                    key=key,
                    operation=operation,
                    request_digest=digest,
                    state="processing",
                    created_at=now,
                    expires_at=now + OPERATION_TTL,
                )
                .on_conflict_do_nothing(index_elements=["actor_id", "key"])
                .returning(s.operations.c.id)
            ).first()
            if inserted is None:
                raise Denied("OPERATION_IN_PROGRESS", 409)
            claimed = spend_nonce(
                connection,
                nonce_digest,
                {
                    "actor_id": actor_id,
                    "session_id": access.auth.session.id,
                    "tenant": tenant,
                    "subject_id": target.id,
                    "generation": target.generation,
                    "operation": operation,
                },
                now_ms,
                operation_id,
            )
            if (
                not claimed
                or challenge.get("action") != claimed["parameters"]["action"]
                or not self.analyzer.params_match(
                    challenge.get("params"), claimed["parameters"]["params"]
                )
            ):
                raise Denied("CHALLENGE_INVALID", 409)
            self.audit(connection, access, "nonce_claimed")
            return "claimed", {
                "operation_id": operation_id,
                "revision": revision,
                "templates": templates,
                "claimed_at": now,
                "challenge": {
                    "subject": target.id,
                    **claimed["parameters"],
                    "age_ms": now_ms - claimed["issued_at"],
                },
            }

        state, data = await self.repo.run(claim)
        if state == "replay":
            return self.replayed(data)
        try:
            raw_templates = tuple(
                self.cipher.open(
                    t["tenant"],
                    "template",
                    t["id"],
                    t["ciphertext"],
                    subject=t["subject_id"],
                    owner=t["owner_actor_id"],
                    expected_version=t["key_version"],
                )
                for t in data["templates"]
            )
            result = await self.analyzer.analyze(
                operation,
                payload["scan_bytes"],
                raw_templates,
                request_id=access.request_id,
                challenge=data["challenge"],
                precheck=payload.get("precheck"),
            )
            if type(result.accepted) is not bool or not isinstance(result.result, dict):
                raise Unavailable()
            result = await self.screen(access, tenant, data["operation_id"], result)
            if (
                operation in {"verify", "enroll"}
                and not result.accepted
                and not result.error
            ):
                result = self.no_match(access, data["operation_id"])
        except Denied as exc:
            await self.abandon(data["operation_id"], access, exc.code)
            raise
        except Exception:
            await self.abandon(
                data["operation_id"], access, "INTERNAL_ERROR", "OPERATION_INTERRUPTED"
            )
            raise
        if result.error:
            hint = result.result.get("hint")
            await self.finish(
                data["operation_id"],
                access,
                "completed",
                result.status,
                # `reason` is internal; replayed() strips it.
                {"error": result.error, "hint": hint, "reason": result.reason},
                "rejected:" + result.error,
            )
            raise Denied(result.error, result.status, result.reason, hint=hint)
        try:
            fresh = await reauthorize()
        except Denied as exc:
            await self.abandon(data["operation_id"], access, exc.code)
            raise

        def commit(connection):
            target = self.repo.guard(connection, fresh, "subject")
            if (
                data["revision"] is not None
                and self.consent(connection, fresh) != data["revision"]
            ):
                raise Denied("CONSENT_CHANGED", 409)
            if any(
                t["expires_at"] is None or t["expires_at"] <= int(self.repo.clock())
                for t in data["templates"]
            ):
                raise Denied("TEMPLATE_EXPIRED", 409)
            current = row(
                connection,
                sa.select(s.operations)
                .where(s.operations.c.id == data["operation_id"])
                .with_for_update(),
            )
            if not current or current["state"] != "processing":
                raise Denied(
                    (current["result"] or {}).get("error", "OPERATION_INTERRUPTED")
                    if current
                    else "OPERATION_INTERRUPTED",
                    409,
                )
            response = {
                "operation": operation,
                "operation_id": data["operation_id"],
                "accepted": result.accepted,
                "decision": public_decision(result.result),
            }
            if operation == "enroll" and result.accepted:
                if not isinstance(result.template, bytes) or not result.template:
                    raise Unavailable()
                if self.template_ttl is None:
                    raise Denied("ROUND_UNCONFIGURED", 503)
                created_at = int(self.repo.clock())
                active = self.active_count(connection, tenant, target.id, created_at)
                # Another template was committed after our claim, and the engine
                # never compared this face against it.
                if active and not data["templates"]:
                    raise Denied("VERIFY_REQUIRED", 403)
                self.require_verify(
                    connection, fresh, target.id, active, data["claimed_at"]
                )
                self.template_capacity(connection, tenant, target.id, active, lock=True)
                identity = secrets.token_hex(16)
                owner = fresh.auth.principal.actor_id
                ciphertext = self.cipher.seal(
                    tenant,
                    "template",
                    identity,
                    result.template,
                    subject=target.id,
                    owner=owner,
                )
                connection.execute(
                    s.templates.insert().values(
                        id=identity,
                        tenant=tenant,
                        subject_id=target.id,
                        owner_actor_id=owner,
                        created_at=created_at,
                        active=True,
                        ciphertext=ciphertext,
                        format=self.analyzer.format_id,
                        model_fingerprint=self.analyzer.format_id,
                        key_version=self.cipher.decode(ciphertext)["key_version"],
                        expires_at=created_at + self.template_ttl,
                    )
                )
                response["template_id"] = identity
                # New-face notifications to the account are driven by this row.
                self.repo.append_audit(
                    connection,
                    Audit(
                        fresh.request_id,
                        fresh.auth.principal.actor_id,
                        "template.created",
                        identity,
                        "first" if active == 0 else "added",
                        created_at,
                    ),
                )
            if operation == "verify" and result.accepted:
                now = int(self.repo.clock())
                connection.execute(
                    insert(s.face_verifications)
                    .values(
                        session_id=fresh.auth.session.id,
                        tenant=tenant,
                        subject_id=target.id,
                        verified_at=now,
                    )
                    .on_conflict_do_update(
                        index_elements=["session_id", "tenant", "subject_id"],
                        set_={"verified_at": now},
                    )
                )
            connection.execute(
                s.operations.update()
                .where(s.operations.c.id == data["operation_id"])
                .values(state="completed", status=200, result=response)
            )
            self.audit(connection, fresh)
            return response

        try:
            return await self.repo.run(commit)
        except Denied as exc:
            if not isinstance(exc, Unavailable):
                await self.abandon(data["operation_id"], fresh, exc.code)
            raise
        except Exception:
            await self.abandon(
                data["operation_id"], fresh, "INTERNAL_ERROR", "OPERATION_INTERRUPTED"
            )
            raise

    @staticmethod
    def no_match(access, operation_id):
        """Refuse a failed match like a liveness failure, so the lockout counts it."""
        return refusal(access, operation_id, *NO_MATCH, "no_match")

    async def screen(self, access, tenant, operation_id, result):
        """Fingerprint every accepted scan with frame hashes, refusing replays as
        LIVENESS_FAIL.

        Frames without a face keep their slot as None so positions line up.
        """
        if result.error:
            return result
        hashes = tuple(None if h is None else signed64(h) for h in result.frame_hashes)
        if all(h is None for h in hashes):
            return result
        seen = await self.repo.run(
            lambda connection: self.fingerprint(
                connection, tenant, access.target.id, operation_id, hashes
            )
        )
        if not seen:
            return result
        return refusal(
            access, operation_id, "LIVENESS_FAIL", 422, "try_again", "replay"
        )

    @staticmethod
    def replayed(existing):
        """Return a saved outcome. Refusals give back their code and hint only."""
        result = existing["result"] or {}
        if existing["state"] == "failed" or "error" in result:
            raise Denied(
                result.get("error", "OPERATION_INTERRUPTED"),
                existing["status"] or 409,
                hint=result.get("hint"),
            )
        return {
            **{k: v for k, v in result.items() if k != "decision"},
            "decision": public_decision(result.get("decision")),
            "replayed": True,
        }

    async def finish(self, operation_id, access, state, status, result, outcome):
        def update(connection):
            connection.execute(
                s.operations.update()
                .where(
                    s.operations.c.id == operation_id,
                    s.operations.c.state == "processing",
                )
                .values(state=state, status=status, result=result)
            )
            self.audit(connection, access, outcome)

        await self.repo.run(update)

    async def abandon(self, operation_id, access, code, saved=None):
        """Mark the operation failed, best effort. If the store is down, the lease
        runs out instead. `saved` overrides the code a same-key retry will see."""
        with contextlib.suppress(Unavailable):
            await self.finish(
                operation_id,
                access,
                "failed",
                409,
                {"error": saved or code},
                "failed:" + code,
            )
