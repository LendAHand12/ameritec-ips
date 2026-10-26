"""Replay fingerprints, a lockout index and audit retention.

Written as plain DDL so later edits to schema.py cannot change it. The audit
trigger is replaced with one that permits deleting rows older than 180 days,
matching lifecycle.AUDIT_RETENTION.
"""

import sqlalchemy as sa
from alembic import op

revision = "0005_replay_hygiene"
down_revision = "0004_recovery_gate"
branch_labels = None
depends_on = None

AUDIT_RETENTION_SECONDS = 180 * 86400


def upgrade():
    connection = op.get_bind()
    connection.execute(
        sa.text("""
        CREATE TABLE IF NOT EXISTS face_auth.scan_fingerprints (
            tenant text NOT NULL,
            operation_id text NOT NULL,
            subject_id text NOT NULL,
            created_at bigint NOT NULL,
            hashes bigint[] NOT NULL,
            PRIMARY KEY (tenant, operation_id)
        )
    """)
    )
    connection.execute(
        sa.text("""
        CREATE INDEX IF NOT EXISTS scan_fingerprints_recent
        ON face_auth.scan_fingerprints (tenant, created_at)
    """)
    )
    connection.execute(
        sa.text("""
        CREATE INDEX IF NOT EXISTS operations_subject_recent
        ON face_auth.operations (tenant, subject_id, created_at)
    """)
    )
    connection.execute(
        sa.text(f"""
        CREATE OR REPLACE FUNCTION face_auth.audit_immutable() RETURNS trigger
        LANGUAGE plpgsql AS $$
        BEGIN
            IF TG_OP = 'DELETE'
               AND OLD.at < extract(epoch FROM now())::bigint - {AUDIT_RETENTION_SECONDS}
            THEN
                RETURN OLD;
            END IF;
            RAISE EXCEPTION 'Audit records are append only';
        END $$
    """)
    )


def downgrade():
    raise RuntimeError("Replay/retention downgrade refused")
