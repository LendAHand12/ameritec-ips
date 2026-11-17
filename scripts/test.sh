#!/usr/bin/env bash
# The IPS test script: builds the images, starts the test stack (facetec-stub in place of the face
# engine), runs every check, then stops and removes the stack and its volumes, pass or fail.
# The face project's stub and assets images must be built first (AmeritecFace: docker compose
# --profile stub build).
#   bash scripts/test.sh
set -euo pipefail
cd "$(dirname "$0")/.."
export COMPOSE_PROJECT_NAME=ips-test
# Git Bash on Windows would rewrite the container paths in -v arguments
export MSYS_NO_PATHCONV=1
compose() { docker compose -f docker-compose.yml -f docker-compose.test.yml "$@"; }
step() { echo "$(date +%H:%M:%S) $*"; }
for image in "${FACE_STUB:-ameritec-face-stub:latest}" "${FACE_ASSETS:-ameritec-face-assets:latest}"; do
  docker image inspect "$image" >/dev/null 2>&1 \
    || { echo "no image $image: build the face project first (cd ../AmeritecFace && docker compose --profile stub build)" >&2; exit 1; }
done
# A check in the server image, with server/test mounted next to its code, calling the site through
# the public proxy as a browser does (TLS 1.3, X25519MLKEM768, the stack's public CA)
in_server() {
  compose run --rm --no-deps -T -v ./server/test:/app/server/test:ro -e IPS_BASE=https://proxy:8443 -e NODE_EXTRA_CA_CERTS=/pki-public/ca.crt \
    server node --no-warnings=ExperimentalWarning "$@"
}

env_file=$(mktemp)
cleanup() {
  step "stop and remove the test stack"
  compose down -v --remove-orphans >/dev/null 2>&1 || true
  rm -f "$env_file"
}
trap cleanup EXIT

# Fresh secrets for this run only. Docker Desktop on Windows reads the Windows form of the path.
rand() { od -An -tx1 -N"$1" /dev/urandom | tr -d ' \n'; }
printf 'NODE_ENV=production\nJWT_SECRET=%s\nFACE_PASS_KEY=%s\n' "$(rand 48)" "$(rand 32)" > "$env_file"
IPS_ENV_FILE=$(cygpath -w "$env_file" 2>/dev/null || echo "$env_file")
export IPS_ENV_FILE

step "1/11 build the images and start the test stack"
compose up -d --build --wait --quiet-pull || { compose logs --no-color --tail 60; exit 1; }

failed=0
run() { "$@" || failed=1; }
step "2/11 stack checks"
run bash scripts/test/stack.sh
step "3/11 transport: each port's protocol, group and callers; the proxy's headers"
run bash scripts/test/transport.sh
step "4/11 unit checks: face crypto with facetec's envelope.mjs, data at rest"
run in_server --test test/face.test.js test/atrest.test.js
step "5/11 face routes, through the proxy"
run in_server test/face-stack.mjs
step "6/11 sealed API calls"
run in_server test/sealed-stack.mjs
step "7/11 sign-up and sign-in with the password; the face added later, checked before a withdrawal"
run in_server test/signin-stack.mjs
step "8/11 data at rest"
run in_server test/atrest-stack.mjs
step "9/11 web app: lint, build, the face page and its files"
run bash scripts/test/web.sh
step "10/11 in Chromium through the proxy: TLS, adding the face, the login page"
run bash scripts/test/ui.sh
step "11/11 the server's log after every check: no email address, no client address"
logged=$(compose logs --no-color server 2>&1 | grep -E '@test\.invalid|(^|[^0-9.])(172|192\.168|10)\.[0-9]+\.[0-9]+\.[0-9]+' | head -3 || true)
if [ -z "$logged" ]; then echo "PASS  server log: no email or client address"; else echo "FAIL  server log: $logged"; failed=1; fi

[ "$failed" = 0 ] || { step "TEST FAILED"; exit 1; }
step "TEST OK"
