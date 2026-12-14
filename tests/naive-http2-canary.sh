#!/usr/bin/env bash
# Sourced in the disposable systemd VM, with the pinned Caddy and test CA installed.
(
  set -euo pipefail
  unit=vertaflux-naive-h2-canary
  fixture_ip=198.51.100.70
  cert=/usr/local/share/ca-certificates/vertaflux-canary.crt
  caddy_config="$work/naive-h2.Caddyfile"
  cleanup_h2() {
    local status=$?
    systemctl stop "$unit" || true
    ip addr del "$fixture_ip/32" dev lo 2>/dev/null || true
    if ((status)); then journalctl -u "$unit" -n 40 --no-pager -o cat >&2; fi
  }
  trap cleanup_h2 EXIT
  ip addr add "$fixture_ip/32" dev lo
  printf '127.0.0.1 %s\n' "$domain" >> /etc/hosts
  cat > "$caddy_config" <<EOF
{
  admin off
  debug
  auto_https off
  order forward_proxy first
  servers {
    protocols h1 h2
  }
}
:19130, $domain:19130 {
  tls $cert $work/tls.key
  log
  route {
    respond /ready before
    reverse_proxy /api/* 127.0.0.1:3000
    forward_proxy {
      basic_auth alpha fixture-alpha-secret
      basic_auth beta fixture-beta-secret
    }
  }
}
EOF
  cat > "/run/systemd/system/$unit.service" <<EOF
[Service]
Type=notify
IPAccounting=yes
ExecStart=/usr/local/bin/caddy-naive run --config $caddy_config --adapter caddyfile
ExecReload=/bin/kill -USR1 \$MAINPID
EOF
  systemctl daemon-reload
  systemctl start "$unit"
  env -u PANEL_GITHUB_TOKEN -u GITHUB_TOKEN -u GH_TOKEN \
    GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=protocol.https.allow GIT_CONFIG_VALUE_0=never \
    NODE_EXTRA_CA_CERTS="$cert" VERTAFLUX_CANARY_ADMIN_PASSWORD="$admin_password" \
    node "$root/tests/naive-http2-canary.js" "$unit" "$caddy_config" "$cert" "$domain" "$fixture_ip" "$root/update.sh"
  journalctl -u "$unit" --no-pager -o cat > "$work/naive-h2-journal"
  # The upstream refuses one target independently of the canceled stream.
  grep -m 1 -E 'no allowed IP addresses|connection refused' "$work/naive-h2-journal"
  grep -m 1 -E '"msg":"handled request".*"host":"198\.51\.100\.70:19132"' "$work/naive-h2-journal"
  echo 'Naive HTTP/2: client cancellation and upstream dial failure both reproduced with service still healthy'
)
