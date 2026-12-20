#!/usr/bin/env bash
# Sourced by the component updater. Executed directly for Caddyfile changes and
# for retiring a standby after its last connection has finished.

CADDY_HANDOVER_SCRIPT=$(readlink -f "${BASH_SOURCE[0]}")
CADDY_HANDOVER_DIR=$(dirname "$CADDY_HANDOVER_SCRIPT")
CADDY_HANDOVER_STATE=/run/vertaflux-caddy-handover
CADDY_HANDOVER_TABLE=vertaflux_caddy_handover
CADDY_HANDOVER_UNIT=vertaflux-caddy-standby.service
CADDY_HANDOVER_LOCK=/run/lock/vertaflux-caddy-handover.lock
CADDY_HANDOVER_PORT=18443
CADDY_HANDOVER_CONFIG=/etc/caddy-naive/Caddyfile

handover_log() { printf '[CADDY HANDOVER] %s\n' "$*"; }

handover_live() {
  local sockets
  sockets=$(ss -Htn "( sport = :$1 )") || return 1
  awk '$1 ~ /^(ESTAB|SYN-RECV|FIN-WAIT-1|FIN-WAIT-2|CLOSE-WAIT|CLOSING|LAST-ACK)$/ {found=1}
       END {exit found ? 1 : 0}' <<< "$sockets"
}

handover_firewall() {
  # Existing INPUT allowlists need their own original-destination policy.
  # Decline them rather than allow the standby port around host firewall rules.
  local rules
  rules=$(nft -j list ruleset) || return 1
  jq -e '
    [.nftables[].chain | select(.hook == "input")] as $input |
    all($input[]; .policy == "accept") and
    (all(.nftables[] | .rule | select(. != null); . as $rule |
      (all($input[]; .family != $rule.family or .table != $rule.table or .name != $rule.chain)) and
      (all(.expr[]; (has("notrack") | not))) and
      (if (.chain | test("^PREROUTING$|^DOCKER$"; "i")) then
        all(.expr[]; (has("dnat") or has("redirect") | not)) else true end)))
  ' <<< "$rules" >/dev/null
}

handover_rules() {
  local file status=0
  file=$(mktemp "$CADDY_HANDOVER_STATE/nft.XXXXXX") || return 1
  if cat > "$file"; then
    nft -f "$file" || status=$?
  else
    status=1
  fi
  rm -f -- "$file"
  return "$status"
}

handover_setup_rules() {
  handover_rules <<NFT
table inet $CADDY_HANDOVER_TABLE {
  chain input {
    type filter hook input priority -5; policy accept;
    iifname "lo" tcp dport $CADDY_HANDOVER_PORT accept
    tcp dport $CADDY_HANDOVER_PORT ct status dnat ct original proto-dst $1 accept
    tcp dport $CADDY_HANDOVER_PORT drop
  }
  chain incoming { type nat hook prerouting priority -105; policy accept; }
  chain local { type nat hook output priority -105; policy accept; }
}
NFT
}

handover_shift() {
  handover_rules <<NFT
add rule inet $CADDY_HANDOVER_TABLE incoming fib daddr type local tcp dport $1 tcp flags & (syn | ack) == syn ct state new counter redirect to :$CADDY_HANDOVER_PORT
add rule inet $CADDY_HANDOVER_TABLE local ip daddr 127.0.0.10 tcp dport $1 meta skuid 0 return
add rule inet $CADDY_HANDOVER_TABLE local fib daddr type local tcp dport $1 tcp flags & (syn | ack) == syn ct state new counter redirect to :$CADDY_HANDOVER_PORT
NFT
}

handover_return() {
  handover_rules <<NFT
flush chain inet $CADDY_HANDOVER_TABLE incoming
flush chain inet $CADDY_HANDOVER_TABLE local
NFT
  local result=$?
  if (( result == 0 )); then rm -f -- "$CADDY_HANDOVER_STATE/switching"; fi
  return "$result"
}

handover_probe() {
  node "$CADDY_HANDOVER_DIR/../server/caddyHandover.js" probe "$CADDY_HANDOVER_STATE/pins.json" "$1" "$2"
}

handover_primary_ready() {
  local i
  for ((i=0;i<20;i++)); do
    if handover_probe 127.0.0.10 "$1" >/dev/null 2>&1; then return 0; fi
    sleep 0.3
  done
  return 1
}

handover_retire() {
  local rules sockets
  rules=$(nft -j list table inet "$CADDY_HANDOVER_TABLE") || return 1
  jq -e 'all(.nftables[] | .rule | select(. != null); .chain == "input")' <<< "$rules" >/dev/null || return 1
  handover_live "$CADDY_HANDOVER_PORT" || return 1
  if [[ "$(systemctl show "$CADDY_HANDOVER_UNIT" -p LoadState --value)" != not-found ]]; then
    systemctl stop "$CADDY_HANDOVER_UNIT" || return 1
  fi
  sockets=$(ss -Hltn "sport = :$CADDY_HANDOVER_PORT") || return 1
  [[ -z "$sockets" ]] || return 1
  nft delete table inet "$CADDY_HANDOVER_TABLE" || return 1
  rm -rf -- "$CADDY_HANDOVER_STATE"
}

handover_retire_later() {
  if handover_retire; then return 0; fi
  handover_log 'The standby will run until its remaining clients disconnect.'
  if ! systemd-run --quiet --on-active=3s --unit=vertaflux-caddy-retire \
      /bin/bash "$CADDY_HANDOVER_SCRIPT" --finish; then
    handover_log "Could not schedule cleanup. Run $CADDY_HANDOVER_SCRIPT --finish after the standby drains."
  fi
}

caddy_with_handover() (
  local port="$1" binary="$2" max_wait="$3"
  shift 3
  local pid listeners udp attempt checksum phase=initial status=0
  umask 077
  [[ $EUID -eq 0 && "$port" =~ ^[0-9]+$ && "$max_wait" =~ ^[0-9]+$ && "$port" -ne "$CADDY_HANDOVER_PORT" ]] || return 1
  for tool in nft ss jq systemd-run node runuser; do
    command -v "$tool" >/dev/null || { handover_log "Missing $tool"; return 1; }
  done
  exec 9>"$CADDY_HANDOVER_LOCK"
  flock -n 9 || return 75
  if [[ -e "$CADDY_HANDOVER_STATE" ]] || nft list table inet "$CADDY_HANDOVER_TABLE" >/dev/null 2>&1; then
    handover_log 'A previous handover is still active. Inspect it before beginning another.'
    return 75
  fi
  handover_firewall || { handover_log 'Unsupported input or NAT rules; the running service was kept.'; return 1; }
  pid=$(systemctl show caddy-naive -p MainPID --value) || return 1
  listeners=$(ss -Hltnp "sport = :$port") && udp=$(ss -Hlunp "sport = :$port") || return 1
  [[ "$pid" =~ ^[1-9][0-9]*$ && -n "$listeners" && "$udp" != *"pid=$pid,"* ]] || return 1
  if grep -Fv "pid=$pid," <<< "$listeners" >/dev/null; then return 1; fi
  [[ "$(systemctl show caddy-naive -p User --value)" == caddy ]] || return 1
  listeners=$(ss -Hltn "sport = :$CADDY_HANDOVER_PORT") || return 1
  [[ -z "$listeners" ]] || return 1
  install -d -o root -g caddy -m 0750 "$CADDY_HANDOVER_STATE" || return 1

  cleanup_handover() {
    case "$phase" in
      initial) rm -rf -- "$CADDY_HANDOVER_STATE" ;;
      guarded|returned)
        rm -f -- "$CADDY_HANDOVER_STATE/switching"
        handover_retire_later ;;
      shifted)
        if handover_return; then handover_retire_later; fi ;;
      applying)
        : > "$CADDY_HANDOVER_STATE/needs-recovery"
        handover_log 'Primary health is unconfirmed. The standby still handles new connections; inspect before returning them.' ;;
    esac
  }
  trap cleanup_handover EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  : > "$CADDY_HANDOVER_STATE/switching" || return 1
  checksum=$(sha256sum "$CADDY_HANDOVER_CONFIG") || return 1
  install -d -o caddy -g caddy -m 0700 "$CADDY_HANDOVER_STATE"/{data,state} || return 1
  "$binary" adapt --config "$CADDY_HANDOVER_CONFIG" --adapter caddyfile \
    >"$CADDY_HANDOVER_STATE/live.json" 2>"$CADDY_HANDOVER_STATE/adapt.log" || return 1
  node "$CADDY_HANDOVER_DIR/../server/caddyHandover.js" prepare "$CADDY_HANDOVER_STATE/live.json" \
    "$port" "$CADDY_HANDOVER_PORT" /var/lib/caddy/caddy/certificates "$CADDY_HANDOVER_STATE" \
    /var/log/caddy-naive/access.log || return 1
  chown root:caddy "$CADDY_HANDOVER_STATE"/leaf-* "$CADDY_HANDOVER_STATE/standby.json" || return 1
  chmod 0640 "$CADDY_HANDOVER_STATE"/leaf-* "$CADDY_HANDOVER_STATE/standby.json" || return 1
  runuser -u caddy -- env XDG_DATA_HOME="$CADDY_HANDOVER_STATE/data" XDG_CONFIG_HOME="$CADDY_HANDOVER_STATE/state" \
    "$binary" validate --config "$CADDY_HANDOVER_STATE/standby.json" \
    >"$CADDY_HANDOVER_STATE/validate.log" 2>&1 || return 1
  handover_setup_rules "$port" || return 1
  phase=guarded
  systemd-run --quiet --unit="$CADDY_HANDOVER_UNIT" --property=Type=exec --property=User=caddy --property=Group=caddy \
    --property=NoNewPrivileges=yes --property=TimeoutStopSec=infinity \
    --setenv XDG_DATA_HOME="$CADDY_HANDOVER_STATE/data" --setenv XDG_CONFIG_HOME="$CADDY_HANDOVER_STATE/state" \
    "$binary" run --config "$CADDY_HANDOVER_STATE/standby.json" || return 1
  for ((attempt=0;attempt<20;attempt++)); do
    if handover_probe 127.0.0.1 "$CADDY_HANDOVER_PORT" >/dev/null 2>&1; then break; fi
    sleep 0.3
  done
  (( attempt < 20 )) || return 1
  phase=shifted
  handover_shift "$port" || return 1
  handover_probe 127.0.0.1 "$port" || return 1
  handover_log 'New connections are handled by the standby; waiting for the primary connections to finish.'
  local deadline=$((SECONDS + max_wait))
  until handover_live "$port"; do
    if (( SECONDS >= deadline )); then
      handover_log 'The primary still has active sessions; the update was deferred.'
      return 21
    fi
    sleep 1
  done

  if [[ "$(sha256sum "$CADDY_HANDOVER_CONFIG")" != "$checksum" ]]; then
    handover_log 'Caddyfile changed during the handover. The update was deferred.'
    return 21
  fi
  phase=applying
  "$@" || status=$?
  if (( status == 2 )) || ! handover_primary_ready "$port"; then return 2; fi
  handover_return || return 2
  phase=returned
  return "$status"
)

handover_apply_file() {
  local candidate="$1" port="$2" backup="$3" staged
  cmp -s "$backup" "$CADDY_HANDOVER_CONFIG" || return 1
  staged=$(mktemp "$CADDY_HANDOVER_CONFIG.new.XXXXXX") || return 1
  if ! install -o root -g caddy -m 0640 "$candidate" "$staged" ||
      ! mv -fT "$staged" "$CADDY_HANDOVER_CONFIG"; then
    rm -f -- "$staged"
    return 1
  fi
  if systemctl restart caddy-naive && handover_primary_ready "$port"; then return 0; fi
  if install -o root -g caddy -m 0640 "$backup" "$staged" &&
     mv -fT "$staged" "$CADDY_HANDOVER_CONFIG" &&
     systemctl restart caddy-naive && handover_primary_ready "$port"; then
    handover_log 'The previous Caddyfile was restored.'
    return 20
  fi
  rm -f -- "$staged"
  return 2
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  set -euo pipefail
  [[ $EUID -eq 0 ]] || exit 1
  if [[ $# == 1 && $1 == --finish ]]; then
    while [[ -d "$CADDY_HANDOVER_STATE" ]]; do
      if ( flock -n 9 && handover_retire ) 9>"$CADDY_HANDOVER_LOCK"; then exit 0; fi
      if [[ -f "$CADDY_HANDOVER_STATE/needs-recovery" ]]; then
        handover_log 'New traffic remains on the standby. Verify the primary before retiring it.'
        exit 2
      fi
      sleep 3
    done
    exit 0
  fi
  [[ $# == 2 && $1 == --apply && -f $2 ]] || { handover_log 'Usage: caddy_handover.sh --apply /path/to/Caddyfile'; exit 1; }
  exec 8>/run/lock/vertaflux-maintenance.lock
  flock -n 8 || exit 75
  port=$(jq -er '.naivePort // 443' /etc/vertaflux/config.json)
  binary=/usr/local/bin/caddy-naive
  umask 077
  mkdir -p /etc/caddy-naive/backups
  backup_dir=$(mktemp -d /etc/caddy-naive/backups/handover.XXXXXX)
  cp -- "$2" "$backup_dir/candidate"
  cp -- "$CADDY_HANDOVER_CONFIG" "$backup_dir/Caddyfile"
  "$binary" validate --config "$backup_dir/candidate" --adapter caddyfile >"$backup_dir/validation.log" 2>&1
  "$binary" adapt --config "$CADDY_HANDOVER_CONFIG" --adapter caddyfile >"$backup_dir/current.json" 2>>"$backup_dir/validation.log"
  "$binary" adapt --config "$backup_dir/candidate" --adapter caddyfile >"$backup_dir/candidate.json" 2>>"$backup_dir/validation.log"
  node "$CADDY_HANDOVER_DIR/../server/caddyHandover.js" compatible "$backup_dir/current.json" "$backup_dir/candidate.json" "$port"
  rm -- "$backup_dir/current.json" "$backup_dir/candidate.json"
  handover_log "Previous Caddyfile: $backup_dir/Caddyfile"
  caddy_with_handover "$port" "$binary" 90 handover_apply_file "$backup_dir/candidate" "$port" "$backup_dir/Caddyfile"
fi
