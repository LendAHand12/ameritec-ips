"""Operator commands, run by hand inside the gateway image (not at service start).

Usage: python -m facetech_auth.admin COMMAND

  migrate                     create or upgrade both schemas
  account SUB                 bind an identity-provider user to a new participant
  round create ID --days N    open evaluation round ID for N days (1-365)
  round close ID              stop recording into round ID; recordings are kept
  round list                  rounds with state, expiry and stored recordings
  export-round ID --out DIR [--ttl-days N] [--with-emails]
                              decrypt the round's recordings into
                              DIR/<subject>/<operation_id>.facescan and
                              DIR/manifest.jsonl. The export is logged in the
                              ledger and due for deletion after N days (default
                              14). Email account names are written only with
                              --with-emails, otherwise the subject id is used.
  list-exports                the export ledger
  purge-exports [--all]       delete expired exports (or all of them) from disk
                              and mark them purged. Run it daily from cron on the
                              host that holds the export directory. The
                              worker cannot reach that disk, so nothing else will.
  rewrap [--batch N]          re-seal every template and recording with the
                              active key. Resumable. Exits 1 if any row could
                              not be re-sealed.
  rewrap --dry-run            row counts per key id and envelope version
  rewrap --check-unused KID   exits 1 if any row still uses KID

Configuration comes from the same AMFATEC_* environment as facetech_auth.serve.
export-round also needs AMFATEC_EVAL_DB_NAME and the evaluation keys. rewrap needs
both key sets, but its --dry-run and --check-unused forms need none. Secrets are
not printed.

To retire a key, add the new kid to AMFATEC_DATA_KEYS (or AMFATEC_EVALUATION_KEYS)
and make it the active one, restart the services and run `rewrap`. Once
`rewrap --check-unused OLD` passes, drop OLD from the list and restart again.

Collecting attack samples (labelled by account):
1. Provision one account per attack type with `account SUB`, for example
   atk-print, atk-screen, atk-mask, atk-injection, plus one genuine account.
2. Run `round create <ID> --days N` with ID equal to the gateway's AMFATEC_ROUND_ID.
3. Each tester signs in with the account for their attack, grants the
   evaluation-recording consent and captures. Accepted and refused scans are
   both recorded.
4. Run `round close <ID>`, then `export-round <ID> --out DIR` onto an encrypted
   disk. The manifest's `account` column is the label. Recordings expire with the
   round (at most lifecycle.EVALUATION_TTL), so export before then.
   `purge-exports` deletes DIR once its ledger entry expires.
"""

import asyncio
import base64
import contextlib
import getpass
import json
import os
import re
import secrets
import sys
from pathlib import Path

import sqlalchemy as sa

from .serve import cipher, database_url, need

TENANT = "amfatec"
ROUND_ID = re.compile(r"[A-Za-z0-9_-]{1,128}")
SAFE_NAME = re.compile(r"[A-Za-z0-9_-]{1,128}")
EXPORT_TTL_DAYS = 14


def migrate():
    from .evaluation_store import metadata
    from .postgres import PostgresRepository, unbounded
    from .postgres import migrate as upgrade

    upgrade(PostgresRepository(database_url()).engine)
    evaluation = PostgresRepository(database_url("AMFATEC_EVAL_DB_NAME"))
    with evaluation.engine.begin() as connection:
        unbounded(connection)
        connection.execute(sa.text("CREATE SCHEMA IF NOT EXISTS face_evaluation"))
        metadata.create_all(connection)
    print("migrated")


def account(sub):
    from .policy import Role
    from .postgres import PostgresRepository
    from .provision import Provisioner

    owner = PostgresRepository(database_url())
    issuer = need("AMFATEC_OIDC_ISSUER")

    async def create():
        if await owner.actor_by_identity(issuer, sub) is not None:
            return print("already provisioned")
        await Provisioner(owner, administrator_id="amfatec-operator").create_account(
            issuer, sub, TENANT, {Role.PARTICIPANT}
        )
        print("provisioned")

    asyncio.run(create())


def private_file(path, mode="wb", **kwargs):
    """Open a 0600 file for decrypted biometric data, tightening an existing one."""
    fd = os.open(
        path,
        os.O_WRONLY | os.O_CREAT | os.O_TRUNC | getattr(os, "O_BINARY", 0),
        0o600,
    )
    if hasattr(os, "fchmod"):
        os.fchmod(fd, 0o600)
    return open(fd, mode, **kwargs)


def operator_audit(
    connection, repository, action, identity, outcome="committed", *, request_id=None
):
    from .contracts import Audit

    repository.append_audit(
        connection,
        Audit(
            request_id or secrets.token_hex(16),
            "amfatec-operator",
            action,
            identity,
            outcome,
            int(repository.clock()),
        ),
    )


def create_round(repository, round_id, days, *, tenant=TENANT):
    """Open or reopen a round. Scans are recorded only while it is active."""
    from . import schema as s

    if not ROUND_ID.fullmatch(round_id) or not 1 <= days <= 365:
        raise ValueError("round id [A-Za-z0-9_-]{1,128}, days 1-365")

    def create(connection):
        expires_at = int(repository.clock()) + days * 86400
        existing = connection.execute(
            sa.select(s.resources.c.id).where(
                s.resources.c.tenant == tenant,
                s.resources.c.kind == "round",
                s.resources.c.id == round_id,
            )
        ).first()
        if existing:
            # Bump the generation so anything authorized against the old round fails.
            connection.execute(
                s.resources.update()
                .where(
                    s.resources.c.tenant == tenant,
                    s.resources.c.kind == "round",
                    s.resources.c.id == round_id,
                )
                .values(
                    active=True,
                    expires_at=expires_at,
                    generation=s.resources.c.generation + 1,
                )
            )
        else:
            connection.execute(
                s.resources.insert().values(
                    tenant=tenant,
                    kind="round",
                    id=round_id,
                    owner_actor_id=None,
                    round_id=round_id,
                    generation=0,
                    data_ref=None,
                    active=True,
                    expires_at=expires_at,
                )
            )
        operator_audit(connection, repository, "round.create", round_id)
        return expires_at

    return repository.transaction(create)


def close_round(repository, round_id, *, tenant=TENANT):
    from . import schema as s

    def close(connection):
        changed = connection.execute(
            s.resources.update()
            .where(
                s.resources.c.tenant == tenant,
                s.resources.c.kind == "round",
                s.resources.c.id == round_id,
                s.resources.c.active.is_(True),
            )
            .values(active=False, generation=s.resources.c.generation + 1)
        ).rowcount
        if changed:
            operator_audit(connection, repository, "round.close", round_id)
        return bool(changed)

    return repository.transaction(close)


def list_rounds(repository, *, tenant=TENANT):
    from . import schema as s

    stored = (
        sa.select(sa.func.count())
        .select_from(s.recordings)
        .where(
            s.recordings.c.tenant == tenant,
            s.recordings.c.round_id == s.resources.c.id,
            s.recordings.c.state == "stored",
        )
        .scalar_subquery()
    )
    return repository.transaction(
        lambda connection: [
            dict(value)
            for value in connection.execute(
                sa.select(
                    s.resources.c.id,
                    s.resources.c.active,
                    s.resources.c.expires_at,
                    stored.label("recordings"),
                )
                .where(s.resources.c.tenant == tenant, s.resources.c.kind == "round")
                .order_by(s.resources.c.id)
            ).mappings()
        ]
    )


def operator_name():
    try:
        return getpass.getuser()
    except Exception:
        return "unknown"


async def export_round(
    repository, evaluation, round_id, out, *, tenant=TENANT,
    ttl_days=EXPORT_TTL_DAYS, with_emails=False,
):  # fmt: skip
    """Decrypt a round's stored recordings to disk and return how many were written.

    The export goes into the ledger before the first read, due for
    `purge-exports` after `ttl_days`.
    """
    from . import schema as s
    from .contracts import Denied

    if not 1 <= ttl_days <= 365:
        raise ValueError("ttl days 1-365")
    out = Path(out)
    # Decrypted scans are biometric data, so everything is owner-only.
    out.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chmod(out, 0o700)
    # Audit before the first read, so a crash mid-export still leaves a record,
    # and again at the end. The ledger id doubles as the request id tying the
    # rows together. If the store is down, nothing is read.
    request_id = secrets.token_hex(16)
    who = operator_name()
    where = f"{who}@{out.resolve()}"

    def audit(outcome):
        return repository.run(
            lambda connection: operator_audit(
                connection, repository, "round.export", round_id, outcome,
                request_id=request_id,
            )  # fmt: skip
        )

    def begin(connection):
        now = int(repository.clock())
        connection.execute(
            s.exports.insert().values(
                id=request_id, tenant=tenant, round_id=round_id,
                path=str(out.resolve()), operator=who, rows=0,
                with_emails=with_emails, created_at=now,
                expires_at=now + ttl_days * 86400,
            )  # fmt: skip
        )
        operator_audit(
            connection, repository, "round.export", round_id, f"started:{where}",
            request_id=request_id,
        )  # fmt: skip

    await repository.run(begin)

    def listing(connection):
        return [
            dict(value)
            for value in connection.execute(
                sa.select(
                    s.recordings.c.id,
                    s.recordings.c.subject_id,
                    s.recordings.c.actor_id,
                    s.recordings.c.created_at,
                    s.actors.c.sub,
                )
                .join(s.actors, s.actors.c.id == s.recordings.c.actor_id, isouter=True)
                .where(
                    s.recordings.c.tenant == tenant,
                    s.recordings.c.round_id == round_id,
                    s.recordings.c.state == "stored",
                )
                .order_by(s.recordings.c.created_at, s.recordings.c.id)
            ).mappings()
        ]

    exported = 0
    with private_file(
        out / "manifest.jsonl", "w", encoding="utf-8", newline="\n"
    ) as manifest:
        for entry in await repository.run(listing):
            try:
                content = await evaluation.read(
                    tenant,
                    entry["id"],
                    subject=entry["subject_id"],
                    owner=entry["actor_id"],
                )
            except Denied:
                continue
            metadata = content.get("metadata") or {}
            # Labels written by privacy.Recording.finish. Clients do not see them.
            labels = content.get("labels") or {}
            operation_id = (
                metadata.get("operation_id") or labels.get("operation_id") or entry["id"]
            )
            subject = entry["subject_id"]
            if not SAFE_NAME.fullmatch(subject) or not SAFE_NAME.fullmatch(
                operation_id
            ):
                continue
            path = out / subject / f"{operation_id}.facescan"
            path.parent.mkdir(mode=0o700, exist_ok=True)
            with private_file(path) as scan:
                scan.write(base64.b64decode(content["scan"], validate=True))
            account = metadata.get("account") or entry["sub"]
            email = account if isinstance(account, str) and "@" in account else None
            names = (
                {"account": account, "email": email}
                if with_emails
                else {"account": subject if email else account}
            )
            manifest.write(
                json.dumps(
                    {
                        "subject": subject,
                        **names,
                        "operation": metadata.get("operation"),
                        "operation_id": operation_id,
                        # `outcome` is what the client saw, `reason` the real cause.
                        "outcome": metadata.get("outcome"),
                        "reason": labels.get("reason"),
                        "created_at": metadata.get("created_at", entry["created_at"]),
                        "request_id": metadata.get("request_id"),
                        "file": f"{subject}/{operation_id}.facescan",
                    },
                    sort_keys=True,
                )
                + "\n"
            )
            exported += 1

    def finish(connection):
        connection.execute(
            s.exports.update().where(s.exports.c.id == request_id).values(rows=exported)
        )
        operator_audit(
            connection, repository, "round.export", round_id,
            f"exported:{exported}:{where}", request_id=request_id,
        )  # fmt: skip

    await repository.run(finish)
    return exported


def list_exports(repository, *, tenant=TENANT):
    from . import schema as s

    return repository.transaction(
        lambda connection: [
            dict(value)
            for value in connection.execute(
                sa.select(s.exports)
                .where(s.exports.c.tenant == tenant)
                .order_by(s.exports.c.created_at, s.exports.c.id)
            ).mappings()
        ]
    )


def remove_export(out):
    """Delete the files export_round wrote, then any directories left empty.

    Other files are left in place and symlinks are not followed. Returns the
    number of entries left behind.
    """
    out = Path(out)
    if not out.exists():
        return 0
    if out.is_symlink() or not out.is_dir():
        raise OSError(f"not an export directory: {out}")
    for folder in out.iterdir():
        if folder.is_symlink() or not folder.is_dir() or not SAFE_NAME.fullmatch(
            folder.name
        ):
            continue
        for scan in folder.iterdir():
            if (
                scan.suffix == ".facescan"
                and SAFE_NAME.fullmatch(scan.stem)
                and scan.is_file()
                and not scan.is_symlink()
            ):
                scan.unlink()
        with contextlib.suppress(OSError):
            folder.rmdir()
    manifest = out / "manifest.jsonl"
    if manifest.is_file() and not manifest.is_symlink():
        manifest.unlink()
    left = sum(1 for _ in out.iterdir())
    if not left:
        out.rmdir()
    return left


def purge_exports(repository, *, everything=False, tenant=TENANT):
    """Delete due exports from disk and mark them purged.

    If a newer live export reused the same directory, the old entry is marked
    superseded and the disk is left alone. Failed entries stay unpurged so the
    next run retries them.
    """
    from . import schema as s

    now = int(repository.clock())
    live = [e for e in list_exports(repository, tenant=tenant) if e["purged_at"] is None]
    due = [e for e in live if everything or e["expires_at"] <= now]
    report = []
    for entry in due:
        newer = any(
            other["path"] == entry["path"]
            and other["created_at"] >= entry["created_at"]
            and other["id"] != entry["id"]
            and other not in due
            for other in live
        )
        if newer:
            outcome = "superseded"
        else:
            try:
                left = remove_export(entry["path"])
            except OSError as exc:
                report.append((entry["id"], f"failed:{type(exc).__name__}"))
                continue
            outcome = f"purged:kept={left}" if left else "purged"

        def mark(connection, entry=entry, outcome=outcome):
            connection.execute(
                s.exports.update()
                .where(s.exports.c.id == entry["id"])
                .values(purged_at=int(repository.clock()))
            )
            operator_audit(
                connection, repository, "export.purge", entry["id"],
                f"{outcome}:{operator_name()}@{entry['path']}",
            )  # fmt: skip

        repository.transaction(mark)
        report.append((entry["id"], outcome))
    return report


def app_repository():
    from .postgres import PostgresRepository

    return PostgresRepository(database_url())


def evaluation_repository():
    from .postgres import PostgresRepository

    return PostgresRepository(database_url("AMFATEC_EVAL_DB_NAME"))


def evaluation_store():
    from .evaluation_store import EvaluationStore

    return EvaluationStore(evaluation_repository(), cipher("EVALUATION", "evaluation"))


def envelope(table):
    """Key id and envelope version, read from the ciphertext header itself."""
    from sqlalchemy.dialects.postgresql import JSONB

    header = sa.cast(
        sa.func.convert_from(table.c.ciphertext, sa.literal_column("'UTF8'")), JSONB
    )
    return header["key_version"].astext, header["schema"].astext.cast(sa.Integer)


def stores(app, evaluation):
    from . import evaluation_store as e
    from . import schema as s

    return (
        ("templates", app, s.templates, "template"),
        ("evaluation", evaluation, e.records, "evaluation"),
    )


def key_usage(app, evaluation):
    counts = {}
    for name, repository, table, _ in stores(app, evaluation):
        kid, schema = envelope(table)
        query = (
            sa.select(kid, schema, sa.func.count())
            .select_from(table)
            .group_by(kid, schema)
            .order_by(kid, schema)
        )
        for value in repository.transaction(
            lambda connection, query=query: connection.execute(query).all()
        ):
            counts[(name, value[0], value[1])] = value[2]
    return counts


def bindings(app, tenant, ids):
    """The (subject, owner) each evaluation record is sealed to, by recording id."""
    from . import schema as s

    query = sa.select(
        s.recordings.c.id, s.recordings.c.subject_id, s.recordings.c.actor_id
    ).where(s.recordings.c.tenant == tenant, s.recordings.c.id.in_(ids))
    return {
        value.id: (value.subject_id, value.actor_id)
        for value in app.transaction(lambda connection: connection.execute(query).all())
    }


def rewrap(app, evaluation, ciphers, *, batch=200):
    """Re-seal rows that are not on the active key and current envelope.

    Rows are locked and rechecked in each batch transaction, so reruns and
    concurrent writers are safe. Rows that fail to open, or have no matching
    recording, are counted and left alone.
    """
    from .contracts import Unavailable
    from .encryption import SCHEMA

    report = {}
    for name, repository, table, kind in stores(app, evaluation):
        cipher = ciphers[kind]
        kid, schema = envelope(table)
        pending = sa.or_(kid != cipher.active_version, schema != SCHEMA)
        counts = report[name] = {"rewrapped": 0, "failed": 0, "unbound": 0}
        after = ("", "")
        while True:
            query = (
                sa.select(table.c.tenant, table.c.id)
                .where(sa.tuple_(table.c.tenant, table.c.id) > after, pending)
                .order_by(table.c.tenant, table.c.id)
                .limit(batch)
            )
            keys = repository.transaction(
                lambda connection, query=query: connection.execute(query).all()
            )
            if not keys:
                break
            after = tuple(keys[-1])
            for tenant in sorted({k.tenant for k in keys}):
                ids = [k.id for k in keys if k.tenant == tenant]
                bound = None if kind == "template" else bindings(app, tenant, ids)

                def reseal(connection, tenant=tenant, ids=ids, bound=bound):
                    done = {"rewrapped": 0, "failed": 0, "unbound": 0}
                    rows = connection.execute(
                        sa.select(table)
                        .where(table.c.tenant == tenant, table.c.id.in_(ids), pending)
                        .with_for_update()
                    ).mappings()
                    for value in list(rows):
                        if bound is None:
                            subject = value["subject_id"]
                            owner = value["owner_actor_id"]
                        elif value["id"] in bound:
                            subject, owner = bound[value["id"]]
                        else:
                            done["unbound"] += 1
                            continue
                        try:
                            sealed = cipher.rewrap(
                                tenant, kind, value["id"], value["ciphertext"],
                                subject=subject, owner=owner,
                            )  # fmt: skip
                        except Unavailable:
                            done["failed"] += 1
                            continue
                        changes = {"ciphertext": sealed}
                        if "key_version" in table.c:
                            changes["key_version"] = cipher.active_version
                        connection.execute(
                            table.update()
                            .where(table.c.tenant == tenant, table.c.id == value["id"])
                            .values(**changes)
                        )
                        done["rewrapped"] += 1
                    return done

                for field, count in repository.transaction(reseal).items():
                    counts[field] += count
    return report


def rewrap_command(argv):
    """Returns 1 if rows are left over or the checked key is still in use."""
    if argv == ["--dry-run"]:
        usage = key_usage(app_repository(), evaluation_repository())
        for (name, kid, schema), count in usage.items():
            print(f"{name}\tkid={kid}\tenvelope={schema}\trows={count}")
        return 0
    if len(argv) == 2 and argv[0] == "--check-unused":
        totals = {}
        usage = key_usage(app_repository(), evaluation_repository())
        for (name, kid, _), count in usage.items():
            if kid == argv[1]:
                totals[name] = totals.get(name, 0) + count
        if not totals:
            print(f"kid {argv[1]} unused")
            return 0
        rows = " ".join(f"{name}={count}" for name, count in sorted(totals.items()))
        print(f"kid {argv[1]} in use: {rows}")
        return 1
    if argv and not (len(argv) == 2 and argv[0] == "--batch" and argv[1].isdigit()):
        raise SystemExit(__doc__)
    batch = int(argv[1]) if argv else 200
    if not 1 <= batch <= 5000:
        raise SystemExit("--batch must be 1-5000")
    ciphers = {
        "template": cipher("DATA", "template"),
        "evaluation": cipher("EVALUATION", "evaluation"),
    }
    report = rewrap(app_repository(), evaluation_repository(), ciphers, batch=batch)
    for name, counts in report.items():
        print(
            f"{name}\trewrapped={counts['rewrapped']}\tfailed={counts['failed']}"
            f"\tunbound={counts['unbound']}"
        )
    return 1 if any(c["failed"] or c["unbound"] for c in report.values()) else 0


def export_options(argv):
    options, rest = {}, list(argv)
    while rest:
        flag = rest.pop(0)
        if flag == "--with-emails" and "with_emails" not in options:
            options["with_emails"] = True
        elif flag == "--ttl-days" and rest and rest[0].isdecimal():
            options["ttl_days"] = int(rest.pop(0))
            if not 1 <= options["ttl_days"] <= 365:
                raise SystemExit("--ttl-days must be 1-365")
        else:
            raise SystemExit(__doc__)
    return options


def main(argv):
    if argv == ["migrate"]:
        return migrate()
    if len(argv) == 2 and argv[0] == "account":
        return account(argv[1])
    if len(argv) == 4 and argv[:2] == ["round", "create"] and argv[3].startswith(
        "--days="
    ):
        argv = [*argv[:3], "--days", argv[3].split("=", 1)[1]]
    if len(argv) == 5 and argv[:2] == ["round", "create"] and argv[3] == "--days":
        if not argv[4].isdigit():
            raise SystemExit(__doc__)
        expires_at = create_round(app_repository(), argv[2], int(argv[4]))
        return print(f"round {argv[2]} open until {expires_at}")
    if len(argv) == 3 and argv[:2] == ["round", "close"]:
        closed = close_round(app_repository(), argv[2])
        return print(f"round {argv[2]} " + ("closed" if closed else "not open"))
    if argv == ["round", "list"]:
        for value in list_rounds(app_repository()):
            print(
                f"{value['id']}\t{'open' if value['active'] else 'closed'}"
                f"\texpires_at={value['expires_at']}\trecordings={value['recordings']}"
            )
        return None
    if len(argv) >= 4 and argv[0] == "export-round" and argv[2] == "--out":
        options = export_options(argv[4:])
        count = asyncio.run(
            export_round(
                app_repository(), evaluation_store(), argv[1], argv[3], **options
            )
        )
        return print(f"exported {count}")
    if argv == ["list-exports"]:
        now = int(app_repository().clock())
        for value in list_exports(app_repository()):
            state = (
                "purged"
                if value["purged_at"] is not None
                else "expired"
                if value["expires_at"] <= now
                else "live"
            )
            print(
                f"{value['id']}\t{value['round_id']}\t{state}\trows={value['rows']}"
                f"\toperator={value['operator']}\tcreated_at={value['created_at']}"
                f"\texpires_at={value['expires_at']}"
                f"\temails={'yes' if value['with_emails'] else 'no'}\t{value['path']}"
            )
        return None
    if argv in (["purge-exports"], ["purge-exports", "--all"]):
        report = purge_exports(app_repository(), everything=argv[1:] == ["--all"])
        for identity, outcome in report:
            print(f"{identity}\t{outcome}")
        if any(outcome.startswith("failed") for _, outcome in report):
            raise SystemExit(1)
        return None
    if argv and argv[0] == "rewrap":
        status = rewrap_command(argv[1:])
        if status:
            raise SystemExit(status)
        return None
    raise SystemExit(__doc__)


if __name__ == "__main__":
    main(sys.argv[1:])
