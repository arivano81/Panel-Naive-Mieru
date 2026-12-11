#!/usr/bin/env bash
set -euo pipefail

[[ $EUID -eq 0 ]] || exit 2
collector=$(realpath "$(dirname "$0")/../server/hy2Traffic.js")
node_bin=$(command -v node)
[[ -f $collector && $collector =~ ^/[a-zA-Z0-9._/-]+$ && $node_bin =~ ^/[a-zA-Z0-9._/-]+$ ]]

dropin=/etc/systemd/system/hysteria-server.service.d/30-vertaflux-traffic.conf
install -d -m 0755 "$(dirname "$dropin")"
candidate=$(mktemp "${dropin}.XXXXXXXX")
trap 'rm -f -- "$candidate"' EXIT
printf '[Service]\nExecStop=-+%s %s\n' "$node_bin" "$collector" > "$candidate"
if ! cmp -s "$candidate" "$dropin"; then
  chmod 0644 "$candidate"
  mv -f -- "$candidate" "$dropin"
  systemctl daemon-reload
fi
