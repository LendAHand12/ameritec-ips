"""Encrypted store for evaluation recordings, in its own PostgreSQL database.

Writes go through privacy.Recording, which checks consent. Keeping scan bytes
here keeps them out of the application database and its backups.
"""

import hashlib
import json

import sqlalchemy as sa
from sqlalchemy.dialects.postgresql import insert

from .contracts import Denied, Unavailable
from .postgres import row

metadata = sa.MetaData(schema="face_evaluation")
records = sa.Table(
    "records",
    metadata,
    sa.Column("tenant", sa.Text, primary_key=True),
    sa.Column("id", sa.Text, primary_key=True),
    sa.Column("expires_at", sa.BigInteger, nullable=False),
    sa.Column("ciphertext", sa.LargeBinary, nullable=False),
)
tombstones = sa.Table(
    "tombstones",
    metadata,
    sa.Column("tenant", sa.Text, primary_key=True),
    sa.Column("id", sa.Text, primary_key=True),
)


class EvaluationStore:
    def __init__(self, repository, cipher):
        self.repo, self.cipher = repository, cipher

    @staticmethod
    def lock(connection, tenant, identity):
        key = int.from_bytes(
            hashlib.sha256(json.dumps([tenant, identity]).encode()).digest()[:8],
            "big",
            signed=True,
        )
        connection.execute(sa.text("SELECT pg_advisory_xact_lock(:key)"), {"key": key})

    def write_sync(self, tenant, identity, payload, expires_at, *, subject, owner):
        # Bound to the recording's subject and owner; reads must pass the same pair.
        ciphertext = self.cipher.seal(
            tenant,
            "evaluation",
            identity,
            json.dumps(payload).encode(),
            subject=subject,
            owner=owner,
        )

        def put(connection):
            self.lock(connection, tenant, identity)
            if expires_at <= int(self.repo.clock()) or row(
                connection,
                sa.select(tombstones).where(
                    tombstones.c.tenant == tenant, tombstones.c.id == identity
                ),
            ):
                raise Denied("RECORDING_DELETED", 409)
            connection.execute(
                insert(records)
                .values(
                    tenant=tenant,
                    id=identity,
                    expires_at=expires_at,
                    ciphertext=ciphertext,
                )
                .on_conflict_do_nothing()
            )

        self.repo.transaction(put)

    async def write(self, tenant, identity, payload, expires_at, *, subject, owner):
        import asyncio

        await asyncio.to_thread(
            lambda: self.write_sync(
                tenant, identity, payload, expires_at, subject=subject, owner=owner
            )
        )

    async def delete(self, tenant, identity):
        def purge(connection):
            self.lock(connection, tenant, identity)
            connection.execute(
                insert(tombstones)
                .values(tenant=tenant, id=identity)
                .on_conflict_do_nothing()
            )
            connection.execute(
                records.delete().where(
                    records.c.tenant == tenant, records.c.id == identity
                )
            )

        await self.repo.run(purge)

    async def read(self, tenant, identity, *, subject, owner):
        value = await self.repo.run(
            lambda connection: row(
                connection,
                sa.select(records).where(
                    records.c.tenant == tenant,
                    records.c.id == identity,
                    records.c.expires_at > int(self.repo.clock()),
                ),
            )
        )
        if not value:
            raise Denied("NOT_FOUND", 404)
        try:
            return json.loads(
                self.cipher.open(
                    tenant,
                    "evaluation",
                    identity,
                    value["ciphertext"],
                    subject=subject,
                    owner=owner,
                )
            )
        except (ValueError, TypeError) as exc:
            raise Unavailable() from exc
