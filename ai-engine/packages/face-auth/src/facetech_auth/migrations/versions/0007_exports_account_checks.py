"""Export ledger, and the worker's record of Keycloak account checks.

Written as plain DDL so later edits to schema.py cannot change it.
"""

import sqlalchemy as sa
from alembic import op

revision = "0007_exports_account_checks"
down_revision = "0006_face_verifications"
branch_labels = None
depends_on = None


def upgrade():
    connection = op.get_bind()
    connection.execute(
        sa.text("""
        CREATE TABLE IF NOT EXISTS face_auth.exports (
            id text NOT NULL PRIMARY KEY,
            tenant text NOT NULL,
            round_id text NOT NULL,
            path text NOT NULL,
            operator text NOT NULL,
            rows bigint NOT NULL,
            with_emails boolean NOT NULL,
            created_at bigint NOT NULL,
            expires_at bigint NOT NULL,
            purged_at bigint
        )
    """)
    )
    connection.execute(
        sa.text("""
        CREATE INDEX IF NOT EXISTS exports_unpurged
        ON face_auth.exports (expires_at) WHERE purged_at IS NULL
    """)
    )
    connection.execute(
        sa.text("""
        CREATE TABLE IF NOT EXISTS face_auth.account_checks (
            actor_id text NOT NULL PRIMARY KEY,
            checked_at bigint NOT NULL,
            missing_since bigint
        )
    """)
    )
    connection.execute(
        sa.text("""
        CREATE INDEX IF NOT EXISTS account_checks_due
        ON face_auth.account_checks (checked_at)
    """)
    )


def downgrade():
    raise RuntimeError("Export ledger downgrade refused")
