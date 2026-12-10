#!/usr/bin/env bash
set -euo pipefail

if [[ ${1:-} == --grant ]]; then
  shift
  for file in "$@"; do
    if ! runuser -u hysteria -- test -r "$file"; then
      # Use the certificate owner's privileges, even though ExecStartPre runs as root.
      runuser -u caddy -- /usr/bin/setfacl -m u:hysteria:r -- "$file"
      runuser -u hysteria -- test -r "$file"
    fi
  done
  exit 0
fi

[[ ${1:-} == --install && $EUID -eq 0 ]] || exit 2
config=/etc/hysteria/config.yaml
helper=/usr/local/libexec/vertaflux/hy2-cert-access.sh
dropin=/etc/systemd/system/hysteria-server.service.d/20-vertaflux-cert-access.conf
tls_field() {
  awk -v field="$1:" '/^tls:[[:space:]]*($|#)/{tls=1; next} /^[^[:space:]#]/{tls=0} tls && $1==field {print $2; exit}' "$config"
}
cert=$(tls_field cert)
key=$(tls_field key)

# Only install the hook for the standard Caddy-managed pair. Standalone ACME
# and administrator-managed TLS keep their own access policy.
if [[ ! $cert =~ ^/[a-zA-Z0-9._/-]+\.crt$ || $key != "${cert%.crt}.key" ||
      $cert != */caddy/certificates/* || $(stat -c '%U' -- "$cert" "$key" 2>/dev/null || true) != $'caddy\ncaddy' ]]; then
  if [[ -f $dropin ]]; then
    rm -- "$dropin"
    systemctl daemon-reload
  fi
  exit 0
fi
[[ -x /usr/bin/setfacl ]] || { echo 'Hysteria2 certificate access requires the acl package' >&2; exit 1; }
install -d -m 0755 "$(dirname "$helper")" "$(dirname "$dropin")"
if [[ ! $0 -ef $helper ]]; then install -m 0755 "$0" "$helper"; fi
candidate=$(mktemp "${dropin}.XXXXXXXX")
trap 'rm -f -- "$candidate"' EXIT
printf '[Service]\nExecStartPre=+/usr/bin/bash %s --grant %s %s\n' "$helper" "$cert" "$key" > "$candidate"
if ! cmp -s "$candidate" "$dropin"; then
  chmod 0644 "$candidate"
  mv -f -- "$candidate" "$dropin"
  systemctl daemon-reload
fi
