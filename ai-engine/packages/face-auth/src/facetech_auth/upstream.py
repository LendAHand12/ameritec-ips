"""Long-lived HTTP connection pools for Keycloak and the engine.

Reusing connections saves a TLS handshake per call. Clients use an explicit TLS
context, ignore proxy and CA settings from the environment, and do not follow
redirects.
"""

import asyncio

import httpx

LIMITS = httpx.Limits(max_connections=100, max_keepalive_connections=20)


class Borrowed(httpx.AsyncBaseTransport):
    """Wraps the shared pool so closing a client does not close the pool."""

    def __init__(self, pool):
        self.pool = pool

    async def handle_async_request(self, request):
        return await self.pool.handle_async_request(request)

    async def aclose(self):
        pass


class Upstream:
    """A pool tied to the event loop that opened it, reopened on a new loop."""

    def __init__(self, *, verify, timeout, transport=None):
        # Tests pass a mock `transport` in place of the network pool.
        self.verify, self.timeout, self.transport = verify, timeout, transport
        self._pool = self._client = self._loop = None

    def open(self):
        loop = asyncio.get_running_loop()
        if self._client is None or self._loop is not loop:
            self._pool = self.transport or httpx.AsyncHTTPTransport(
                verify=self.verify, trust_env=False, limits=LIMITS
            )
            self._client = self.client_on(Borrowed(self._pool))
            self._loop = loop
        return self._client

    def client_on(self, transport, cls=httpx.AsyncClient, **kwargs):
        return cls(
            timeout=self.timeout,
            trust_env=False,
            verify=self.verify,
            follow_redirects=False,
            transport=transport,
            **kwargs,
        )

    def borrowed(self):
        """A transport over the shared pool, for clients that keep per-call state."""
        self.open()
        return Borrowed(self._pool)

    async def aclose(self):
        pool, loop = self._pool, self._loop
        self._pool = self._client = self._loop = None
        if pool is not None and loop is asyncio.get_running_loop():
            await pool.aclose()
