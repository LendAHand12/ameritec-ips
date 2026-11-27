# The IPS web app: the React site (Vite) with the face page (public/verify, from facetec) and the
# files it loads: the face SDK, the envelope bundle and the MediaPipe face detector. Built from the
# repo root; the files it may see are listed in Dockerfile.dockerignore next to this file. Lint
# fails the build.
ARG BASE=node:24-alpine@sha256:ebfe2f90462722a7a4de65e91990e97fe0d401c70e0e762c5b53302f905ec1c1
# Every FROM below is BASE, pinned by digest above; hadolint does not read the argument (DL3006).
# hadolint global ignore=DL3006

# The face SDK, built from its lock file (exact versions and integrity hashes).
FROM ${BASE} AS sdk
WORKDIR /sdk
COPY ai-engine/packages/face-sdk/package.json ai-engine/packages/face-sdk/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY ai-engine/packages/face-sdk/ ./
RUN npm run build

# The envelope (server/src/face/envelope.js, facetec's envelope.mjs) as one browser module with
# its wasm fallbacks, bundled by the esbuild the SDK lock pins. mldsa-wasm imports node's "module"
# in a branch that only runs under Node, so it stays out.
FROM sdk AS crypto
WORKDIR /crypto
COPY client/crypto/package.json client/crypto/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY server/src/face/envelope.js ./envelope.mjs
RUN /sdk/node_modules/.bin/esbuild envelope.mjs --bundle --format=esm \
      --platform=browser --target=es2022 --external:module --outfile=envelope.js

# The MediaPipe face detector the face page draws the face outline with, fetched by its script,
# which checks every file's size and sha256 against its pins.
FROM ${BASE} AS vendor
RUN apk add --no-cache bash=5.3.9-r1 curl=8.23.0-r0
COPY ai-engine/apps/vendor/fetch.sh /vendor/fetch.sh
RUN bash /vendor/fetch.sh

FROM ${BASE} AS build
WORKDIR /app/client
# client/package.json links the root package ("ameritec-ips": "file:..")
COPY package.json /app/package.json
COPY client/package.json client/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY client/ ./
# The face page's font: Inter, the site's own (@fontsource-variable/inter)
RUN mkdir -p public/fonts && cp node_modules/@fontsource-variable/inter/files/inter-latin-wght-normal.woff2 public/fonts/
# The bundles only: a source map would hand anyone the SDK's source.
COPY --from=sdk /sdk/dist/index.js ./public/sdk/
COPY --from=crypto /crypto/envelope.js ./public/crypto/
COPY --from=vendor /vendor/mediapipe ./public/vendor/mediapipe
RUN npm run lint && npm run build

# The static site alone (scripts/test/web.sh checks it)
FROM scratch AS site
COPY --from=build /app/client/dist /

# OpenSSL 3.5.9, the current long-term release, built from its release tarball (checksum pinned), as
# in facetec's tls/nginx.Dockerfile.
FROM node:24-trixie-slim@sha256:8ec5d7557396cfe32d21c3f9c13072355ceab22b584578ca4bb28af31120cffe AS openssl
SHELL ["/bin/bash", "-o", "pipefail", "-c"]
ARG OPENSSL_VERSION=3.5.9
ARG OPENSSL_SHA256=603f5602e2eef00d77fbd429d34dcd5822bb301757a1bc9cdb24c670f1eb859a
RUN apt-get update && apt-get install -y --no-install-recommends \
        build-essential=12.12 perl=5.40.1-6+deb13u1 curl=8.14.1-2+deb13u7 ca-certificates=20250419+deb13u1 \
    && rm -rf /var/lib/apt/lists/* \
    && curl -fsSL -o /tmp/openssl.tar.gz \
        "https://github.com/openssl/openssl/releases/download/openssl-${OPENSSL_VERSION}/openssl-${OPENSSL_VERSION}.tar.gz" \
    && echo "${OPENSSL_SHA256}  /tmp/openssl.tar.gz" | sha256sum -c - \
    && tar -xzf /tmp/openssl.tar.gz -C /tmp && rm /tmp/openssl.tar.gz
WORKDIR /tmp/openssl-${OPENSSL_VERSION}
RUN ./Configure --prefix=/usr/local --openssldir=/usr/local/ssl --libdir=lib shared \
    && make -j"$(nproc)" && make install_sw install_ssldirs \
    && ldconfig && /usr/local/bin/openssl version | grep -q "^OpenSSL ${OPENSSL_VERSION} "

# The public proxy (tls/nginx.conf): nginx on OpenSSL 3.5.9, loaded ahead of Debian's, without the
# modules the config never loads, serving the site above. Runs as the nginx user on port 8443.
FROM nginx:mainline-trixie@sha256:abe47724e466aeab9a345d8e46a221c2fa8953c7848bb4a3bd9976a7199f8cf2 AS proxy
SHELL ["/bin/bash", "-o", "pipefail", "-c"]
RUN apt-get update && apt-get install -y --no-install-recommends --only-upgrade \
        libssl3t64=3.5.9-1~deb13u1 openssl=3.5.9-1~deb13u1 libpcre2-8-0=10.46-1~deb13u3 apt=3.0.4 libapt-pkg7.0=3.0.4 zlib1g=1:1.3.dfsg+really1.3.1-1+deb13u1 libzstd1=1.5.7+dfsg-1+deb13u1 \
    && apt-get purge -y --auto-remove nginx-module-acme nginx-module-geoip nginx-module-image-filter \
        nginx-module-njs nginx-module-xslt curl \
    && rm -rf /var/lib/apt/lists/*
COPY --from=openssl /usr/local/lib/libssl.so.3 /usr/local/lib/libcrypto.so.3 /usr/local/lib/
COPY --from=openssl /usr/local/bin/openssl /usr/local/bin/openssl
COPY --from=openssl /usr/local/ssl/openssl.cnf /usr/local/ssl/openssl.cnf
RUN ldconfig && openssl version | grep -q '^OpenSSL 3\.5\.9 ' \
    && ldd "$(command -v nginx)" | grep -q 'libssl.so.3 => /usr/local/lib/libssl.so.3' \
    && ldd "$(command -v nginx)" | grep -q 'libcrypto.so.3 => /usr/local/lib/libcrypto.so.3' \
    && find / -xdev -perm /6000 -type f -exec chmod a-s {} +
COPY tls/nginx.conf /etc/nginx/nginx.conf
COPY --from=build /app/client/dist /usr/share/nginx/html
USER 101:101
EXPOSE 8443
HEALTHCHECK --interval=30s --timeout=3s CMD ["bash", "-c", "</dev/tcp/127.0.0.1/8443"]
