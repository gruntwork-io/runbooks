#!/usr/bin/env bash
# The certificates expire in about 100 years, so the fixtures never rot in CI.
set -euo pipefail

cd "$(dirname "$0")/.."
out="testdata/test-fixtures/tls"
mkdir -p "$out"

days=36500 # ~100 years

openssl req -x509 -newkey rsa:2048 -sha256 -nodes \
  -keyout "$out/ca-key.pem" -out "$out/ca.pem" \
  -days "$days" \
  -subj "/CN=Runbooks TLS Test Fixture CA" \
  -addext "basicConstraints=critical,CA:TRUE" \
  -addext "keyUsage=critical,keyCertSign,cRLSign"

openssl req -newkey rsa:2048 -sha256 -nodes \
  -keyout "$out/localhost-key.pem" -out "$out/localhost.csr" \
  -subj "/CN=localhost"

openssl x509 -req -sha256 \
  -in "$out/localhost.csr" \
  -CA "$out/ca.pem" -CAkey "$out/ca-key.pem" -CAcreateserial \
  -out "$out/localhost-cert.pem" \
  -days "$days" \
  -extfile <(printf '%s\n' \
    "basicConstraints=critical,CA:FALSE" \
    "keyUsage=critical,digitalSignature,keyEncipherment" \
    "extendedKeyUsage=serverAuth" \
    "subjectAltName=DNS:localhost,IP:127.0.0.1,IP:::1")

rm -f "$out/localhost.csr" "$out/ca.srl"

echo "TLS fixtures written to $out/"
