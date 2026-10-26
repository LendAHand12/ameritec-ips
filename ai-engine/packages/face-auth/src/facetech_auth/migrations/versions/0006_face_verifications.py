"""Last face verify per session, required before adding another template.

Written as plain DDL so later edits to schema.py cannot change it.
"""

import sqlalchemy as sa
from alembic import op

revision = "0006_face_verifications"
down_revision = "0005_replay_hygiene"
branch_labels = None
depends_on = None


def upgrade():
    connection = op.get_bind()
    connection.execute(
        sa.text("""
        CREATE TABLE IF NOT EXISTS face_auth.face_verifications (
            session_id text NOT NULL,
            tenant text NOT NULL,
            subject_id text NOT NULL,
            verified_at bigint NOT NULL,
            PRIMARY KEY (session_id, tenant, subject_id)
        )
    """)
    )
    connection.execute(
        sa.text("""
        CREATE INDEX IF NOT EXISTS face_verifications_recent
        ON face_auth.face_verifications (tenant, verified_at)
    """)
    )


def downgrade():
    raise RuntimeError("Face verification downgrade refused")
