"""Erase the face data of accounts that were deleted in Keycloak.

Keycloak sends no event for this, so we poll. Each actor that still holds face
data is looked up through the Admin REST API in small batches, least recently
checked first and at most once per RECHECK_SECONDS. Only a 404 counts as
missing. Any other answer ends the batch without changing anything. An actor is
erased after a second 404 at least CONFIRM_SECONDS after the first, and every
erasure is audited.

The worker signs in with a service account that needs only the realm-management
role `view-users`.
"""

import logging
import re
import secrets
import time
from urllib.parse import quote

import httpx
import sqlalchemy as sa
from sqlalchemy.dialects.postgresql import insert

from . import metrics
from . import schema as s
from .config import verified_tls
from .contracts import Audit, Unavailable
from .lifecycle import erase_account
from .upstream import Upstream

logger = logging.getLogger(__name__)
CHECK_BATCH = 25
RECHECK_SECONDS = 3600
CONFIRM_SECONDS = 300
FORGET_SECONDS = 7 * 86400  # a check row untouched this long is dropped
USER_ID = re.compile(r"[A-Za-z0-9_-]{1,64}")
AUTHORITY = "provider_deleted"


class KeycloakAdmin:
    """Minimal Keycloak admin client with a cached service token."""

    def __init__(
        self, issuer, client_id, client_secret, *, tls_context=None, transport=None,
        clock=time.time,
    ):  # fmt: skip
        base, marker, realm = issuer.rpartition("/realms/")
        if not base.startswith("https://") or not marker or not USER_ID.fullmatch(
            realm
        ):
            raise ValueError("issuer must be https://<host>/realms/<realm>")
        if not client_id or not client_secret:
            raise ValueError("admin client credentials required")
        self.token_url = issuer + "/protocol/openid-connect/token"
        self.users_url = f"{base}/admin/realms/{realm}/users/"
        self.credentials = (client_id, client_secret)
        self.tls, self.clock = verified_tls(tls_context), clock
        self.transport = transport
        self._token, self._token_until = None, 0

    @property
    def transport(self):
        return self.http.transport

    @transport.setter
    def transport(self, value):
        self.http = Upstream(verify=self.tls, timeout=5, transport=value)

    def client(self):
        return self.http.open()

    async def aclose(self):
        await self.http.aclose()

    async def token(self, http):
        if self._token and self.clock() < self._token_until:
            return self._token
        try:
            response = await http.post(
                self.token_url,
                data={"grant_type": "client_credentials"},
                auth=self.credentials,
            )
            data = response.json() if response.status_code == 200 else None
        except (httpx.HTTPError, ValueError) as exc:
            raise Unavailable() from exc
        if (
            not isinstance(data, dict)
            or not isinstance(data.get("access_token"), str)
            or type(data.get("expires_in")) is not int
        ):
            raise Unavailable()
        self._token = data["access_token"]
        self._token_until = self.clock() + max(0, data["expires_in"] - 30)
        return self._token

    async def exists(self, http, user_id):
        """True on 200, False on 404, Unavailable for anything else."""
        if not USER_ID.fullmatch(user_id):
            raise Unavailable()
        token = await self.token(http)
        try:
            response = await http.get(
                self.users_url + quote(user_id, safe=""),
                headers={"Authorization": "Bearer " + token},
            )
            if response.status_code == 404:
                return False
            if response.status_code == 401:
                self._token = None  # fetch a new one next time
            if response.status_code != 200:
                raise Unavailable()
            body = response.json()
        except (httpx.HTTPError, ValueError) as exc:
            raise Unavailable() from exc
        if not isinstance(body, dict) or body.get("id") != user_id:
            raise Unavailable()
        return True


class AccountReconciler:
    def __init__(
        self, repository, admin, issuer, *, batch=CHECK_BATCH,
        recheck=RECHECK_SECONDS, confirm=CONFIRM_SECONDS,
    ):  # fmt: skip
        self.repo, self.admin, self.issuer = repository, admin, issuer
        self.batch, self.recheck, self.confirm = batch, recheck, confirm

    def due(self, connection, now):
        actor, check = s.actors.c, s.account_checks.c
        holds_data = sa.or_(
            sa.exists().where(
                s.templates.c.owner_actor_id == actor.id,
                s.templates.c.active.is_(True),
            ),
            sa.exists().where(
                s.recordings.c.actor_id == actor.id, s.recordings.c.state != "deleted"
            ),
            sa.exists().where(
                s.resources.c.owner_actor_id == actor.id,
                s.resources.c.kind == "capture",
                s.resources.c.active.is_(True),
            ),
        )
        return connection.execute(
            sa.select(actor.id, actor.sub, check.missing_since)
            .select_from(
                s.actors.outerjoin(s.account_checks, check.actor_id == actor.id)
            )
            .where(
                actor.issuer == self.issuer,
                holds_data,
                sa.or_(
                    check.checked_at.is_(None),
                    sa.and_(
                        check.missing_since.is_(None),
                        check.checked_at <= now - self.recheck,
                    ),
                    check.missing_since <= now - self.confirm,
                ),
            )
            .order_by(
                check.missing_since.asc().nulls_last(),
                sa.func.coalesce(check.checked_at, 0),
                actor.id,
            )
            .limit(self.batch)
        ).all()

    async def record(self, actor_id, now, missing_since):
        values = {"checked_at": now, "missing_since": missing_since}
        await self.repo.run(
            lambda connection: connection.execute(
                insert(s.account_checks)
                .values(actor_id=actor_id, **values)
                .on_conflict_do_update(index_elements=["actor_id"], set_=values)
            )
        )

    async def erase(self, actor_id, now):
        def run(connection):
            subjects = erase_account(connection, actor_id, now, authority=AUTHORITY)
            self.repo.append_audit(
                connection,
                Audit(
                    secrets.token_hex(16), None, "account.erase", actor_id,
                    f"committed:{AUTHORITY}:subjects={len(subjects or ())}", now,
                ),  # fmt: skip
            )
            connection.execute(
                s.account_checks.delete().where(s.account_checks.c.actor_id == actor_id)
            )

        await self.repo.run(run)

    async def run(self):
        """Check one batch of actors and return the counts."""
        now = int(self.repo.clock())
        await self.repo.run(
            lambda connection: connection.execute(
                s.account_checks.delete().where(
                    s.account_checks.c.checked_at < now - FORGET_SECONDS
                )
            )
        )
        due = await self.repo.run(lambda connection: self.due(connection, now))
        checked = erased = 0
        if not due:
            return {"checked": 0, "erased": 0}
        http = self.admin.client()
        for actor_id, sub, missing_since in due:
            try:
                present = await self.admin.exists(http, sub)
            except Unavailable:
                # An error must not look like a deletion. Retry on the next pass.
                logger.warning("ACCOUNT_CHECK_UNAVAILABLE checked=%s", checked)
                break
            checked += 1
            now = int(self.repo.clock())
            if present:
                await self.record(actor_id, now, None)
            elif missing_since is None or now - missing_since < self.confirm:
                await self.record(actor_id, now, missing_since or now)
            else:
                await self.erase(actor_id, now)
                metrics.ERASURES.inc()
                erased += 1
        if erased:
            logger.warning("ACCOUNTS_ERASED count=%s", erased)
        return {"checked": checked, "erased": erased}
