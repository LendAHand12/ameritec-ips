"""Rate limits and concurrency caps.

``Window`` counts requests per key over a sliding window. Keys are the actor id
or a source address the server resolved itself, not anything the caller sends,
so a new session or a forged X-Forwarded-For cannot reset them. ``Admission``
caps expensive work in flight and answers BUSY past the cap instead of
queueing. ``Limits`` holds the configured values.

Every refusal carries Retry-After so clients back off.
"""

import contextlib
import math
import time
from collections import OrderedDict, deque

from .contracts import Denied

BODY_LIMIT = 481_964  # bytes, for both services
# Deadline for receiving a whole body, so a slow client cannot hold a worker.
# Not measured against real participant networks; it is a cautious guess.
BODY_SECONDS = 15
BUSY_RETRY_AFTER = 2

# Timeouts, outermost first. Each has to outlast the one inside it:
#   SDK SCAN_TIMEOUT_MS (20 s) > ENGINE_TIMEOUT_S > SCANS_ADMITTED x PAD_SCAN_TIMEOUT_S
# The engine runs one scan at a time, so the last admitted caller waits for all
# the scans ahead of it. PAD_SCAN_TIMEOUT_S mirrors the engine's
# anti_spoof.SCAN_TIMEOUT_S, and FrozenAnalyzer will not start if the engine's is
# larger. On the VPS a scan took 3.3-3.9 s, so 7 s is about twice the worst seen.
PAD_SCAN_TIMEOUT_S = 7.0
SCANS_ADMITTED = 2
ENGINE_TIMEOUT_S = SCANS_ADMITTED * PAD_SCAN_TIMEOUT_S + 2.0  # 16 s


class Window:
    """Sliding-window counter. ``keys`` caps how many keys are remembered.

    Counters are per process. That is fine with one gateway and one engine per
    host; a second replica would need a shared counter.
    """

    def __init__(self, limit, seconds, *, keys=4096, clock=time.monotonic):
        self.limit, self.seconds, self.keys, self.clock = limit, seconds, keys, clock
        self._hits: OrderedDict[str, deque] = OrderedDict()

    def retry_after(self, key):
        """Seconds to wait, or 0 if the call is allowed (and counted)."""
        now = self.clock()
        hits = self._hits.get(key)
        if hits is None:
            hits = self._hits[key] = deque()
        self._hits.move_to_end(key)
        while hits and hits[0] <= now - self.seconds:
            hits.popleft()
        if len(hits) >= self.limit:
            # With a zero limit there is no earlier hit to wait for.
            oldest = hits[0] if hits else now
            return max(1, math.ceil(oldest + self.seconds - now))
        hits.append(now)
        while len(self._hits) > self.keys:
            self._hits.popitem(last=False)
        return 0

    def enforce(self, key):
        wait = self.retry_after(key)
        if wait:
            raise Denied("RATE_LIMITED", 429, retry_after=wait)


class Admission:
    """Caps work in flight. A plain counter is enough on a single event loop."""

    def __init__(
        self,
        limit,
        *,
        retry_after=BUSY_RETRY_AFTER,
        message="service is at capacity; retry shortly",
    ):
        self.limit, self.retry_after, self.active = limit, retry_after, 0
        self.message = message

    @contextlib.asynccontextmanager
    async def hold(self):
        if self.active >= self.limit:
            raise Denied("BUSY", 503, self.message, retry_after=self.retry_after)
        self.active += 1
        try:
            yield
        finally:
            self.active -= 1


class Limits:
    """The configured limits.

    Measured on a loopback stack on 20 September 2026:

    * The gateway served 36.1 unauthenticated auth requests and 23.6
      authenticated requests per second. The windows below are two orders of
      magnitude lower, so they limit demand rather than protect capacity.
    * One OIDC sign-in took 4.06 s and makes two auth calls.
    * The engine runs one scan at a time, at 2.17-2.51 s per 12-frame scan in
      production and 4.03-4.51 s on the development laptop.

    Real demand has not been measured. The windows are sized from capture
    timing and the cost of a sign-in, not from observed usage.
    """

    def __init__(self, *, clock=time.monotonic):
        self.source = Window(300, 60, clock=clock)  # any request, per source
        # Unauthenticated /auth/*. A sign-in makes two calls and a whole team may
        # share one NAT address, so this allows 30 sign-ins a minute from one
        # address. 20 a minute turned out to block our own provider test suite.
        self.auth_source = Window(60, 60, clock=clock)
        self.actor = Window(120, 60, clock=clock)  # any request, per principal
        # A capture takes about 16 s, so a real participant stays well under 10
        # scans a minute. Admission below is what stops one principal taking
        # the whole engine.
        self.scan = Window(10, 60, clock=clock)
        # Concurrent scans the gateway lets through (see the timeout chain above).
        # Three fit the laptop's timings but not the VPS's 4.4-5.0 s scans.
        self.scans = Admission(SCANS_ADMITTED)
