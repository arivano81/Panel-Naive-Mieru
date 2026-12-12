#!/usr/bin/env bash
# Sourced with the panel and test CA installed on a disposable Debian guest.
(
  set -euo pipefail
  [[ ${VERTAFLUX_DISPOSABLE_GUEST:-} == 1 && $EUID == 0 && $(ps -p 1 -o comm=) == systemd ]]
  stage="$work/caddy-rollback"
  unit=vertaflux-caddy-rollback.service
  dropin="/run/systemd/system/$unit.d/rollback.conf"
  fixture_ip=198.51.100.70
  cert=/usr/local/share/ca-certificates/vertaflux-canary.crt
  mkdir "$stage"
  mkdir "$stage/previous"
  cleanup() {
    local status=$?
    if (( status )); then command systemctl status "$unit" --no-pager >&2 || true; fi
    command systemctl stop "$unit" 2>/dev/null || true
    rm -f -- "$dropin" "/run/systemd/system/$unit"
    command systemctl daemon-reload || true
    if [[ -n ${origin_pid:-} ]]; then kill "$origin_pid" 2>/dev/null || true; fi
    ip addr del "$fixture_ip/32" dev lo 2>/dev/null || true
  }
  ip addr add "$fixture_ip/32" dev lo
  trap cleanup EXIT

  curl -fsSL --retry 3 --max-time 120 \
    https://github.com/klzgrad/forwardproxy/releases/download/v2.11.7-naive/caddy-forwardproxy-naive.tar.xz \
    -o "$stage/previous.tar.xz"
  printf '%s  %s\n' ac97057c925bb098eb575e7b0cb8bd547d4c5f845b09a3dedfbe34444aa7ae88 \
    "$stage/previous.tar.xz" | sha256sum -c -
  tar -xJf "$stage/previous.tar.xz" -C "$stage/previous"
  previous=$(find "$stage/previous" -type f \( -name caddy -o -name caddy-forwardproxy-naive -o -name caddy-naive \) -print -quit)
  install -m 0755 "$previous" "$stage/caddy-naive"
  sha256sum "$stage/caddy-naive" > "$stage/previous.sha256"

  export VERTAFLUX_UPDATE_LIBRARY_ONLY=1
  source "$root/update.sh"
  CADDY_BIN="$stage/caddy-naive"
  CADDY_FILE="$stage/Caddyfile"
  VERSION_FILE="$stage/version"
  LEGACY_NAIVE_BIN="$stage/legacy-naive"
  DRY_RUN=false
  FORCE=false
  fix_caddy_perms() { :; }
  # Route just the updater's service operations to the isolated, real systemd unit.
  systemctl() {
    local arg
    local -a arguments=()
    for arg in "$@"; do
      [[ "$arg" != caddy-naive ]] || arg="$unit"
      arguments+=("$arg")
    done
    command systemctl "${arguments[@]}"
  }
  cat > "$CADDY_FILE" <<EOF
{
  admin off
  auto_https off
}
:19144, $domain:19144 {
  bind 127.0.0.1
  tls $cert $work/tls.key
  forward_proxy {
    basic_auth canary fixture-caddy-password
  }
}
EOF
  cat > "/run/systemd/system/$unit" <<EOF
[Service]
Type=notify
WorkingDirectory=$stage
ExecStart=$CADDY_BIN run --config $CADDY_FILE --adapter caddyfile
EOF
  mkdir -p "$(dirname "$dropin")"
  printf '[Service]\nExecStartPre=/usr/bin/sha256sum --check --status %s\n' "$stage/previous.sha256" > "$dropin"
  echo caddy-rollback-ok > "$stage/result.txt"
  python3 -m http.server 19145 --bind "$fixture_ip" --directory "$stage" > "$stage/http.log" 2>&1 &
  origin_pid=$!
  check_connect() {
    local body
    for _ in {1..10}; do
      if body=$(curl -fsS --noproxy '' --max-time 3 --proxytunnel --proxy "https://$domain:19144" \
        --resolve "$domain:19144:127.0.0.1" --proxy-cacert "$cert" --proxy-user canary:fixture-caddy-password \
        "http://$fixture_ip:19145/result.txt" 2>"$stage/connect.log") && [[ "$body" == caddy-rollback-ok ]]; then
        return 0
      fi
      sleep 0.25
    done
    cat "$stage/connect.log" >&2
    echo 'Authenticated HTTPS CONNECT through Caddy did not return the expected response' >&2
    return 1
  }
  core_units() {
    command systemctl show caddy-naive mita hysteria-server xray pm2-root -p MainPID -p InvocationID
  }
  core_units > "$stage/core-units"
  sha256sum "$CADDY_FILE" > "$stage/config.sha256"
  command systemctl daemon-reload
  command systemctl start "$unit"
  check_connect

  if (update_caddy_naive) > "$stage/update-failed.log" 2>&1; then
    echo 'Caddy updater accepted a candidate that systemd refused to start' >&2
    exit 1
  fi
  grep -Fq 'Pinned Caddy did not start; previous executable restored' "$stage/update-failed.log" ||
    { cat "$stage/update-failed.log" >&2; exit 1; }
  sha256sum -c "$stage/previous.sha256"
  check_connect
  echo 'Caddy rollback restored the previous official executable and authenticated HTTPS CONNECT'

  rm -f -- "$dropin"
  command systemctl daemon-reload
  update_caddy_naive
  printf '%s  %s\n' "$CADDY_NAIVE_BINARY_SHA256" "$CADDY_BIN" | sha256sum -c -
  check_connect
  sha256sum -c "$stage/config.sha256"
  core_units | cmp - "$stage/core-units"
  echo "Caddy $CADDY_NAIVE_VERSION passed authenticated HTTPS CONNECT after the successful update"
)
