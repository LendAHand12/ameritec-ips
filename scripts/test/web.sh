#!/usr/bin/env bash
# The web app builds (lint, Vite) and its site holds the face page and every file the page loads.
set -uo pipefail
cd "$(dirname "$0")/../.."
out=$(mktemp -d)
log=$(mktemp)
trap 'rm -rf "$out" "$log"' EXIT
dest=$(cygpath -w "$out" 2>/dev/null || echo "$out")

if ! docker build -f client/Dockerfile --target site --output "type=local,dest=$dest" . >"$log" 2>&1; then
  tail -40 "$log"
  echo "FAIL  web app: lint or build failed"
  exit 1
fi
missing=0
for f in index.html verify/index.html verify/pqc.js shared/face-guide.js fonts/inter-latin-wght-normal.woff2 sdk/index.js crypto/envelope.js \
  vendor/mediapipe/vision_bundle.mjs vendor/mediapipe/wasm/vision_wasm_internal.wasm vendor/mediapipe/blaze_face_short_range.tflite; do
  [ -s "$out/$f" ] || { echo "FAIL  site file missing: $f"; missing=1; }
done
[ "$missing" = 0 ] || exit 1
echo "PASS  web app: lint and build pass; the site has the face page, the face SDK, the envelope bundle and the face detector"
