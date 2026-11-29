# IPS server. Node 24 carries OpenSSL 3.5, which gives node:crypto ML-KEM-768 and ML-DSA-44.
# Built from the repo root: server/package.json links the root package ("ameritec-ips": "file:..").
ARG BASE=node:24-trixie-slim@sha256:8ec5d7557396cfe32d21c3f9c13072355ceab22b584578ca4bb28af31120cffe

FROM ${BASE} AS deps
WORKDIR /app/server
COPY package.json /app/package.json
COPY server/package.json server/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts

# Issues the stack's certificates (tls/pki.sh, mounted at run time): the OpenSSL 3.5 command line
# makes the ML-DSA-44 keys.
FROM ${BASE} AS pki
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssl=3.5.9-1~deb13u1 \
 && rm -rf /var/lib/apt/lists/*

FROM ${BASE} AS runtime
ENV NODE_ENV=production
WORKDIR /app/server
COPY package.json /app/package.json
COPY --from=deps /app/server/node_modules ./node_modules
COPY server/package.json ./
COPY server/src ./src
COPY server/scripts ./scripts
# Uploads and private files live under /data, the face keys under /keys (volumes); the image itself
# stays read-only.
RUN mkdir -p /data /keys && chown node:node /data /keys && chmod 0700 /keys
USER node
EXPOSE 5000
CMD ["node", "src/server.js"]
