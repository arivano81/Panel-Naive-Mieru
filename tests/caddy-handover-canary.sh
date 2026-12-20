#!/bin/bash
set -euo pipefail
export PATH="/usr/local/sbin:/usr/sbin:/sbin:$PATH"
root=$(cd "$(dirname "$0")/.." && pwd)
[[ $EUID -eq 0 ]] || { echo 'Run as root inside a test runner'; exit 1; }
read_pin() { sed -nE "s/^$1=\"([^\"]+)\"/\1/p" "$root/install.sh" | head -n1; }
version=$(read_pin CADDY_NAIVE_VERSION)
archive_sha=$(read_pin CADDY_NAIVE_SHA256)
binary_sha=$(read_pin CADDY_NAIVE_BINARY_SHA256)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
curl -fsSL --connect-timeout 12 --retry 2 https://github.com/klzgrad/forwardproxy/releases/download/${version}/caddy-forwardproxy-naive.tar.xz -o "$tmp/caddy.tar.xz"
printf '%s  %s\n' "$archive_sha" "$tmp/caddy.tar.xz" | sha256sum -c
tar -xJf "$tmp/caddy.tar.xz" -C "$tmp"
bin=$(find "$tmp" -type f \( -name caddy -o -name caddy-naive -o -name caddy-forwardproxy-naive \) -print -quit)
printf '%s  %s\n' "$binary_sha" "$bin" | sha256sum -c
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj '/CN=vpn.caddy.test' -addext 'subjectAltName=DNS:vpn.caddy.test' \
   -keyout "$tmp/test.key" -out "$tmp/test.crt" >/dev/null 2>&1
unshare --net bash -e -c '
python3 - <<"PY"
import fcntl, socket, struct
with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
    flags = struct.unpack("16sh", fcntl.ioctl(sock, 0x8913, struct.pack("16sh", b"lo", 0)))[1]
    fcntl.ioctl(sock, 0x8914, struct.pack("16sh", b"lo", flags | 1))
PY
exec node "$@"
' lab "$root/tests/caddy-handover-canary.js" "$bin" "$tmp" "$root/panel"
