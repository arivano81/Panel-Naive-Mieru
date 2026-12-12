#!/usr/bin/env bash
# Uses only the disposable VM, a local origin and the Hysteria2 fixture.
(
  set -euo pipefail
  sing_version=1.14.2
  sing_release="sing-box-$sing_version-linux-amd64"
  sing_sha=a684484d7477d1437282ee411f4d131d0340aaad60a7868841ebd5d87dd8a0c6
  curl -fsSL --retry 3 "https://github.com/SagerNet/sing-box/releases/download/v$sing_version/$sing_release.tar.gz" -o "$work/sing-box.tar.gz"
  printf '%s  %s\n' "$sing_sha" "$work/sing-box.tar.gz" | sha256sum -c
  tar -xzf "$work/sing-box.tar.gz" -C "$work" "$sing_release/sing-box"
  sing="$work/$sing_release/sing-box"
  sing_pid=
  children=()
  firewall_rule=(-o lo -p udp -d 127.0.0.1 --dport "$hy_port" -j DROP)
  blocked=false
  cleanup_close_test() {
    local status=$? pid
    if $blocked; then iptables -D OUTPUT "${firewall_rule[@]}"; fi
    if [[ -n $sing_pid ]]; then kill "$sing_pid" 2>/dev/null || true; fi
    for pid in "${children[@]}"; do kill "$pid" 2>/dev/null || true; done
    if ((status)); then journalctl -u hysteria-server -n 25 --no-pager -o cat >&2; fi
  }
  trap cleanup_close_test EXIT

  jq -n --argjson port "$hy_port" --arg domain "$domain" '
    {inbounds:[{type:"mixed",listen:"127.0.0.1",listen_port:19016}],
      outbounds:[{type:"hysteria2",server:"127.0.0.1",server_port:$port,
        password:"live-b:fixture-hy2-password",tls:{enabled:true,server_name:$domain}}]}' > "$work/sing-hy2.json"
  "$sing" run -c "$work/sing-hy2.json" > "$work/sing-hy2.log" 2>&1 &
  sing_pid=$!

  cursor() {
    journalctl -u hysteria-server -n 1 --show-cursor --no-pager -o cat | sed -n 's/^-- cursor: //p'
  }
  wait_hy2_log() {
    local after=$1 pattern=$2 attempts=$3
    for ((attempt=0; attempt<attempts; attempt++)); do
      journalctl -u hysteria-server --after-cursor "$after" --no-pager -o cat > "$work/hy2-close-journal"
      if grep -E "$pattern" "$work/hy2-close-journal"; then return; fi
      sleep 0.5
    done
    echo "Expected Hysteria2 log not observed: $pattern" >&2
    return 1
  }

  for _ in {1..30}; do
    if [[ $(hy2_curl 19016 ping --max-time 1 2>/dev/null || true) == pong ]]; then break; fi
    sleep 0.25
  done
  [[ $(hy2_curl 19016 ping) == pong ]]
  hy2_curl 19016 download -o "$work/hy2-sing-download"
  [[ $(stat -c '%s' "$work/hy2-sing-download") == 2097152 ]]
  begin_stream sing-close 19016
  sing_stream=$stream_pid
  before_close=$(cursor)
  stable_pid=$(hy_pid)
  kill -TERM "$sing_pid"
  wait "$sing_pid"
  sing_pid=
  if wait "$sing_stream"; then echo 'Open stream survived a client shutdown' >&2; exit 1; fi
  wait_hy2_log "$before_close" 'client disconnected.*"id":[[:space:]]*"live-b~.*(Application error 0x0 \(remote\)|H3 error \(0x0\))' 20
  [[ $(hy_pid) == "$stable_pid" && $(hy2_curl 19014 ping) == pong ]]
  echo 'QUIC close: sing-box shutdown sent remote 0x0 and the healthy peer kept working'

  begin_stream network-loss 19014
  dropped_stream=$stream_pid
  before_loss=$(cursor)
  iptables -I OUTPUT "${firewall_rule[@]}"
  blocked=true
  wait_hy2_log "$before_loss" 'client disconnected.*"id":[[:space:]]*"live-b~.*timeout: no recent network activity' 95
  if wait "$dropped_stream"; then echo 'Open stream survived the UDP outage' >&2; exit 1; fi
  iptables -D OUTPUT "${firewall_rule[@]}"
  blocked=false
  [[ $(hy_pid) == "$stable_pid" ]]
  start_client live-b 19017
  echo 'QUIC outage: blocked UDP produced an inactivity timeout and a fresh client recovered'

  begin_stream service-restart 19017
  restarted_stream=$stream_pid
  systemctl restart hysteria-server
  [[ $(hy_pid) != "$stable_pid" ]]
  touch "$work/hy2-release-service-restart"
  if wait "$restarted_stream"; then echo 'Open stream survived a server restart' >&2; exit 1; fi
  start_client live-b 19018
  echo 'QUIC service restart: systemd replaced the PID, the old stream ended and a fresh client recovered'

  source "$root/tests/hy2-karing-canary.sh"
  source "$root/tests/vpn-ip-family-canary.sh"
)
