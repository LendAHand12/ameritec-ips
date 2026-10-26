#!/usr/bin/env bash
# Checks the running test stack. scripts/test.sh runs it between start and stop; it also runs on
# its own against a stack started with the same compose files and project name.
set -uo pipefail
cd "$(dirname "$0")/../.."
export COMPOSE_PROJECT_NAME=${COMPOSE_PROJECT_NAME:-ips-test}
compose() { docker compose -f docker-compose.yml -f docker-compose.test.yml "$@"; }
failed=0
check() { # name, then the command
  local name=$1 out
  shift
  if out=$("$@" 2>&1); then echo "PASS  $name: $out"; else echo "FAIL  $name: $out"; failed=1; fi
}

# Node 24.7 or newer on OpenSSL 3.5 or newer, with ML-KEM-768 and ML-DSA-44 in WebCrypto: the
# test facetec's envelope.mjs makes before it falls back to wasm.
check "server runtime" compose exec -T server node --no-warnings=ExperimentalWarning -e '
  const [maj, min] = process.versions.node.split(".").map(Number);
  const [omaj, omin] = process.versions.openssl.split(".").map(Number);
  const v = `node ${process.versions.node}, openssl ${process.versions.openssl}`;
  Promise.all([
    crypto.subtle.generateKey({ name: "ML-KEM-768" }, true, ["encapsulateBits", "decapsulateBits"]),
    crypto.subtle.generateKey({ name: "ML-DSA-44" }, true, ["sign", "verify"]),
  ]).then(() => {
    console.log(`${v}, ML-KEM-768 and ML-DSA-44 keys made in WebCrypto`);
    process.exit((maj > 24 || (maj === 24 && min >= 7)) && (omaj > 3 || (omaj === 3 && omin >= 5)) ? 0 : 1);
  }, (e) => {
    console.log(`${v}: ${e.message}`);
    process.exit(1);
  });'

services() {
  local s state out=""
  for s in mongo server proxy facetec-stub mail; do
    state=$(compose ps --format '{{.State}} {{.Health}}' "$s" 2>/dev/null)
    [ "$state" = "running healthy" ] || { echo "$s: ${state:-not running}"; return 1; }
    out+="$s healthy, "
  done
  state=$(compose ps --all --format '{{.State}} {{.ExitCode}}' pki 2>/dev/null)
  [ "$state" = "exited 0" ] || { echo "pki: ${state:-missing}"; return 1; }
  echo "${out}pki exited 0"
}
check "services" services

# Through the public proxy, as a browser reaches it, trusting the stack's public CA
check "server answers through the proxy" compose exec -T -e NODE_EXTRA_CA_CERTS=/pki-public/ca.crt server node -e '
  fetch("https://proxy:8443/api/health").then(async (r) => {
    console.log(r.status, await r.text());
    process.exit(r.ok ? 0 : 1);
  }, (e) => {
    console.log(e.message);
    process.exit(1);
  });'

# The server's certificates from the pki service, used the way the face routes will use them:
# TLS 1.3, ML-KEM-768 the only group offered, the server's client certificate.
check "face service over mutual TLS with ML-KEM-768" compose exec -T server node -e '
  const fs = require("node:fs");
  const req = require("node:https").get({
    host: "facetec-stub", port: 9000, path: "/health",
    ca: fs.readFileSync("/tls/ca.crt"), cert: fs.readFileSync("/tls/client.crt"), key: fs.readFileSync("/tls/client.key"),
    minVersion: "TLSv1.3", ecdhCurve: "MLKEM768", ciphers: "TLS_AES_256_GCM_SHA384",
  }, (res) => {
    // Read while the connection is still attached; after the reply ends it goes back to the agent.
    const tls = `${res.socket.getProtocol()} ${res.socket.getCipher().name}`;
    let body = "";
    res.on("data", (d) => (body += d));
    res.on("end", () => {
      console.log(`${tls}, ${res.statusCode} ${body}`);
      process.exit(res.statusCode === 200 && JSON.parse(body).mode === "stub" ? 0 : 1);
    });
  });
  req.on("error", (e) => {
    console.log(e.message);
    process.exit(1);
  });'

# An env file that says development cannot switch production off: docker-compose.yml sets NODE_ENV
check "production mode: an env file saying development is overridden" bash -c '
  f=$(mktemp)
  printf "NODE_ENV=development\n" > "$f"
  got=$(IPS_ENV_FILE=$(cygpath -w "$f" 2>/dev/null || echo "$f") docker compose -f docker-compose.yml -f docker-compose.test.yml config --format json server 2>&1 |
    grep -oE "\"NODE_ENV\": *\"[a-z]+\"" | sort -u | tr -d "\n")
  rm -f "$f"
  echo "server ${got:-has no NODE_ENV}"
  [ "$got" = "\"NODE_ENV\": \"production\"" ]'

[ "$failed" = 0 ] || { echo "CHECKS FAILED"; exit 1; }
echo "ALL CHECKS PASS"
