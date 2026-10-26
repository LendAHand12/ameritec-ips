"""PostgreSQL repository. Each state change is one short transaction.

Lock order is actor, session, resource, then grant or operation rows. Every
change to an actor's authority, logout included, takes the actor lock first.
Provider calls and analysis run outside transactions. SQL parameters are not
logged.
"""

import asyncio
import hashlib
import secrets
import time
from dataclasses import asdict
from pathlib import Path

import sqlalchemy as sa
from alembic import command
from alembic.config import Config as AlembicConfig
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.exc import SQLAlchemyError

from . import schema as s
from .contracts import (
    Actor,
    Audit,
    Denied,
    LoginAttempt,
    SchemaMismatch,
    Session,
    Target,
    Unavailable,
)
from .policy import Principal, Resource, ReviewGrant, Role, Scope, authorize
from .sessions import ABSOLUTE_SECONDS, IDLE_SECONDS


def row(connection, statement):
    return connection.execute(statement).mappings().first()


def actor_record(value):
    return (
        Actor(**{**dict(value), "roles": frozenset(Role(v) for v in value["roles"])})
        if value
        else None
    )


def session_record(value):
    return Session(**dict(value)) if value else None


def target_record(value):
    if not value:
        return None
    return Target(
        value["id"],
        Resource(value["tenant"], value["owner_actor_id"], value["round_id"]),
        value["generation"],
        value["active"],
    )


def grant_record(value):
    return ReviewGrant(
        **{k: v for k, v in value.items() if k not in {"id", "scopes"}},
        scopes=frozenset(Scope(v) for v in value["scopes"]),
    )


SCHEMA_REVISION = "0008_housekeeping_indexes"


BOUNDS = "-c lock_timeout=3s -c statement_timeout=8s"


def unbounded(connection):
    """Lift the service timeouts for migrations, which may wait on locks."""
    connection.execute(sa.text("SET LOCAL lock_timeout = 0"))
    connection.execute(sa.text("SET LOCAL statement_timeout = 0"))


def resource_filter(tenant, kind, selector):
    return sa.and_(
        s.resources.c.tenant == tenant,
        s.resources.c.kind == kind,
        s.resources.c.id == selector,
    )


class PostgresRepository:
    def __init__(self, database_url, *, clock=time.time):
        url = sa.engine.make_url(database_url)
        if url.drivername != "postgresql+psycopg":
            raise ValueError("PostgreSQL + psycopg required; no SQLite fallback")
        self.clock = clock
        self.engine = sa.create_engine(
            url,
            echo=False,
            hide_parameters=True,
            pool_pre_ping=True,
            pool_size=5,
            max_overflow=5,
            pool_timeout=5,
            # Set per connection rather than per transaction to save two round trips.
            connect_args={"connect_timeout": 5, "options": BOUNDS},
        )

    def dispose(self):
        self.engine.dispose()

    def transaction(self, operation):
        try:
            with self.engine.begin() as connection:
                return operation(connection)
        except SQLAlchemyError as exc:
            raise Unavailable() from exc

    async def run(self, operation):
        return await asyncio.to_thread(self.transaction, operation)

    async def ready(self, expected=SCHEMA_REVISION):
        """Raise SchemaMismatch unless the database is at the expected revision."""

        def check(connection):
            revision = connection.execute(
                sa.text("SELECT version_num FROM alembic_version")
            ).scalar_one_or_none()
            if revision != expected:
                raise SchemaMismatch(revision, expected)
            return True

        return await self.run(check)

    def actor_lock(self, connection, actor_id):
        actor = actor_record(
            row(
                connection,
                sa.select(s.actors).where(s.actors.c.id == actor_id).with_for_update(),
            )
        )
        if actor is None:
            raise Denied()
        return actor

    @staticmethod
    def identity_locks(connection, issuer, sub, sid):
        # Covers a logout racing the first local session, including a sid-only
        # logout where the sessions table cannot lead to an actor yet.
        for kind, value in (("sub", sub), ("sid", sid)):
            if value:
                digest = hashlib.sha256(f"{issuer}\0{kind}\0{value}".encode()).digest()
                key = int.from_bytes(digest[:8], "big", signed=True)
                connection.execute(
                    sa.text("SELECT pg_advisory_xact_lock(:key)"), {"key": key}
                )

    @staticmethod
    def tenant_lock(connection, tenant):
        """Capacity lock, taken after the actor, session and subject row locks."""
        digest = hashlib.sha256(f"tenant\0{tenant}".encode()).digest()
        key = int.from_bytes(digest[:8], "big", signed=True)
        connection.execute(sa.text("SELECT pg_advisory_xact_lock(:key)"), {"key": key})

    @staticmethod
    def append_audit(connection, event):
        connection.execute(
            s.audit.insert().values(id=secrets.token_hex(16), **asdict(event))
        )

    async def audit(self, event):
        await self.run(lambda connection: self.append_audit(connection, event))

    async def put_login(self, attempt):
        await self.run(
            lambda connection: connection.execute(
                s.logins.insert().values(**asdict(attempt))
            )
        )

    async def consume_login(self, state_hash, browser_hash, now):
        def consume(connection):
            value = row(
                connection,
                s.logins.delete()
                .where(
                    s.logins.c.state_hash == state_hash,
                    s.logins.c.browser_hash == browser_hash,
                    s.logins.c.expires_at > now,
                )
                .returning(*s.logins.c),
            )
            return LoginAttempt(**value) if value else None

        return await self.run(consume)

    async def actor_by_identity(self, issuer, sub):
        return await self.run(
            lambda connection: actor_record(
                row(
                    connection,
                    sa.select(s.actors).where(
                        s.actors.c.issuer == issuer, s.actors.c.sub == sub
                    ),
                )
            )
        )

    async def actor(self, actor_id):
        return await self.run(
            lambda connection: actor_record(
                row(connection, sa.select(s.actors).where(s.actors.c.id == actor_id))
            )
        )

    async def replace_session(self, old_cookie_hash, session):
        def replace(connection):
            self.identity_locks(
                connection, session.issuer, session.sub, session.provider_sid
            )
            # Lock both actors in id order so cross-account rotations cannot deadlock.
            old = (
                row(
                    connection,
                    sa.select(s.sessions).where(
                        s.sessions.c.cookie_hash == old_cookie_hash
                    ),
                )
                if old_cookie_hash
                else None
            )
            actors = {session.actor_id}
            if old:
                actors.add(old["actor_id"])
            locked = {key: self.actor_lock(connection, key) for key in sorted(actors)}
            actor = locked[session.actor_id]
            if (
                not actor.active
                or actor.epoch != session.epoch
                or (actor.issuer, actor.sub) != (session.issuer, session.sub)
            ):
                raise Denied()
            now = int(self.clock())
            revoked = row(
                connection,
                sa.select(s.revocations).where(
                    s.revocations.c.issuer == session.issuer,
                    s.revocations.c.expires_at > now,
                    sa.or_(
                        s.revocations.c.sub.is_(None),
                        s.revocations.c.sub == session.sub,
                    ),
                    sa.or_(
                        s.revocations.c.sid.is_(None),
                        s.revocations.c.sid == session.provider_sid,
                    ),
                ),
            )
            if revoked:
                raise Denied()
            if old:
                connection.execute(
                    s.sessions.update()
                    .where(s.sessions.c.id == old["id"])
                    .values(active=False)
                )
            connection.execute(s.sessions.insert().values(**asdict(session)))
            self.append_audit(
                connection,
                Audit(
                    secrets.token_hex(16),
                    actor.id,
                    "session.rotate",
                    session.id,
                    "committed",
                    now,
                ),
            )

        await self.run(replace)

    async def session_by_cookie(self, cookie_hash):
        return await self.run(
            lambda connection: session_record(
                row(
                    connection,
                    sa.select(s.sessions).where(
                        s.sessions.c.cookie_hash == cookie_hash
                    ),
                )
            )
        )

    async def session(self, session_id):
        return await self.run(
            lambda connection: session_record(
                row(
                    connection,
                    sa.select(s.sessions).where(s.sessions.c.id == session_id),
                )
            )
        )

    async def session_actor(self, session_id):
        def read(connection):
            session = session_record(
                row(
                    connection,
                    sa.select(s.sessions).where(s.sessions.c.id == session_id),
                )
            )
            if session is None:
                return None, None
            return session, actor_record(
                row(
                    connection,
                    sa.select(s.actors).where(s.actors.c.id == session.actor_id),
                )
            )

        return await self.run(read)

    def _update_active_session(self, connection, session_id, now, values, *where):
        """Update a live session under its actor's lock, or raise Denied."""
        value = row(
            connection, sa.select(s.sessions).where(s.sessions.c.id == session_id)
        )
        if not value:
            raise Denied()
        actor = self.actor_lock(connection, value["actor_id"])
        if not actor.active or actor.epoch != value["epoch"]:
            raise Denied()
        updated = connection.execute(
            s.sessions.update()
            .where(
                s.sessions.c.id == session_id,
                s.sessions.c.active.is_(True),
                s.sessions.c.expires_at > now,
                s.sessions.c.created_at > now - ABSOLUTE_SECONDS,
                s.sessions.c.touched_at > now - IDLE_SECONDS,
                *where,
            )
            .values(**values)
        )
        if updated.rowcount != 1:
            raise Denied()

    async def touch(self, session_id, now):
        await self.run(
            lambda connection: self._update_active_session(
                connection,
                session_id,
                now,
                {"touched_at": sa.func.greatest(s.sessions.c.touched_at, now)},
            )
        )

    async def rotate_token(
        self, session_id, token_ciphertext, token_hash, *, expected_hash
    ):
        # Compare-and-swap on the old token hash. Of two concurrent refreshes,
        # the second is denied and reloads the session.
        await self.run(
            lambda connection: self._update_active_session(
                connection,
                session_id,
                int(self.clock()),
                {"token_ciphertext": token_ciphertext, "token_hash": token_hash},
                s.sessions.c.token_hash == expected_hash,
            )
        )

    async def revoke_and_enqueue(self, session_id):
        def revoke(connection):
            value = row(
                connection, sa.select(s.sessions).where(s.sessions.c.id == session_id)
            )
            if not value:
                raise Denied()
            self.actor_lock(connection, value["actor_id"])
            connection.execute(
                s.sessions.update()
                .where(s.sessions.c.id == session_id)
                .values(active=False)
            )
            connection.execute(
                insert(s.outbox)
                .values(
                    session_id=session_id, attempts=0, next_attempt=0, lease_until=0
                )
                .on_conflict_do_nothing()
            )
            self.append_audit(
                connection,
                Audit(
                    secrets.token_hex(16),
                    value["actor_id"],
                    "session.revoke",
                    session_id,
                    "committed",
                    int(self.clock()),
                ),
            )

        await self.run(revoke)

    async def logout_delivered(self, session_id):
        await self.run(
            lambda connection: connection.execute(
                s.outbox.delete().where(s.outbox.c.session_id == session_id)
            )
        )

    async def claim_logouts(self, *, limit=20):
        def claim(connection):
            now = int(self.clock())
            ids = list(
                connection.execute(
                    sa.select(s.outbox.c.session_id)
                    .where(
                        s.outbox.c.next_attempt <= now,
                        s.outbox.c.lease_until <= now,
                    )
                    .order_by(s.outbox.c.session_id)
                    .limit(min(limit, 100))
                    .with_for_update(skip_locked=True)
                ).scalars()
            )
            if not ids:
                return ()
            connection.execute(
                s.outbox.update()
                .where(s.outbox.c.session_id.in_(ids))
                .values(lease_until=now + 30, attempts=s.outbox.c.attempts + 1)
            )
            return tuple(
                session_record(v)
                for v in connection.execute(
                    sa.select(s.sessions).where(
                        s.sessions.c.id.in_(ids), s.sessions.c.active.is_(False)
                    )
                ).mappings()
            )

        return await self.run(claim)

    async def retry_logout_later(self, session_id):
        def failed(connection):
            value = row(
                connection,
                sa.select(s.outbox)
                .where(s.outbox.c.session_id == session_id)
                .with_for_update(),
            )
            if value:
                delay = min(300, 2 ** min(value["attempts"], 8))
                connection.execute(
                    s.outbox.update()
                    .where(s.outbox.c.session_id == session_id)
                    .values(lease_until=0, next_attempt=int(self.clock()) + delay)
                )

        await self.run(failed)

    async def backchannel_revoke(self, issuer, sub, sid, jti, expires_at):
        def revoke(connection):
            now = int(self.clock())
            self.identity_locks(connection, issuer, sub, sid)
            # Lock the affected actors before recording the revocation.
            selector = sa.select(s.actors.c.id).where(s.actors.c.issuer == issuer)
            if sub:
                selector = selector.where(s.actors.c.sub == sub)
            else:
                selector = selector.where(
                    s.actors.c.id.in_(
                        sa.select(s.sessions.c.actor_id).where(
                            s.sessions.c.issuer == issuer,
                            s.sessions.c.provider_sid == sid,
                        )
                    )
                )
            for actor_id in connection.execute(
                selector.order_by(s.actors.c.id)
            ).scalars():
                self.actor_lock(connection, actor_id)
            claimed = connection.execute(
                insert(s.replays)
                .values(issuer=issuer, jti=jti, expires_at=expires_at)
                .on_conflict_do_nothing()
            )
            if claimed.rowcount == 0:
                return False
            connection.execute(
                s.revocations.insert().values(
                    id=secrets.token_hex(16),
                    issuer=issuer,
                    sub=sub,
                    sid=sid,
                    expires_at=now + ABSOLUTE_SECONDS,
                )
            )
            predicate = [s.sessions.c.issuer == issuer]
            if sub:
                predicate.append(s.sessions.c.sub == sub)
            if sid:
                predicate.append(s.sessions.c.provider_sid == sid)
            connection.execute(
                s.sessions.update().where(*predicate).values(active=False)
            )
            self.append_audit(
                connection,
                Audit(
                    secrets.token_hex(16),
                    None,
                    "session.backchannel",
                    None,
                    "committed",
                    now,
                ),
            )
            return True

        return await self.run(revoke)

    @staticmethod
    def check_reads(connection):
        enabled = connection.execute(
            sa.text("SELECT enabled FROM face_auth.recovery_state WHERE id = 'reads'")
        ).scalar_one_or_none()
        if enabled is not True:
            raise Unavailable()

    def target_in_transaction(self, connection, tenant, kind, selector):
        self.check_reads(connection)
        now = int(self.clock())
        return target_record(
            row(
                connection,
                sa.select(s.resources).where(
                    resource_filter(tenant, kind, selector),
                    sa.or_(
                        s.resources.c.expires_at.is_(None),
                        s.resources.c.expires_at > now,
                    ),
                ),
            )
        )

    async def target(self, tenant, kind, selector):
        return await self.run(
            lambda connection: self.target_in_transaction(
                connection, tenant, kind, selector
            )
        )

    async def target_grants(self, tenant, kind, selector, actor_id):
        """Read `target` and `grants` in one transaction."""

        def read(connection):
            target = self.target_in_transaction(connection, tenant, kind, selector)
            if target is None:
                return None, ()
            return target, self.grants_in_transaction(connection, actor_id)

        return await self.run(read)

    def grants_in_transaction(self, connection, actor_id):
        return tuple(
            grant_record(v)
            for v in connection.execute(
                sa.select(s.grants).where(s.grants.c.actor_id == actor_id)
            ).mappings()
        )

    async def grants(self, actor_id):
        return await self.run(
            lambda connection: self.grants_in_transaction(connection, actor_id)
        )

    def guard(self, connection, access, kind):
        """Re-read and lock the authorization state inside the committing transaction."""
        self.check_reads(connection)
        now = int(self.clock())
        actor = self.actor_lock(connection, access.auth.principal.actor_id)
        session = session_record(
            row(
                connection,
                sa.select(s.sessions)
                .where(s.sessions.c.id == access.auth.session.id)
                .with_for_update(),
            )
        )
        if (
            not session
            or not session.active
            or not actor.active
            or session.actor_id != actor.id
            or session.epoch != actor.epoch
            or session.token_hash != access.auth.session.token_hash
            or (session.issuer, session.sub) != (actor.issuer, actor.sub)
            or actor.tenant != access.auth.principal.tenant_id
            or session.expires_at <= now
            or now - session.created_at >= ABSOLUTE_SECONDS
            or now - session.touched_at >= IDLE_SECONDS
            or access.auth.principal.session_expires_at <= now
        ):
            raise Denied()
        value = row(
            connection,
            sa.select(s.resources)
            .where(resource_filter(actor.tenant, kind, access.target.id))
            .with_for_update(),
        )
        if (
            not value
            or not value["active"]
            or (value["expires_at"] is not None and value["expires_at"] <= now)
        ):
            raise Denied("NOT_FOUND", 404)
        if value["generation"] != access.target.generation:
            raise Denied("RESOURCE_CHANGED", 409)
        target = target_record(value)
        principal = Principal(
            actor.id,
            actor.tenant,
            actor.roles,
            True,
            True,
            min(session.expires_at, session.touched_at + IDLE_SECONDS),
            session.authenticated_at,
        )
        decision = authorize(
            principal,
            access.action,
            target.resource,
            now=now,
            grants=self.grants_in_transaction(connection, actor.id),
        )
        if not decision.allowed:
            raise (
                Denied("RECENT_LOGIN_REQUIRED", 403)
                if decision.reason == "recent_login_required"
                else Denied("NOT_FOUND", 404)
            )
        return target


def migrate(owner_engine, revision="head"):
    """Run migrations as the schema owner. Services do not call this at startup."""
    config = AlembicConfig()
    config.set_main_option(
        "script_location", str(Path(__file__).with_name("migrations"))
    )
    with owner_engine.begin() as connection:
        unbounded(connection)
        config.attributes["connection"] = connection
        command.upgrade(config, revision)


async def drain_logout_outbox(sessions, *, limit=20):
    delivered = pending = 0
    for session in await sessions.repo.claim_logouts(limit=limit):
        try:
            await sessions.deliver_logout(session)
            delivered += 1
        except Unavailable:
            await sessions.repo.retry_logout_later(session.id)
            pending += 1
    return {"delivered": delivered, "pending": pending}
