#!/usr/bin/env bash
# Each port of the running test stack takes only its protocol, group and callers (as facetec's
# scripts/transport.sh), tried with openssl s_client from the pki image inside the stack's network,
# holding the keys that caller holds; a try counts as answered only on an HTTP status line, and an
# answered try must have negotiated the group it offered.
#   proxy:8443         TLS 1.3 with X25519MLKEM768 answered; X25519 alone, ML-KEM-768 alone, TLS 1.2 refused
#   gateway:5000       the IPS server: ML-KEM-768 with the proxy's client certificate answered; no certificate,
#                      the server's own (another caller), one from another CA, X25519MLKEM768, X25519 and
#                      TLS 1.2 refused
#   facetec-stub:9000  the face service: the server's client certificate answered, the proxy's refused
#   mongo:27017        the database: TLS 1.3 with the server's client certificate answered; no certificate,
#                      one from another CA and TLS 1.2 refused; through the driver, the same address
#                      without TLS refused
# Then the proxy's headers: HSTS everywhere, the face page's own policy and camera permission, /app's
# redirect, and the types of the face detector's module and WebAssembly files.
set -uo pipefail
cd "$(dirname "$0")/../.."
export MSYS_NO_PATHCONV=1
export COMPOSE_PROJECT_NAME=${COMPOSE_PROJECT_NAME:-ips-test}
P=$COMPOSE_PROJECT_NAME
compose() { docker compose -f docker-compose.yml -f docker-compose.test.yml "$@"; }

# probes USER folder=subpath...: a shell in the pki image as the user that owns those keys
probes() {
  local user=$1 m mounts=()
  shift
  for m in "$@"; do mounts+=(--mount "type=volume,src=${P}_pki,dst=/${m%%=*},volume-subpath=${m#*=},readonly"); done
  docker run --rm -i --memory 256m --cpus 1 --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges \
    --user "$user" --network "${P}_default" "${mounts[@]}" --entrypoint bash ips-pki -s
}

LIB=$(cat <<'EOF'
set -uo pipefail
bad=0
# probe accept|refuse, what, host:port, the group it must negotiate, then s_client options
probe() {
  local expect=$1 what=$2 hostport=$3 want=$4 out got group
  shift 4
  local host=${hostport%:*}
  out=$({ printf 'GET /api/health HTTP/1.1\r\nHost: %s\r\nConnection: close\r\n\r\n' "$host"; sleep 1; } |
    timeout 10 openssl s_client -connect "$hostport" -servername "$host" "$@" 2>&1 | tr -d '\0')
  got=refuse
  # MongoDB answers an HTTP request on its own port with an HTTP/1.0 status line
  grep -aqE 'HTTP/1\.[01] [0-9]{3}' <<<"$out" && got=accept
  grep -aqE 'connect:errno|BIO_lookup|Name or service not known|Connection refused' <<<"$out" && got=unreachable
  # OpenSSL 3.5 names an ML-KEM group on one line and a classic one (X25519, the database's) on another
  group=$(grep -aoE 'Negotiated TLS1\.3 group: [A-Za-z0-9]+|Peer Temp Key: [A-Za-z0-9]+' <<<"$out" | head -1)
  group=${group##* }
  if [ "$got" = accept ] && [ "$group" != "$want" ]; then got="accept with ${group:-no group}"; fi
  if [ "$got" = "$expect" ]; then echo "PASS  $what: $got${group:+ ($group)}"; else echo "FAIL  $what: $got, expected $expect"; bad=1; fi
}
EOF
)

# As the proxy (uid 101 owns its keys): the public port, then the server as its one caller
probes 101 nginx=nginx pub=public <<EOF
$LIB
openssl req -x509 -newkey ML-DSA-44 -nodes -keyout /tmp/other.key -out /tmp/other.crt -days 1 -subj /CN=other >/dev/null 2>&1
PUB="-CAfile /pub/ca.crt"
probe accept "proxy, TLS 1.3 X25519MLKEM768" proxy:8443 X25519MLKEM768 -tls1_3 -groups X25519MLKEM768 \$PUB
probe refuse "proxy, X25519 alone" proxy:8443 - -tls1_3 -groups X25519 \$PUB
probe refuse "proxy, ML-KEM-768 alone" proxy:8443 - -tls1_3 -groups MLKEM768 \$PUB
probe refuse "proxy, TLS 1.2" proxy:8443 - -tls1_2 \$PUB
ME="-CAfile /nginx/ca.crt -cert /nginx/client.crt -key /nginx/client.key"
probe accept "server, ML-KEM-768, the proxy's certificate" gateway:5000 MLKEM768 -tls1_3 -groups MLKEM768 \$ME
probe refuse "server, no certificate" gateway:5000 - -tls1_3 -groups MLKEM768 -CAfile /nginx/ca.crt
probe refuse "server, a certificate from another CA" gateway:5000 - -tls1_3 -groups MLKEM768 -CAfile /nginx/ca.crt -cert /tmp/other.crt -key /tmp/other.key
probe refuse "server, X25519MLKEM768" gateway:5000 - -tls1_3 -groups X25519MLKEM768 \$ME
probe refuse "server, X25519" gateway:5000 - -tls1_3 -groups X25519 \$ME
probe refuse "server, TLS 1.2" gateway:5000 - -tls1_2 \$ME
probe refuse "face service, the proxy's certificate" facetec-stub:9000 - -tls1_3 -groups MLKEM768 \$ME
exit \$bad
EOF
a=$?

# As the server (uid 1000 owns its keys): the face service answers it; the server refuses its own certificate
probes 1000 gw=gateway <<EOF
$LIB
GW="-CAfile /gw/ca.crt -cert /gw/client.crt -key /gw/client.key"
probe accept "face service, ML-KEM-768, the server's certificate" facetec-stub:9000 MLKEM768 -tls1_3 -groups MLKEM768 \$GW
probe refuse "server, another caller's certificate (its own)" gateway:5000 - -tls1_3 -groups MLKEM768 \$GW
openssl req -x509 -newkey EC -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout /tmp/ec.key -out /tmp/ec.crt -days 1 -subj /CN=other >/dev/null 2>&1
DB="-CAfile /gw/mongo-ca.crt"
probe accept "database, TLS 1.3, the server's certificate" mongo:27017 X25519 -tls1_3 \$DB -cert /gw/mongo-client.pem
probe refuse "database, no certificate" mongo:27017 - -tls1_3 \$DB
probe refuse "database, a certificate from another CA" mongo:27017 - -tls1_3 \$DB -cert /tmp/ec.crt -key /tmp/ec.key
probe refuse "database, TLS 1.2" mongo:27017 - -tls1_2 \$DB -cert /gw/mongo-client.pem
exit \$bad
EOF
b=$?

# The database through the driver, as the server uses it: its TLS settings answer, the same address
# without TLS is refused
compose exec -T server node -e '
  const mongoose = require("mongoose");
  const uri = process.env.MONGODB_URI;
  const tryIt = (u) => mongoose.createConnection(u, { serverSelectionTimeoutMS: 4000 }).asPromise()
    .then((c) => c.close().then(() => "connected"), (e) => `refused (${e.name})`);
  (async () => {
    const tls = await tryIt(uri);
    const plain = await tryIt(uri.split("?")[0]);
    const ok = tls === "connected" && plain.startsWith("refused");
    console.log(`${ok ? "PASS" : "FAIL"}  database through the driver: with TLS ${tls}, without TLS ${plain}`);
    process.exit(ok ? 0 : 1);
  })();'
d=$?

# The proxy's headers, as a browser reads them
compose exec -T -e NODE_EXTRA_CA_CERTS=/pki-public/ca.crt server node -e '
  const get = (p) => fetch(`https://proxy:8443${p}`, { redirect: "manual" });
  const out = [];
  let bad = 0;
  const check = (what, ok, seen) => { out.push(`${ok ? "PASS" : "FAIL"}  ${what}: ${seen}`); if (!ok) bad = 1; };
  (async () => {
    const home = await get("/");
    const hsts = home.headers.get("strict-transport-security") ?? "";
    check("site: HSTS, no framing", home.status === 200 && /max-age=31536000/.test(hsts) && /frame-ancestors .none./.test(home.headers.get("content-security-policy") ?? ""), `${home.status}, ${hsts}`);
    const app = await get("/app?check=1&next=/account");
    check("/app sends the browser to the face page, keeping the query", app.status === 302 && app.headers.get("location") === "/verify/index.html?check=1&next=/account", `${app.status} ${app.headers.get("location")}`);
    const page = await get("/verify/index.html");
    const csp = page.headers.get("content-security-policy") ?? "";
    check("face page: its own scripts and WebAssembly only, the camera for this origin", page.status === 200 && /script-src .self. .wasm-unsafe-eval./.test(csp) && /default-src .none./.test(csp) && /camera=\(self\)/.test(page.headers.get("permissions-policy") ?? "") && /max-age/.test(page.headers.get("strict-transport-security") ?? ""), `${page.status}, ${csp.slice(0, 60)}...`);
    const mjs = await get("/vendor/mediapipe/vision_bundle.mjs");
    const wasm = await get("/vendor/mediapipe/wasm/vision_wasm_internal.wasm");
    check("face detector files: module and WebAssembly types", mjs.headers.get("content-type")?.startsWith("application/javascript") && wasm.headers.get("content-type") === "application/wasm", `${mjs.headers.get("content-type")}, ${wasm.headers.get("content-type")}`);
    console.log(out.join("\n"));
    process.exit(bad);
  })().catch((e) => { console.log(`FAIL  proxy headers: ${e.message}`); process.exit(1); });'
c=$?

[ "$a$b$c$d" = 0000 ] || { echo "TRANSPORT CHECKS FAILED"; exit 1; }
echo "ALL TRANSPORT CHECKS PASS"
