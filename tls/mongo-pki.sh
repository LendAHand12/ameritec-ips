#!/usr/bin/env bash
# The MongoDB link's certificates, issued by the pki service after tls/pki.sh. MongoDB's TLS library
# (OpenSSL 3.0 in its image) has no ML-KEM or ML-DSA, so this link runs TLS 1.3 with ECDSA P-256
# certificates from a CA of its own, and the IPS server is MongoDB's only caller. A new set when one
# is missing (tls/pki.sh clears the volume when it issues a new set), has under 7 days left, or
# PKI_REISSUE=1.
#   mongo/    server.pem (certificate and key), ca.crt (its callers' CA)   owner 999, MongoDB's user
#   gateway/  mongo-client.pem (the IPS server's certificate and key), mongo-ca.crt   owner 1000
set -euo pipefail
cd /pki
DAYS=90
fresh() {
  local c
  for c in mongo/server.pem gateway/mongo-client.pem; do openssl x509 -checkend $((7 * 86400)) -noout -in "$c" || return 1; done
}
if [ "${PKI_REISSUE:-0}" != 1 ] && fresh >/dev/null 2>&1; then echo "mongo-pki: certificates current"; exit 0; fi

tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
EC=(-newkey EC -pkeyopt ec_paramgen_curve:P-256)
openssl req -x509 "${EC[@]}" -nodes -keyout "$tmp/ca.key" -out "$tmp/ca.crt" -days $DAYS \
  -subj "/O=IPS/CN=mongo-ca" -addext basicConstraints=critical,CA:true -addext keyUsage=critical,keyCertSign
leaf() { # name, CN, extendedKeyUsage, extra extension line
  openssl req -new "${EC[@]}" -nodes -keyout "$tmp/$1.key" -subj "/O=IPS/CN=$2" -out "$tmp/$1.csr"
  printf 'basicConstraints=critical,CA:false\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=%s\n%s\n' "$3" "$4" > "$tmp/$1.ext"
  openssl x509 -req -in "$tmp/$1.csr" -CA "$tmp/ca.crt" -CAkey "$tmp/ca.key" \
    -set_serial "0x$(openssl rand -hex 16)" -days $DAYS -extfile "$tmp/$1.ext" -out "$tmp/$1.crt"
  cat "$tmp/$1.crt" "$tmp/$1.key" > "$tmp/$1.pem"
}
leaf server mongo serverAuth "subjectAltName=DNS:mongo"
leaf client gateway clientAuth ""

mkdir -p mongo gateway
# Mode first, then owner, then one rename (as tls/pki.sh's place): without CAP_FOWNER, root may
# change the mode only of a file it still owns.
put() { # file, destination, mode, owner
  rm -f -- "$2.new"
  cp "$1" "$2.new"
  chmod "$3" "$2.new"
  chown "$4" "$2.new"
  mv -f -- "$2.new" "$2"
}
put "$tmp/server.pem" mongo/server.pem 0600 999:999
put "$tmp/ca.crt" mongo/ca.crt 0644 999:999
put "$tmp/client.pem" gateway/mongo-client.pem 0600 1000:1000
put "$tmp/ca.crt" gateway/mongo-ca.crt 0644 1000:1000
echo "mongo-pki: issued ECDSA P-256 certificates for MongoDB and the IPS server, valid $DAYS days"
