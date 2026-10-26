"""Prometheus metrics and the internal /metrics and /ready listener.

Written by hand because a few counters and histograms are not worth another
pinned dependency. Route labels use templates, not raw paths, to keep the
label set small.

``serve_internal`` runs on its own plain-HTTP socket, outside the public
routes, and binds to loopback unless AMFATEC_METRICS_BIND says otherwise.
"""

import asyncio
import logging
import math
import threading

logger = logging.getLogger(__name__)
BUCKETS = (0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1.0, 2.5, 5.0, 10.0, 20.0)


def escape(value):
    return str(value).replace("\\", "\\\\").replace("\n", "\\n").replace('"', '\\"')


def labelled(name, names, values, extra=()):
    pairs = [*zip(names, values), *extra]
    if not pairs:
        return name
    return name + "{" + ",".join(f'{k}="{escape(v)}"' for k, v in pairs) + "}"


def number(value):
    if value == math.inf:
        return "+Inf"
    return repr(float(value)) if isinstance(value, float) else str(value)


class Metric:
    kind = ""

    def __init__(self, registry, name, help, labels=()):
        self.name, self.help, self.labels = name, help, tuple(labels)
        self._values = {}
        self._lock = threading.Lock()
        registry.add(self)

    def key(self, labels):
        if set(labels) != set(self.labels):
            raise ValueError(f"{self.name} takes labels {self.labels}")
        return tuple(str(labels[n]) for n in self.labels)

    def header(self):
        return [f"# HELP {self.name} {self.help}", f"# TYPE {self.name} {self.kind}"]


class Counter(Metric):
    kind = "counter"

    def inc(self, amount=1, **labels):
        key = self.key(labels)
        with self._lock:
            self._values[key] = self._values.get(key, 0) + amount

    def value(self, **labels):
        return self._values.get(self.key(labels), 0)

    def lines(self):
        with self._lock:
            items = sorted(self._values.items())
        return [f"{labelled(self.name, self.labels, k)} {number(v)}" for k, v in items]


class Gauge(Metric):
    """A gauge that is set directly or filled by `collect()` at scrape time."""

    kind = "gauge"

    def __init__(self, registry, name, help, labels=(), collect=None):
        super().__init__(registry, name, help, labels)
        self.collect = collect

    def set(self, value, **labels):
        key = self.key(labels)
        with self._lock:
            self._values[key] = value

    def lines(self):
        with self._lock:
            values = dict(self._values)
        if self.collect is not None:
            try:
                values.update(self.collect())
            except Exception:  # a broken collector must not break the scrape
                logger.warning("METRIC_COLLECT_FAILED name=%s", self.name)
        return [
            f"{labelled(self.name, self.labels, k)} {number(v)}"
            for k, v in sorted(values.items())
        ]


class Histogram(Metric):
    kind = "histogram"

    def __init__(self, registry, name, help, labels=(), buckets=BUCKETS):
        super().__init__(registry, name, help, labels)
        self.buckets = (*sorted(float(b) for b in buckets), math.inf)

    def observe(self, seconds, **labels):
        key = self.key(labels)
        with self._lock:
            counts, total = self._values.get(key, ([0] * len(self.buckets), 0.0))
            for i, bound in enumerate(self.buckets):
                if seconds <= bound:
                    counts[i] += 1
            self._values[key] = (counts, total + seconds)

    def count(self, **labels):
        value = self._values.get(self.key(labels))
        return value[0][-1] if value else 0

    def lines(self):
        with self._lock:
            items = sorted((k, (list(c), s)) for k, (c, s) in self._values.items())
        out = []
        for key, (counts, total) in items:
            for bound, count in zip(self.buckets, counts):
                le = (("le", number(bound)),)
                out.append(
                    f"{labelled(self.name + '_bucket', self.labels, key, le)} {count}"
                )
            out.append(f"{labelled(self.name + '_sum', self.labels, key)} {total!r}")
            out.append(
                f"{labelled(self.name + '_count', self.labels, key)} {counts[-1]}"
            )
        return out


class Registry:
    def __init__(self):
        self.metrics = []

    def add(self, metric):
        self.metrics.append(metric)

    def render(self):
        lines = []
        for metric in self.metrics:
            lines += metric.header() + metric.lines()
        return ("\n".join(lines) + "\n").encode()


REGISTRY = Registry()
REQUESTS = Counter(
    REGISTRY, "facetech_http_requests_total", "HTTP requests answered.",
    ("route", "method", "status"),
)  # fmt: skip
REQUEST_SECONDS = Histogram(
    REGISTRY, "facetech_http_request_duration_seconds",
    "Time to answer an HTTP request.", ("route", "method", "status"),
)  # fmt: skip
REJECTIONS = Counter(
    REGISTRY, "facetech_admission_rejections_total",
    "Requests refused by admission (BUSY) or a rate limit (RATE_LIMITED).", ("code",),
)  # fmt: skip
ENGINE_SECONDS = Histogram(
    REGISTRY, "facetech_engine_call_duration_seconds",
    "Gateway to engine calls, by engine status or 'unavailable'.", ("outcome",),
)  # fmt: skip
INTROSPECTION_SECONDS = Histogram(
    REGISTRY, "facetech_introspection_duration_seconds",
    "Token introspection calls to the identity provider.", ("outcome",),
)  # fmt: skip
INTROSPECTION_CACHE = Counter(
    REGISTRY, "facetech_introspection_cache_total",
    "Token introspection cache lookups, by result (hit, miss).", ("result",),
)  # fmt: skip
POOLS = {}
POOL_CHECKED_OUT = Gauge(
    REGISTRY, "facetech_db_pool_checked_out",
    "Database connections currently checked out of the pool.", ("database",),
    collect=lambda: {(name,): pool.checkedout() for name, pool in POOLS.items()},
)  # fmt: skip
JOB_RUNS = Counter(
    REGISTRY, "facetech_worker_job_runs_total", "Worker job runs.", ("job",)
)
JOB_FAILURES = Counter(
    REGISTRY, "facetech_worker_job_failures_total", "Worker job runs that raised.",
    ("job",),
)  # fmt: skip
JOB_ROWS = Counter(
    REGISTRY, "facetech_worker_job_rows_total",
    "Rows (or items) a worker job acted on.", ("job",),
)  # fmt: skip
LAST_PASS = Gauge(
    REGISTRY, "facetech_worker_last_pass_timestamp_seconds",
    "Unix time the last worker pass finished without an error.",
)  # fmt: skip
ERASURES = Counter(
    REGISTRY, "facetech_account_erasures_total",
    "Accounts whose face data was erased after deletion at the identity provider.",
)  # fmt: skip


def watch_pool(name, engine):
    POOLS[name] = engine.pool


class Readiness:
    """Named async checks run in parallel, each with its own timeout."""

    def __init__(self, checks, *, timeout=3.0):
        self.checks, self.timeout = dict(checks), timeout
        self._failed = None

    async def one(self, check):
        try:
            async with asyncio.timeout(self.timeout):
                await check()
            return True
        except Exception:
            return False

    async def check(self):
        results = await asyncio.gather(*(self.one(c) for c in self.checks.values()))
        failed = [name for name, ok in zip(self.checks, results) if not ok]
        if failed != self._failed:
            (logger.warning if failed else logger.info)(
                "READINESS %s", "failed=" + ",".join(failed) if failed else "ready"
            )
            self._failed = failed
        return failed


async def respond(writer, status, reason, body, media="application/json"):
    writer.write(
        f"HTTP/1.1 {status} {reason}\r\nContent-Type: {media}\r\n"
        f"Content-Length: {len(body)}\r\nCache-Control: no-store\r\n"
        "Connection: close\r\n\r\n".encode()
        + body
    )
    await writer.drain()


async def serve_internal(host, port, readiness, *, registry=REGISTRY):
    """Serve GET /metrics and GET /ready, one request per connection."""

    async def handle(reader, writer):
        try:
            async with asyncio.timeout(5):
                head = await reader.readuntil(b"\r\n\r\n")
            parts = head.split(b"\r\n", 1)[0].split(b" ")
            if len(parts) != 3 or parts[0] != b"GET":
                await respond(writer, 405, "Method Not Allowed", b"")
            elif parts[1] == b"/metrics":
                await respond(
                    writer, 200, "OK", registry.render(),
                    "text/plain; version=0.0.4; charset=utf-8",
                )  # fmt: skip
            elif parts[1] == b"/ready":
                failed = await readiness.check()
                if failed:
                    body = '{"status":"not_ready","failed":["%s"]}' % '","'.join(failed)
                    await respond(writer, 503, "Service Unavailable", body.encode())
                else:
                    await respond(writer, 200, "OK", b'{"status":"ready"}')
            else:
                await respond(writer, 404, "Not Found", b"")
        except (
            TimeoutError,
            ValueError,
            ConnectionError,
            asyncio.IncompleteReadError,
            asyncio.LimitOverrunError,  # a head over 8 KiB
        ):
            pass
        finally:
            writer.close()

    return await asyncio.start_server(handle, host, port, limit=8192)
