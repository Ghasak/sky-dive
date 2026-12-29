#!/usr/bin/env bash
# Makes the certificate "sky-dive Local Dev" in your login keychain, only when it is missing.
# build-app.sh signs with it, so macOS keeps the permissions of the app between builds.
set -euo pipefail

name="sky-dive Local Dev"
keychain="${SKY_KEYCHAIN:-$HOME/Library/Keychains/login.keychain-db}"

identities="$(security find-identity -p codesigning "$keychain")"
if grep -qF "\"$name\"" <<<"$identities"; then
  echo "\"$name\" is already in $keychain."
  exit 0
fi

dir="$(mktemp -d)"
chmod 700 "$dir"
trap 'rm -rf "$dir"' EXIT
umask 077

cat >"$dir/request.cnf" <<CNF
[req]
prompt = no
distinguished_name = dn
x509_extensions = ext
[dn]
CN = $name
[ext]
basicConstraints = critical, CA:false
keyUsage = critical, digitalSignature
extendedKeyUsage = critical, codeSigning
CNF

# The system openssl, because the keychain cannot read the key files of newer OpenSSL versions.
openssl=/usr/bin/openssl
"$openssl" req -x509 -newkey rsa:2048 -nodes -days 3650 -config "$dir/request.cnf" \
  -keyout "$dir/key.pem" -out "$dir/cert.pem" 2>/dev/null
password="$("$openssl" rand -hex 16)"
"$openssl" pkcs12 -export -name "$name" -inkey "$dir/key.pem" -in "$dir/cert.pem" \
  -out "$dir/identity.p12" -passout "pass:$password"
# Only codesign may use the key, and nothing can copy it out again.
security import "$dir/identity.p12" -k "$keychain" -f pkcs12 -P "$password" -x -T /usr/bin/codesign

echo "Made \"$name\". At the first build macOS may ask for your login password: choose \"Always Allow\"."
