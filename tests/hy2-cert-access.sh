#!/usr/bin/env bash
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
for user in caddy hysteria; do
  id "$user" >/dev/null 2>&1 || useradd --system --user-group "$user"
done
chmod 0755 "$work"
cert="$work/test.crt"
key="$work/test.key"
for _ in original replacement; do
  for file in "$cert" "$key"; do
    install -o caddy -g caddy -m 0600 /dev/null "$file.new"
    mv -f -- "$file.new" "$file"
    if runuser -u hysteria -- test -r "$file"; then
      echo 'Fixture must be unreadable by Hysteria2 before the hook' >&2
      exit 1
    fi
  done
  bash "$root/panel/scripts/hy2-cert-access.sh" --grant "$cert" "$key"
  for file in "$cert" "$key"; do
    runuser -u hysteria -- test -r "$file"
    ! runuser -u nobody -- test -r "$file" || exit 1
  done
done
echo 'Caddy certificate replacement preserves private Hysteria2 access on the next start'
