"""Optional self-registration of participants on first sign-in.

Unlike the Provisioner, this cannot grant roles, pick an owner or change an
existing account. It runs only after the provider callback has been validated.
"""

import secrets

import sqlalchemy as sa

from . import schema as s
from .contracts import Audit
from .policy import Role
from .postgres import actor_record
from .provision import ensure_subject_slot


class ParticipantRegistration:
    def __init__(self, repository, *, tenant):
        if not tenant:
            raise ValueError("Registration tenant required")
        self.repo, self.tenant = repository, tenant

    async def __call__(self, issuer, sub):
        def create(connection):
            # The tenant lock serializes the capacity check. A repeated callback
            # finds the existing account and leaves it as it is.
            self.repo.tenant_lock(connection, self.tenant)
            existing = (
                connection.execute(
                    sa.select(s.actors).where(
                        s.actors.c.issuer == issuer, s.actors.c.sub == sub
                    )
                )
                .mappings()
                .first()
            )
            if existing:
                return actor_record(existing)
            ensure_subject_slot(connection, self.tenant)
            actor = {
                "id": secrets.token_hex(16),
                "issuer": issuer,
                "sub": sub,
                "tenant": self.tenant,
                "roles": [Role.PARTICIPANT],
                "epoch": 0,
                "active": True,
            }
            connection.execute(s.actors.insert().values(**actor))
            connection.execute(
                s.resources.insert().values(
                    tenant=self.tenant,
                    kind="subject",
                    id=secrets.token_hex(16),
                    owner_actor_id=actor["id"],
                    round_id=None,
                    generation=0,
                    active=True,
                )
            )
            self.repo.append_audit(
                connection,
                Audit(
                    secrets.token_hex(16),
                    actor["id"],
                    "account.register",
                    actor["id"],
                    "committed",
                    int(self.repo.clock()),
                ),
            )
            return actor_record(actor)

        return await self.repo.run(create)
