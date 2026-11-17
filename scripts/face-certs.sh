#!/usr/bin/env bash
# For `npm run dev`: copies the server's certificates for the face engine out of the face project's
# pki volume (folder gateway/: ca.crt, client.crt, client.key) into server/storage/tls, the default
# FACE_TLS_DIR. The engine must have been started once (AmeritecFace: docker compose up -d), and
# this run again after it renews them (every 90 days, or PKI_REISSUE=1 there).
#   npm run face:certs
set -euo pipefail
cd "$(dirname "$0")/.."
VOLUME=${FACE_PKI_VOLUME:-ameritec-face-pki}
docker volume inspect "$VOLUME" >/dev/null 2>&1 \
  || { echo "no volume $VOLUME: start the face project first (cd ../AmeritecFace && docker compose up -d)" >&2; exit 1; }
mkdir -p server/storage/tls
docker run --rm --network none -v "$VOLUME:/pki:ro" -v "$PWD/server/storage/tls:/out" \
  node:24-trixie-slim@sha256:8ec5d7557396cfe32d21c3f9c13072355ceab22b584578ca4bb28af31120cffe \
  sh -c "cp /pki/gateway/ca.crt /pki/gateway/client.crt /pki/gateway/client.key /out/ \
    && chown $(id -u):$(id -g) /out/ca.crt /out/client.crt /out/client.key && chmod 0600 /out/client.key"
echo "face:certs: server/storage/tls holds the face engine's CA and this server's client certificate"
