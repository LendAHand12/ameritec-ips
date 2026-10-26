"""Housekeeping worker, started with `python -m facetech_auth.serve worker`.

Each pass schedules expired or revoked templates and captures for purge, purges
them, retries provider logouts and deletes expired bookkeeping rows. With an
admin client configured it also erases face data of accounts deleted in
Keycloak. Jobs are bounded and safe to repeat, so a pass that dies is picked up
by the next. Nothing else runs these jobs; without this process biometric data
would not be deleted.
"""

import asyncio
import logging
import time

from . import metrics
from .postgres import drain_logout_outbox

logger = logging.getLogger(__name__)
INTERVAL_SECONDS = 60
DRAIN_BATCH = 20
MAX_BATCHES = 50  # up to 1000 purges per pass


async def job(name, call, rows):
    metrics.JOB_RUNS.inc(job=name)
    try:
        result = await call()
    except Exception:
        metrics.JOB_FAILURES.inc(job=name)
        raise
    metrics.JOB_ROWS.inc(rows(result), job=name)
    return result


async def drain(lifecycle):
    completed = failed = 0
    for _ in range(MAX_BATCHES):
        result = await lifecycle.drain(limit=DRAIN_BATCH)
        completed += result["completed"]
        failed += result["failed"]
        if result["completed"] + result["failed"] < DRAIN_BATCH:
            break
    return {"completed": completed, "failed": failed}


async def run_once(lifecycle, sessions, accounts=None):
    marked = await job("expire", lifecycle.expire, lambda n: n)
    purged = await job("purge", lambda: drain(lifecycle), lambda r: r["completed"])
    logouts = await job(
        "logouts", lambda: drain_logout_outbox(sessions), lambda r: r["delivered"]
    )
    hygiene = await job("hygiene", lifecycle.hygiene, lambda r: sum(r.values()))
    summary = {
        "marked": marked,
        "purged": purged["completed"],
        "purge_failed": purged["failed"],
        "logouts_delivered": logouts["delivered"],
        "logouts_pending": logouts["pending"],
        "rows_expired": sum(hygiene.values()),
    }
    if accounts is not None:
        checked = await job("accounts", accounts.run, lambda r: r["erased"])
        summary["accounts_erased"] = checked["erased"]
    return summary


async def run(lifecycle, sessions, *, accounts=None, interval=INTERVAL_SECONDS):
    logger.info("HOUSEKEEPING_STARTED interval=%ss", interval)
    if accounts is None:
        logger.warning(
            "ACCOUNT_RECONCILIATION_DISABLED set AMFATEC_KEYCLOAK_ADMIN_CLIENT_ID and "
            "AMFATEC_KEYCLOAK_ADMIN_CLIENT_SECRET to erase face data of accounts "
            "deleted in Keycloak"
        )
    while True:
        try:
            summary = await run_once(lifecycle, sessions, accounts)
            metrics.LAST_PASS.set(time.time())
            if any(summary.values()):
                logger.info("HOUSEKEEPING %s", summary)
        except Exception:  # keep going through database outages
            logger.exception("HOUSEKEEPING_FAILED")
        heartbeat()
        await asyncio.sleep(interval)


def heartbeat():
    """Touch AMFATEC_HEARTBEAT_FILE, whose age the container healthcheck reads."""
    import os

    path = os.environ.get("AMFATEC_HEARTBEAT_FILE")
    if path:
        try:
            with open(path, "a"):
                os.utime(path)
        except OSError:
            logger.warning("HEARTBEAT_FAILED")
