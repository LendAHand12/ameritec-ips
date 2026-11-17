#!/usr/bin/env bash
# The browser check (scripts/test/ui/ui.mjs) against the running test stack: Chromium in the pinned
# Playwright image on the stack's network, trusting the proxy by the hash of its key, with an account
# signed in with no face yet, made through the sealed calls (server/test/ui-seed.mjs).
set -uo pipefail
cd "$(dirname "$0")/../.."
export MSYS_NO_PATHCONV=1
export COMPOSE_PROJECT_NAME=${COMPOSE_PROJECT_NAME:-ips-test}
P=$COMPOSE_PROJECT_NAME
compose() { docker compose -f docker-compose.yml -f docker-compose.test.yml "$@"; }
PW_IMAGE="mcr.microsoft.com/playwright@sha256:eff16c30e6f3f4af0a03fa4b706120d5e9b0891c344a27d64559aff5900a4a27"

SPKI=$(compose run --rm --no-deps -T --entrypoint bash pki -c \
  'openssl x509 -in /pki/public/proxy.crt -pubkey -noout | openssl pkey -pubin -outform der | openssl dgst -sha256 -binary | base64')
[ -n "$SPKI" ] || { echo "FAIL  the hash of the proxy's key"; exit 1; }
read -r EMAIL TOKEN PASSWORD < <(compose run --rm --no-deps -T -v ./server/test:/app/server/test:ro -e IPS_BASE=https://proxy:8443 \
  -e NODE_EXTRA_CA_CERTS=/pki-public/ca.crt server node --no-warnings=ExperimentalWarning test/ui-seed.mjs | tail -1)
[ -n "${PASSWORD:-}" ] || { echo "FAIL  a signed-in account for the browser"; exit 1; }

SRC=$(cd scripts/test/ui && (pwd -W 2>/dev/null || pwd))
# UI_SHOTS: a folder for screenshots of the face page
SHOTS=()
[ -n "${UI_SHOTS:-}" ] && SHOTS=(-v "$(cd "$UI_SHOTS" && (pwd -W 2>/dev/null || pwd)):/out" -e OUT=/out)
docker run --rm --memory 2g --cpus 2 --network "${P}_default" --user "$(id -u):$(id -g)" --read-only --tmpfs /tmp:exec \
  --cap-drop ALL --security-opt no-new-privileges -e HOME=/tmp -v "$SRC:/src:ro" -w /tmp ${SHOTS[@]+"${SHOTS[@]}"} \
  -e BASE=https://proxy:8443 -e PROXY_SPKI="$SPKI" -e EMAIL="$EMAIL" -e TOKEN="$TOKEN" -e PASSWORD="$PASSWORD" \
  "$PW_IMAGE" sh -c 'cp -r /src /tmp/w && cd /tmp/w && npm ci --no-audit --no-fund --silent && node ui.mjs'
