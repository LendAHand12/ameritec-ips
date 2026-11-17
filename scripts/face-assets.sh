#!/usr/bin/env bash
# For `npm run dev`: puts the files the face page loads into client/public, as client/Dockerfile
# does for the image: the face SDK and MediaPipe from the face project's assets image, the envelope
# bundle (server/src/face/envelope.js) and the Inter font. Run again after either side changes.
#   npm run face:assets
set -euo pipefail
cd "$(dirname "$0")/.."
IMAGE=${FACE_ASSETS:-ameritec-face-assets:latest}
docker image inspect "$IMAGE" >/dev/null 2>&1 \
  || { echo "no image $IMAGE: build it in the face project first (cd ../AmeritecFace && docker compose build assets)" >&2; exit 1; }
[ -d client/node_modules/@fontsource-variable/inter ] || { echo "run npm run install:all first" >&2; exit 1; }

pub=client/public
id=$(docker create "$IMAGE" none)
trap 'docker rm "$id" >/dev/null' EXIT
rm -rf "$pub/sdk" "$pub/vendor" "$pub/crypto" "$pub/fonts"
docker cp -q "$id:/sdk" "$pub/sdk"
docker cp -q "$id:/vendor" "$pub/vendor"

# Bundled from inside client/crypto, as the Dockerfile does: its imports resolve to that folder's
# pinned packages and the bundle comes out byte for byte the same as the image's
npm ci --prefix client/crypto --no-audit --no-fund --silent
cp server/src/face/envelope.js client/crypto/envelope.mjs
trap 'docker rm "$id" >/dev/null; rm -f client/crypto/envelope.mjs' EXIT
mkdir -p "$pub/crypto"
(cd client/crypto && node_modules/.bin/esbuild envelope.mjs --bundle --format=esm \
  --platform=browser --target=es2022 --external:module --outfile=../public/crypto/envelope.js --log-level=warning)

mkdir -p "$pub/fonts"
cp client/node_modules/@fontsource-variable/inter/files/inter-latin-wght-normal.woff2 "$pub/fonts/"
echo "face:assets: client/public/{sdk,vendor,crypto,fonts} in place"
