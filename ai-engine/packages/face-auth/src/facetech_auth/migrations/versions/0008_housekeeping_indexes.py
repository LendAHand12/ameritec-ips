"""Indexes for the worker's queries in lifecycle.py and accounts.py.

Written as plain DDL so later edits to schema.py cannot change it. Partial
index predicates match the queries' WHERE clauses. The tables are small enough
to build these inside the migration transaction without CONCURRENTLY.
"""

import sqlalchemy as sa
from alembic import op

revision = "0008_housekeeping_indexes"
down_revision = "0007_exports_account_checks"
branch_labels = None
depends_on = None

INDEXES = (
    "audit_at ON face_auth.audit (at)",
    "challenges_expiry ON face_auth.challenges (expires_at)",
    "logins_expiry ON face_auth.logins (expires_at)",
    "operations_state_created ON face_auth.operations (state, created_at)",
    "scan_fingerprints_created ON face_auth.scan_fingerprints (created_at)",
    "face_verifications_verified ON face_auth.face_verifications (verified_at)",
    "templates_expiring ON face_auth.templates (expires_at) WHERE active IS true",
    "templates_inactive ON face_auth.templates (tenant, id) WHERE active IS false",
    "templates_owner ON face_auth.templates (owner_actor_id) WHERE active IS true",
    "resources_capture_expiring ON face_auth.resources (expires_at)"
    " WHERE kind = 'capture' AND active IS true",
    "resources_capture_inactive ON face_auth.resources (tenant, id)"
    " WHERE kind = 'capture' AND active IS false",
    "resources_capture_owner ON face_auth.resources (owner_actor_id)"
    " WHERE kind = 'capture' AND active IS true",
    "recordings_pending ON face_auth.recordings (created_at) WHERE state = 'pending'",
    "recordings_actor ON face_auth.recordings (actor_id) WHERE state <> 'deleted'",
    "purge_jobs_pending ON face_auth.purge_jobs (next_attempt) WHERE state = 'pending'",
)


def upgrade():
    connection = op.get_bind()
    for index in INDEXES:
        connection.execute(sa.text("CREATE INDEX IF NOT EXISTS " + index))


def downgrade():
    raise RuntimeError("Housekeeping index downgrade refused")
