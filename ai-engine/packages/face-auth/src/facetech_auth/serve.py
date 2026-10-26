"""Service entry point: `python -m facetech_auth.serve gateway|engine|worker`.

All configuration comes from the process environment, set by the orchestrator.
No .env file is read. The engine always runs the real analyzer, and the gateway
sits behind the browser panel. A missing or malformed value stops startup, and
nothing that affects security has a default.

Environment variables. Values are secrets or deployment settings; a service in
parentheses means only that service reads it.

Origins and identity provider
  AMFATEC_ORIGIN, AMFATEC_ENGINE_ORIGIN
      https origins, no path.
  AMFATEC_OIDC_ISSUER, AMFATEC_OIDC_CLIENT_ID, AMFATEC_OIDC_CLIENT_SECRET,
  AMFATEC_OIDC_AUDIENCE
  AMFATEC_SELF_REGISTRATION (gateway, optional)
      "true" lets new sign-ins create their own participant account.
  AMFATEC_TRUSTED_PROXY (gateway, required)
      Comma-separated addresses of the reverse proxies in front. The last
      X-Forwarded-For hop they add is used as the rate-limit source. Use the
      literal "direct" when there is no proxy.

Gateway to engine
  AMFATEC_ENGINE_KEY
      Shared secret, at least 32 characters.
  AMFATEC_ENGINE_KEY_PREVIOUS (optional)
      The key being retired. The engine still accepts it; the gateway does not
      send it.
  AMFATEC_TLS_CERT, AMFATEC_TLS_KEY
      This service's certificate. The gateway also presents it to the engine.
  AMFATEC_INTERNAL_CA (gateway, engine)
      The internal CA. The gateway verifies the engine with it, and the engine
      requires client certificates signed by it.
  AMFATEC_CA_FILE
      Public CAs plus the internal CA, used to verify the identity provider.

Databases
  AMFATEC_DB_HOST, AMFATEC_DB_PORT, AMFATEC_DB_USER, AMFATEC_DB_PASSWORD
  AMFATEC_DB_NAME, AMFATEC_EVAL_DB_NAME
  AMFATEC_EVAL_DB_USER, AMFATEC_EVAL_DB_PASSWORD (gateway, worker)
      The evaluation database has its own role.

Keys (all 32 bytes, base64)
  AMFATEC_TOKEN_KEY_ID, AMFATEC_TOKEN_KEY (gateway, worker)
  AMFATEC_TOKEN_KEY_RETIRING_ID, AMFATEC_TOKEN_KEY_RETIRING (gateway, worker, optional)
      A retiring token key. Existing sessions stay readable; new ones use the
      active key.
  AMFATEC_DATA_KEYS, AMFATEC_DATA_KEY_ACTIVE (engine)
  AMFATEC_EVALUATION_KEYS, AMFATEC_EVALUATION_KEY_ACTIVE (gateway, worker)
      "kid:base64,kid:base64", plus the kid that seals new data. Stored data
      opens with the kid it names. A single AMFATEC_DATA_KEY or
      AMFATEC_EVALUATION_KEY can be used instead and gets kid "v1".

Service settings
  AMFATEC_TEMPLATE_TTL_DAYS (engine)
      1-365. Each template expires this long after it was enrolled.
  AMFATEC_ROUND_ID (gateway)
  AMFATEC_ENGINE_ROOT (engine)
      Directory holding the `facetech_engine` package and its models.
  AMFATEC_PAGE_ROOT, AMFATEC_SDK_BUNDLE (gateway)
      apps/verify and packages/face-sdk/dist/index.js.
  AMFATEC_BIND, AMFATEC_PORT
  AMFATEC_LOG_LEVEL (optional)
      debug, info (default), warning or error. Logs are JSON lines on stderr.
  AMFATEC_METRICS_PORT, AMFATEC_METRICS_BIND (optional)
      Internal plain-HTTP listener for /metrics and /ready, 127.0.0.1:9102 by
      default. "off" disables it. Do not publish this port.
  AMFATEC_INTROSPECTION_CACHE_S (optional)
      0-60, default 20. How long a successful token introspection is reused,
      capped at the token's expiry. 0 asks the provider every time.
  AMFATEC_KEYCLOAK_ADMIN_CLIENT_ID, AMFATEC_KEYCLOAK_ADMIN_CLIENT_SECRET (worker, optional)
      A service-account client with realm-management view-users. The worker
      uses it to erase face data of accounts deleted in Keycloak. Without it
      that job does not run.
"""

import asyncio

import base64
import os
import re
import ssl
import sys


def need(name):
    value = os.environ.get(name, "")
    if not value:
        raise SystemExit(f"{name} is required")
    return value


def key(name):
    raw = base64.b64decode(need(name), validate=True)
    if len(raw) != 32:
        raise SystemExit(f"{name} must be 32 bytes, base64")
    return raw


def trusted_proxies():
    """Proxy peers whose last X-Forwarded-For hop is the rate-limit source.

    Required, with no default. Behind a proxy every request comes from the same
    peer, so a wrong value puts everyone in one rate-limit bucket and a single
    caller could lock out all the rest.
    """
    value = need("AMFATEC_TRUSTED_PROXY")
    if value == "direct":
        return ()
    peers = tuple(p.strip() for p in value.split(",") if p.strip())
    if not peers:
        raise SystemExit('AMFATEC_TRUSTED_PROXY must be addresses or "direct"')
    return peers


def optional_pair(id_name, key_name):
    """A rotation key pair must be set in full or not at all."""
    key_id = os.environ.get(id_name, "")
    if not key_id:
        if os.environ.get(key_name):
            raise SystemExit(f"{id_name} is required with {key_name}")
        return {}
    return {key_id: key(key_name)}


KEY_ID = re.compile(r"[A-Za-z0-9_.-]{1,80}")


def keyring(name, purpose):
    """Read AMFATEC_<name>_KEYS and _KEY_ACTIVE, or a single _KEY as kid "v1"."""
    from .encryption import Keyring

    many, active = f"AMFATEC_{name}_KEYS", f"AMFATEC_{name}_KEY_ACTIVE"
    single = f"AMFATEC_{name}_KEY"
    if not os.environ.get(many):
        if os.environ.get(active):
            raise SystemExit(f"{active} is set without {many}")
        return Keyring({"v1": key(single)}, "v1", purpose=purpose)
    if os.environ.get(single):
        # With both set it would be unclear which key seals new data.
        raise SystemExit(f"set {many} or {single}, not both")
    keys = {}
    for entry in os.environ[many].split(","):
        kid, _, value = entry.strip().partition(":")
        if not KEY_ID.fullmatch(kid) or kid in keys:
            raise SystemExit(f"{many}: each entry is kid:base64key, kids unique")
        try:
            raw = base64.b64decode(value, validate=True)
        except ValueError:
            raw = b""
        if len(raw) != 32:
            raise SystemExit(f"{many}: key {kid} must be 32 bytes, base64")
        keys[kid] = raw
    if need(active) not in keys:
        raise SystemExit(f"{active} names no key in {many}")
    return Keyring(keys, os.environ[active], purpose=purpose)


def cipher(name, purpose):
    from .encryption import EnvelopeCipher

    return EnvelopeCipher(keyring(name, purpose))


def template_ttl():
    days = int(need("AMFATEC_TEMPLATE_TTL_DAYS"))
    if not 1 <= days <= 365:
        raise SystemExit("AMFATEC_TEMPLATE_TTL_DAYS must be 1-365")
    return days * 86400


def database_url(name="AMFATEC_DB_NAME"):
    """`name` is the variable holding the database name."""
    import sqlalchemy as sa

    return sa.URL.create(
        "postgresql+psycopg",
        username=need("AMFATEC_DB_USER"),
        password=need("AMFATEC_DB_PASSWORD"),
        host=need("AMFATEC_DB_HOST"),
        port=int(need("AMFATEC_DB_PORT")),
        database=need(name),
    )


def oidc_config():
    from .config import Config

    origin = need("AMFATEC_ORIGIN")
    return Config(
        need("AMFATEC_OIDC_ISSUER"),
        need("AMFATEC_OIDC_CLIENT_ID"),
        need("AMFATEC_OIDC_CLIENT_SECRET"),
        need("AMFATEC_OIDC_AUDIENCE"),
        origin,
        origin + "/auth/callback",
        need("AMFATEC_ENGINE_ORIGIN"),
        need("AMFATEC_ENGINE_KEY"),
        os.environ.get("AMFATEC_ENGINE_KEY_PREVIOUS", ""),
    )


def introspection_cache():
    value = os.environ.get("AMFATEC_INTROSPECTION_CACHE_S", "20")
    if not value.isdecimal() or int(value) > 60:
        raise SystemExit("AMFATEC_INTROSPECTION_CACHE_S must be 0-60")
    return int(value)


def build_sessions(repository, tls, *, stores_tokens=True):
    from .oidc import Provider
    from .sessions import NoTokenVault, Sessions, TokenVault

    if stores_tokens:
        vault = TokenVault(
            {
                **optional_pair(
                    "AMFATEC_TOKEN_KEY_RETIRING_ID", "AMFATEC_TOKEN_KEY_RETIRING"
                ),
                need("AMFATEC_TOKEN_KEY_ID"): key("AMFATEC_TOKEN_KEY"),
            },
            need("AMFATEC_TOKEN_KEY_ID"),
        )
    else:
        vault = NoTokenVault()
    return Sessions(
        repository,
        Provider(
            oidc_config(), tls_context=tls, introspection_cache=introspection_cache()
        ),
        vault,
    )


def evaluation_store(url):
    from .evaluation_store import EvaluationStore
    from .postgres import PostgresRepository

    return EvaluationStore(
        PostgresRepository(
            url.set(
                database=need("AMFATEC_EVAL_DB_NAME"),
                username=need("AMFATEC_EVAL_DB_USER"),
                password=need("AMFATEC_EVAL_DB_PASSWORD"),
            )
        ),
        cipher("EVALUATION", "evaluation"),
    )


def outgoing_tls():
    """TLS for calls to Keycloak, using the CA bundle entry.sh assembles."""
    return ssl.create_default_context(cafile=need("AMFATEC_CA_FILE"))


def engine_client_tls():
    """Mutual TLS from the gateway to the engine, trusting only the internal CA."""
    context = ssl.create_default_context(cafile=need("AMFATEC_INTERNAL_CA"))
    context.load_cert_chain(need("AMFATEC_TLS_CERT"), need("AMFATEC_TLS_KEY"))
    return context


def server_tls(side):
    """uvicorn TLS options. Only the engine requires a client certificate."""
    options = {
        "ssl_certfile": need("AMFATEC_TLS_CERT"),
        "ssl_keyfile": need("AMFATEC_TLS_KEY"),
    }
    if side == "engine":
        options["ssl_cert_reqs"] = ssl.CERT_REQUIRED
        options["ssl_ca_certs"] = need("AMFATEC_INTERNAL_CA")
    return options


def metrics_address():
    port = os.environ.get("AMFATEC_METRICS_PORT", "9102")
    if port == "off":
        return None
    if not port.isdecimal() or not 1 <= int(port) <= 65535:
        raise SystemExit('AMFATEC_METRICS_PORT must be a port number or "off"')
    return os.environ.get("AMFATEC_METRICS_BIND", "127.0.0.1"), int(port)


async def start_internal(readiness):
    from .metrics import serve_internal

    address = metrics_address()
    if address is None:
        return None
    return await serve_internal(*address, readiness)


def account_reconciler(repository, provider):
    client_id = os.environ.get("AMFATEC_KEYCLOAK_ADMIN_CLIENT_ID", "")
    secret = os.environ.get("AMFATEC_KEYCLOAK_ADMIN_CLIENT_SECRET", "")
    if not client_id and not secret:
        return None
    if not (client_id and secret):
        raise SystemExit(
            "AMFATEC_KEYCLOAK_ADMIN_CLIENT_ID and _SECRET are set together or not at all"
        )
    from .accounts import AccountReconciler, KeycloakAdmin

    issuer = provider.config.issuer
    admin = KeycloakAdmin(issuer, client_id, secret, tls_context=provider.tls)
    return AccountReconciler(repository, admin, issuer)


def application(side):
    """Build the ASGI app and its readiness checks for the gateway or engine."""
    from . import metrics
    from .http import create_engine, create_gateway
    from .encryption import Unkeyed
    from .operations import PostgresOperations
    from .postgres import PostgresRepository

    proxies = trusted_proxies() if side == "gateway" else ()
    origin = need("AMFATEC_ORIGIN")
    url = database_url()
    repository = PostgresRepository(url)
    metrics.watch_pool("app", repository.engine)
    tls = outgoing_tls()
    sessions = build_sessions(repository, tls, stores_tokens=side == "gateway")
    if side == "gateway" and os.environ.get("AMFATEC_SELF_REGISTRATION") == "true":
        from .registration import ParticipantRegistration

        sessions.registration = ParticipantRegistration(repository, tenant="amfatec")
    else:
        sessions.registration = None
    if side == "engine":
        from .inference import FrozenAnalyzer

        ttl = template_ttl()
        root = need("AMFATEC_ENGINE_ROOT")
        sys.path.insert(0, root)
        engine = create_engine(
            sessions,
            operations=PostgresOperations(
                repository,
                cipher("DATA", "template"),
                analyzer=FrozenAnalyzer(root),
                template_ttl=ttl,
            ),
        )
        return engine, metrics.Readiness({"database": repository.ready})

    from .panel import Panel
    from .privacy import Recording

    evaluation = evaluation_store(url)
    metrics.watch_pool("evaluation", evaluation.repo.engine)
    gateway = create_gateway(
        sessions,
        operations=PostgresOperations(
            repository,
            # The gateway holds no template key. Only the engine can open templates.
            Unkeyed(),
            evaluation=evaluation,
            recording=Recording(
                repository, evaluation, round_id=need("AMFATEC_ROUND_ID")
            ),
        ),
        engine_tls_context=engine_client_tls(),
    )
    readiness = metrics.Readiness(
        {
            "database": repository.ready,
            "jwks": sessions.provider.jwks_ready,
            "engine": gateway.engine_reachable,
        }
    )
    panel = Panel(
        gateway,
        repository=repository,
        origin=origin,
        page_root=need("AMFATEC_PAGE_ROOT"),
        sdk_bundle=need("AMFATEC_SDK_BUNDLE"),
        trusted_proxies=proxies,
    )
    return panel, readiness


async def housekeeping():
    """Run the worker: purge expired data, retry logouts, erase deleted accounts."""
    from . import metrics
    from .contracts import SchemaMismatch, Unavailable
    from .lifecycle import Lifecycle
    from .postgres import PostgresRepository
    from .worker import run

    url = database_url()
    repository = PostgresRepository(url)
    metrics.watch_pool("app", repository.engine)
    evaluation = evaluation_store(url)
    metrics.watch_pool("evaluation", evaluation.repo.engine)
    sessions = build_sessions(repository, outgoing_tls())
    accounts = account_reconciler(repository, sessions.provider)
    try:
        await repository.ready()
    except SchemaMismatch as exc:
        raise SystemExit(exc.message) from None
    except Unavailable:
        pass  # each pass logs the outage until the database is back
    internal = await start_internal(metrics.Readiness({"database": repository.ready}))
    try:
        await run(Lifecycle(repository, evaluation), sessions, accounts=accounts)
    finally:
        if internal is not None:
            internal.close()
        await sessions.provider.aclose()
        if accounts is not None:
            await accounts.admin.aclose()
        repository.dispose()
        evaluation.repo.dispose()


async def serve(server, readiness):
    internal = await start_internal(readiness)
    try:
        await server.serve()
    finally:
        if internal is not None:
            internal.close()


def main():
    if len(sys.argv) != 2 or sys.argv[1] not in {"gateway", "engine", "worker"}:
        raise SystemExit("usage: python -m facetech_auth.serve gateway|engine|worker")
    from .logs import configure

    side = sys.argv[1]
    level = configure(side)
    if side == "worker":
        asyncio.run(housekeeping())
        return
    import uvicorn

    app, readiness = application(side)
    server = uvicorn.Server(
        uvicorn.Config(
            app,
            host=need("AMFATEC_BIND"),
            port=int(need("AMFATEC_PORT")),
            **server_tls(side),
            access_log=False,  # http.py writes its own access line
            log_config=None,  # keep the JSON handler from configure()
            log_level=level,
            proxy_headers=False,
            server_header=False,
            limit_concurrency=20,
        )
    )
    # A schema mismatch refuses startup, and uvicorn exits with status 3.
    asyncio.run(serve(server, readiness))


if __name__ == "__main__":
    main()
