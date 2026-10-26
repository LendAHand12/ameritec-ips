#!/usr/bin/env bash
# Issues the TLS certificates for every hop inside the stack into the pki volume. The pki
# service runs it before the others start, on every `compose up`; it issues a whole new set
# when the volume is empty, any certificate has under 7 days left, or PKI_REISSUE=1.
#
# Servers and callers inside the stack hold ML-DSA-44 certificates and speak TLS 1.3 with
# ML-KEM-768 only. Each caller (nginx, the gateway, the operator's tools, the web app) has a
# CA of its own, so a listener that trusts one caller's CA accepts that caller and no other. The public
# proxy's certificate is ECDSA P-256, the kind a browser verifies; it also names amfatec.test, a
# name reserved for testing, for scanners that need a domain name. The CA keys live only in
# this container's /tmp and are gone when it exits; the CA certificates are kept in cas/.
#
# PKI_ROTATE replaces every internal key while the stack serves (scripts/rotate-keys.sh), in
# three steps, the services reloading after each, so that every listener trusts both the old
# and the new CAs while the certificates change hands:
#   add   new CAs and new certificates; the certificates staged in .next/, the new CAs added
#         to every trust file next to the old ones
#   swap  the staged certificates and keys put in place
#   drop  the old CAs taken out of every trust file: a certificate from before is refused
# The public proxy's certificate is not part of it; it renews on its own expiry.
#
# Each service mounts one folder (a volume subpath) and owns its key, mode 0600. A rotation
# replaces files inside those folders and never the folders, which the running services hold.
set -euo pipefail
cd /pki
DAYS=90
SERVERS="gateway facetec-stub face-engine db web auth"
CALLERS="nginx gateway operator web"
MLDSA=(-newkey ML-DSA-44)
ECDSA=(-newkey EC -pkeyopt ec_paramgen_curve:P-256)
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT

ca() { # name, then key options
  local name=$1; shift
  openssl req -x509 "$@" -nodes -keyout "$tmp/$name.key" -out "$tmp/$name.crt" -days $DAYS \
    -subj "/O=AmFatec/CN=$name" -addext basicConstraints=critical,CA:true -addext keyUsage=critical,keyCertSign
}
leaf() { # CA, output path without extension, CN, extendedKeyUsage, extra extension line, then key options
  local issuer=$1 out=$2 cn=$3 eku=$4 extra=$5; shift 5
  openssl req -new "$@" -nodes -keyout "$out.key" -subj "/O=AmFatec/CN=$cn" -out "$tmp/req.csr"
  printf 'basicConstraints=critical,CA:false\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=%s\n%s\n' \
    "$eku" "$extra" > "$tmp/ext"
  openssl x509 -req -in "$tmp/req.csr" -CA "$tmp/$issuer.crt" -CAkey "$tmp/$issuer.key" \
    -set_serial "0x$(openssl rand -hex 16)" -days $DAYS -extfile "$tmp/ext" -out "$out.crt"
}

# The user each service runs as, which owns its folder's files.
owner() {
  case "$1" in
    gateway|facetec-stub|web|operator) echo 1000:1000 ;;
    face-engine) echo 10001:10001 ;;
    db) echo 999:999 ;;
    nginx|auth) echo 101:101 ;;
  esac
}
# Puts <file>.new in place of <file> in one rename, mode and owner set first: a service that
# reads it sees the old file or the new one, never part of either. Certificates are public,
# keys are not.
place() {
  case "$1" in *.key) chmod 0600 "$1.new" ;; *) chmod 0644 "$1.new" ;; esac
  chown "$(owner "${1%%/*}")" "$1.new"
  mv -f "$1.new" "$1"
}

# The internal CAs and every internal certificate: the CA certificates into $1/cas, each
# service's certificate and key into its folder under $1.
internal() {
  local d=$1 s c
  mkdir -p "$d/cas"
  ca services "${MLDSA[@]}"
  cp "$tmp/services.crt" "$d/cas/"
  for c in $CALLERS; do ca "$c-callers" "${MLDSA[@]}"; cp "$tmp/$c-callers.crt" "$d/cas/"; done
  for s in $SERVERS; do mkdir -p "$d/$s"; leaf services "$d/$s/server" "$s" serverAuth "subjectAltName=DNS:$s" "${MLDSA[@]}"; done
  for c in $CALLERS; do mkdir -p "$d/$c"; leaf "$c-callers" "$d/$c/client" "$c" clientAuth "" "${MLDSA[@]}"; done
}

# Who checks whom: callers check the servers against the services CA; each listener trusts
# the CAs of its own callers only. The arguments are the CA folders to trust: one, or the
# old and the new while a rotation runs.
trust() {
  local c s d
  for c in $CALLERS; do
    for d in "$@"; do cat "$d/services.crt"; done > "$c/ca.crt.new"; place "$c/ca.crt"
  done
  for d in "$@"; do cat "$d/nginx-callers.crt" "$d/operator-callers.crt"; done > gateway/callers.crt.new
  place gateway/callers.crt
  for d in "$@"; do cat "$d/operator-callers.crt"; done > gateway/metrics-callers.crt.new
  place gateway/metrics-callers.crt
  for d in "$@"; do cat "$d/nginx-callers.crt"; done > web/callers.crt.new
  place web/callers.crt
  # Keycloak's TLS front (auth-tls): the proxy for browsers, the web app for its own calls.
  for d in "$@"; do cat "$d/nginx-callers.crt" "$d/web-callers.crt"; done > auth/callers.crt.new
  place auth/callers.crt
  for s in facetec-stub face-engine db; do
    for d in "$@"; do cat "$d/gateway-callers.crt"; done > "$s/callers.crt.new"; place "$s/callers.crt"
  done
}

case "${PKI_ROTATE:-}" in
  add)
    [ -d cas ] || { echo "pki: no CA certificates in cas/ to rotate from; issue a full set first" >&2; exit 1; }
    rm -rf -- .next
    internal .next
    trust cas .next/cas
    echo "pki: rotation 1/3: new certificates staged; every trust file holds the old and the new CAs"
    ;;
  swap)
    [ -d .next ] || { echo "pki: nothing staged; run PKI_ROTATE=add first" >&2; exit 1; }
    for s in $SERVERS; do for f in server.crt server.key; do cp ".next/$s/$f" "$s/$f.new"; place "$s/$f"; done; done
    for c in $CALLERS; do for f in client.crt client.key; do cp ".next/$c/$f" "$c/$f.new"; place "$c/$f"; done; done
    echo "pki: rotation 2/3: every service's new certificate and key in place"
    ;;
  drop)
    [ -d .next ] || { echo "pki: nothing staged; run PKI_ROTATE=add first" >&2; exit 1; }
    rm -rf -- cas
    mv .next/cas cas
    rm -rf -- .next
    trust cas
    echo "pki: rotation 3/3: the old CAs taken out of every trust file"
    ;;
  "") ;;
  *) echo "pki: PKI_ROTATE takes add, swap or drop" >&2; exit 1 ;;
esac
[ -z "${PKI_ROTATE:-}" ] || exit 0

fresh() {
  local c
  for c in public/proxy.crt public/ca.crt; do openssl x509 -checkend $((7 * 86400)) -noout -in "$c" || return 1; done
  for c in $SERVERS; do openssl x509 -checkend $((7 * 86400)) -noout -in "$c/server.crt" || return 1; done
  for c in $CALLERS; do openssl x509 -checkend $((7 * 86400)) -noout -in "$c/client.crt" || return 1; done
}
if [ "${PKI_REISSUE:-0}" != 1 ] && fresh >/dev/null 2>&1; then echo "pki: certificates current"; exit 0; fi

rm -rf -- /pki/* /pki/.next
internal .
ca public "${ECDSA[@]}"
mkdir -p public
leaf public public/proxy localhost serverAuth "subjectAltName=DNS:localhost,DNS:proxy,DNS:amfatec.test,IP:127.0.0.1" "${ECDSA[@]}"
mv public/proxy.key nginx/proxy.key
cp public/proxy.crt nginx/proxy.crt
cp "$tmp/public.crt" public/ca.crt

# Each folder's files belong to the user its service runs as; the folders stay root's, so
# a renewal can replace them. Certificates are public, keys are not. Modes first: without
# CAP_FOWNER, root may change the mode only of a file it still owns. The trust files come
# last and get their mode and owner as they are placed.
chmod 0644 ./*/*.crt
chmod 0600 ./*/*.key
chown 1000:1000 gateway/* facetec-stub/* web/* operator/*
chown 10001:10001 face-engine/*
chown 999:999 db/*
chown 101:101 nginx/* auth/*
trust cas
echo "pki: issued ML-DSA-44 certificates for $SERVERS and callers $CALLERS, ECDSA P-256 for the public proxy, valid $DAYS days"
