#!/usr/bin/env bash
set -euo pipefail

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
read_pin() { sed -nE "s/^$1=\"([^\"]+)\"/\1/p" "$ROOT/install.sh" | head -n1; }
VERSION=$(read_pin CADDY_NAIVE_VERSION)
BASE_VERSION=${VERSION%%-naive*}
SHA256=$(read_pin CADDY_NAIVE_SHA256)
BINARY_SHA256=$(read_pin CADDY_NAIVE_BINARY_SHA256)
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
ARCHIVE="$WORK/caddy.tar.xz"
URL="https://github.com/klzgrad/forwardproxy/releases/download/${VERSION}/caddy-forwardproxy-naive.tar.xz"

curl -fL --retry 3 --connect-timeout 15 "$URL" -o "$ARCHIVE"
printf '%s  %s\n' "$SHA256" "$ARCHIVE" | sha256sum -c --status -
tar -xJf "$ARCHIVE" -C "$WORK"
BIN=$(find "$WORK" -type f \( -name caddy -o -name caddy-naive -o -name caddy-forwardproxy-naive \) -print -quit)
[[ -n "$BIN" ]] || { echo 'Caddy binary not found in archive' >&2; exit 1; }
chmod 755 "$BIN"
printf '%s  %s\n' "$BINARY_SHA256" "$BIN" | sha256sum -c --status -
"$BIN" version | grep -F "${BASE_VERSION#v}" >/dev/null
"$BIN" list-modules | grep -Fx 'http.handlers.forward_proxy' >/dev/null
cat > "$WORK/Caddyfile" <<'EOF'
{
  admin off
  auto_https off
}
:18081 {
  forward_proxy {
    basic_auth canary canary-password
    hide_ip
    hide_via
    probe_resistance
  }
}
EOF
"$BIN" validate --config "$WORK/Caddyfile" --adapter caddyfile >/dev/null
echo "Pinned Caddy forwardproxy canary passed: $VERSION on $(. /etc/os-release; echo "$PRETTY_NAME")"

openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj '/CN=vpn.vertaflux.test' \
  -addext 'subjectAltName=DNS:vpn.vertaflux.test,DNS:sub.vertaflux.test,DNS:panel.vertaflux.test' \
  -keyout "$WORK/tls.key" -out "$WORK/tls.crt" 2>/dev/null
NODE_EXTRA_CA_CERTS="$WORK/tls.crt" node "$ROOT/tests/caddy-public-endpoints-canary.js" "$BIN" "$WORK"
if command -v pebble >/dev/null; then
  bash "$ROOT/tests/caddy-acme-canary.sh" "$BIN" "$WORK/acme"
fi
