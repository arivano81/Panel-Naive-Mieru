#!/usr/bin/env bash
set -euo pipefail

if [[ ${1:-} == --grant ]]; then
  shift
  for file in "$@"; do
    if ! runuser -u hysteria -- test -r "$file"; then
      # Use the certificate owner's privileges, even though ExecStartPre runs as root.
      runuser -u caddy -- /usr/bin/setfacl -m u:hysteria:r -- "$file"
      if ! runuser -u hysteria -- test -r "$file"; then
        echo 'Hysteria2 cannot read the Caddy TLS files after granting access; check directory permissions' >&2
        exit 1
      fi
    fi
  done
  exit 0
fi

mode=${1:-}
[[ $EUID -eq 0 && ( $mode == --install || $mode == --refresh ) ]] || exit 2
config=/etc/hysteria/config.yaml
helper=/usr/local/libexec/vertaflux/hy2-cert-access.sh
dropin=/etc/systemd/system/hysteria-server.service.d/20-vertaflux-cert-access.conf
watcher=/etc/systemd/system/caddy-cert-watcher
tls_field() {
  awk -v field="$1:" '/^tls:[[:space:]]*($|#)/{tls=1; next} /^[^[:space:]#]/{tls=0} tls && $1==field {print $2; exit}' "$config"
}
cert=$(tls_field cert)
key=$(tls_field key)

# Only install the hook for the standard Caddy-managed pair. Standalone ACME
# and administrator-managed TLS keep their own access policy.
if [[ ! $cert =~ ^/[a-zA-Z0-9._/-]+\.crt$ || $key != "${cert%.crt}.key" ||
      $cert != */caddy/certificates/* ]]; then
  [[ $mode == --install ]] || exit 0
  if grep -Fxq -e "ExecStart=/usr/bin/bash $helper --refresh" \
      -e 'ExecStart=/bin/systemctl restart hysteria-server.service' "$watcher.service" 2>/dev/null; then
    systemctl disable --now caddy-cert-watcher.path >/dev/null
  fi
  if [[ -f $dropin ]]; then
    rm -- "$dropin"
    systemctl daemon-reload
  fi
  exit 0
fi
if [[ ! -f $cert || ! -f $key || -L $cert || -L $key ||
      $(stat -c '%U' -- "$cert" "$key" 2>/dev/null || true) != $'caddy\ncaddy' ]]; then
  [[ $mode == --refresh ]] && exit 0
  echo 'Caddy certificate pair is absent or does not have the expected file ownership' >&2
  exit 1
fi
[[ -x /usr/bin/setfacl ]] || { echo 'Hysteria2 certificate access requires the acl package' >&2; exit 1; }
/usr/bin/bash "$0" --grant "$cert" "$key"
[[ $mode == --install ]] || exit 0

install -d -m 0755 "$(dirname "$helper")" "$(dirname "$dropin")"
if [[ ! $0 -ef $helper ]]; then install -m 0755 "$0" "$helper"; fi
changed=false
write_unit() {
  local target=$1 candidate
  candidate=$(mktemp "${target}.XXXXXXXX")
  cat > "$candidate"
  if cmp -s "$candidate" "$target"; then
    rm -f -- "$candidate"
  else
    chmod 0644 "$candidate"
    mv -f -- "$candidate" "$target"
    changed=true
  fi
}
write_unit "$dropin" <<EOF
[Service]
ExecStartPre=+/usr/bin/bash $helper --refresh
EOF
write_unit "$watcher.service" <<EOF
[Unit]
Description=Restore Hysteria2 read access after Caddy TLS rotation

[Service]
Type=oneshot
ExecStart=/usr/bin/bash $helper --refresh
EOF
write_unit "$watcher.path" <<EOF
[Unit]
Description=Watch the Caddy TLS pair used by Hysteria2

[Path]
PathChanged=$(dirname "$cert")
PathChanged=$cert
PathChanged=$key

[Install]
WantedBy=multi-user.target
EOF
if $changed; then
  systemctl daemon-reload
  systemctl restart caddy-cert-watcher.path
fi
systemctl enable --now caddy-cert-watcher.path >/dev/null
