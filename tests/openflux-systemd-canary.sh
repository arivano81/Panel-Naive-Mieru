#!/usr/bin/env bash
set -euo pipefail

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
INSTALLER="$ROOT/panel/scripts/install_openflux.sh"
LIFECYCLE="$ROOT/panel/scripts/openflux_profile.sh"
UNINSTALLER="$ROOT/panel/scripts/uninstall_openflux.sh"
STATE=/root/rixxx-openflux-systemd-canary.json
PROFILE=systemd-canary
CORE_SERVICES=(caddy-naive mita hysteria-server xray panel-naive-mieru)
PREPARE_COMMITTED=0

die() { printf '[OPENFLUX CANARY] ERROR: %s\n' "$*" >&2; exit 1; }
log() { printf '[OPENFLUX CANARY] %s\n' "$*"; }
require_root_debian13() {
  [[ $EUID -eq 0 ]] || die 'run as root on a disposable server'
  [[ -r /etc/os-release ]] || die 'cannot identify the operating system'
  # shellcheck disable=SC1091
  . /etc/os-release
  [[ "${ID:-}" == debian && "${VERSION_ID:-}" == 13 ]] || die 'Debian 13 is required'
  for cmd in jq systemctl ss; do command -v "$cmd" >/dev/null || die "missing dependency: $cmd"; done
}
core_state() {
  local service active
  for service in "${CORE_SERVICES[@]}"; do
    active=false
    systemctl is-active --quiet "$service" 2>/dev/null && active=true
    jq -cn --arg key "$service" --argjson value "$active" '{key:$key,value:$value}'
  done | jq -cs 'from_entries'
}
read_state() {
  [[ -f "$STATE" && ! -L "$STATE" ]] || die "missing canary state: $STATE"
  [[ "$(stat -c '%a' "$STATE")" == 600 ]] || die 'canary state permissions are not 600'
  jq -e . "$STATE" >/dev/null || die 'canary state is invalid'
  [[ "$(jq -r .machineId "$STATE")" == "$(cat /etc/machine-id)" ]] || die 'state belongs to another machine'
}
assert_core_unchanged() {
  local expected current
  expected=$(jq -c .coreServices "$STATE")
  current=$(core_state)
  [[ "$current" == "$expected" ]] || die "primary service state changed: expected $expected, got $current"
}

prepare() {
  [[ $# -eq 2 || $# -eq 3 ]] || die 'prepare requires <public-host> [port]'
  local host=$2 port=${3:-18445} boot_id machine_id baseline status
  PREPARE_COMMITTED=0
  [[ "$port" =~ ^[0-9]+$ ]] && (( port >= 1024 && port <= 65535 )) || die 'port must be 1024..65535'
  [[ ! -e "$STATE" ]] || die "remove stale state only after auditing it: $STATE"
  [[ ! -e /usr/local/bin/openflux && ! -e /etc/systemd/system/openflux-exit@.service &&
     ! -d /etc/openflux ]] || die 'existing OpenFlux installation found; use a clean disposable server'
  compgen -G '/root/openflux-*-client' >/dev/null && die 'existing OpenFlux client bundle found'
  ss -H -ltn "sport = :$port" | grep -q . && die "TCP port $port is already in use"
  baseline=$(core_state); boot_id=$(cat /proc/sys/kernel/random/boot_id); machine_id=$(cat /etc/machine-id)
  rollback_prepare() {
    local rc=$?
    trap - EXIT
    if (( rc != 0 && PREPARE_COMMITTED == 0 )); then
      bash "$UNINSTALLER" --purge >/dev/null 2>&1 || true
      rm -f "$STATE"
    fi
    exit "$rc"
  }
  trap rollback_prepare EXIT
  bash "$INSTALLER"
  bash "$LIFECYCLE" create "$PROFILE" "$port" "$host" >/dev/null
  bash "$LIFECYCLE" start "$PROFILE" >/dev/null
  status=$(bash "$LIFECYCLE" status "$PROFILE")
  jq -e '.active == true and .enabled == true and .listening == true and .healthy == true' \
    <<<"$status" >/dev/null || die 'profile did not become healthy and reboot-enabled'
  jq -n --arg profile "$PROFILE" --arg host "$host" --argjson port "$port" \
    --arg bootId "$boot_id" --arg machineId "$machine_id" --argjson coreServices "$baseline" \
    '{profile:$profile,host:$host,port:$port,bootId:$bootId,machineId:$machineId,
      coreServices:$coreServices,verifiedAfterReboot:false}' > "${STATE}.new"
  chmod 0600 "${STATE}.new"; mv "${STATE}.new" "$STATE"
  assert_core_unchanged
  PREPARE_COMMITTED=1
  log "prepared healthy profile $PROFILE on TCP $port"
  log 'reboot now, then run: sudo bash tests/openflux-systemd-canary.sh verify'
}

verify() {
  [[ $# -eq 1 ]] || die 'verify takes no arguments'
  read_state
  [[ "$(jq -r .bootId "$STATE")" != "$(cat /proc/sys/kernel/random/boot_id)" ]] \
    || die 'the server has not rebooted since prepare'
  local profile status
  profile=$(jq -r .profile "$STATE")
  status=$(bash "$LIFECYCLE" status "$profile")
  jq -e '.active == true and .enabled == true and .listening == true and .healthy == true' \
    <<<"$status" >/dev/null || die 'profile was not restored healthy after reboot'
  assert_core_unchanged
  jq '.verifiedAfterReboot = true' "$STATE" > "${STATE}.new"
  chmod 0600 "${STATE}.new"; mv "${STATE}.new" "$STATE"
  log 'reboot persistence verified; run cleanup to test scoped uninstall'
}

test_reinstall_rollback() (
  [[ $# -eq 1 && ${VERTAFLUX_DISPOSABLE_GUEST:-} == 1 ]] || die 'rollback requires the disposable CI guest'
  read_state
  assert_core_unchanged
  local profile unit work invocation output
  profile=$(jq -er .profile "$STATE")
  unit="openflux-exit@$profile.service"
  work=$(mktemp -d)
  trap 'rm -rf "$work"' EXIT

  invocation=$(systemctl show -p InvocationID --value "$unit")
  output=$(bash "$INSTALLER")
  grep -F '"changed":false' <<<"$output" >/dev/null
  [[ -n "$invocation" && "$(systemctl show -p InvocationID --value "$unit")" == "$invocation" ]]

  export CANARY_UNIT=/etc/systemd/system/openflux-exit@.service
  export CANARY_REGISTRY=/etc/vertaflux/components.json
  export CANARY_WORK="$work"
  export CANARY_SYSTEMCTL
  CANARY_SYSTEMCTL=$(command -v systemctl)
  cp "$CANARY_UNIT" "$work/canonical.service"
  printf '\n# Local drift for the rollback canary\n' >> "$CANARY_UNIT"
  if output=$(bash "$INSTALLER" 2>&1); then die 'replacement was allowed with an active profile'; fi
  grep -F 'stop all OpenFlux profiles before update' <<<"$output" >/dev/null
  local root=$ROOT
  source "$root/tests/managed-component-canary.sh"
  if output=$(managed_component_update openflux openflux /usr/local/bin/openflux 2>&1); then
    die 'the managed update accepted an active OpenFlux profile'
  fi
  grep -F 'stop active OpenFlux profiles' <<<"$output" >/dev/null
  [[ "$(systemctl show -p InvocationID --value "$unit")" == "$invocation" ]]
  bash "$LIFECYCLE" stop "$profile" >/dev/null

  jq '.components.openflux.canaryPrevious = true' "$CANARY_REGISTRY" > "$work/previous.json"
  install -m 0644 "$work/previous.json" "$CANARY_REGISTRY"
  sha256sum /usr/local/bin/openflux "$CANARY_UNIT" "$CANARY_REGISTRY" \
    /etc/openflux/profiles/"$profile".{conf,json} /etc/openflux/secrets/"$profile".key \
    /root/openflux-"$profile"-client/{client.conf,openflux.key} > "$work/before.sha256"

  # Let the real installer replace its files, then fail its first daemon-reload.
  # The rollback's own reload goes to systemd so the restored unit is exercised.
  cat > "$work/systemctl" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
if [[ "$*" == daemon-reload && ! -e "$CANARY_WORK/fault-triggered" ]]; then
  cmp -s "$CANARY_UNIT" "$CANARY_WORK/canonical.service"
  jq -e '.components.openflux.installed and (.components.openflux | has("canaryPrevious") | not)' \
    "$CANARY_REGISTRY" >/dev/null
  touch "$CANARY_WORK/fault-triggered"
  exit 1
fi
exec "$CANARY_SYSTEMCTL" "$@"
SH
  chmod 0755 "$work/systemctl"
  local status=0
  PATH="$work:$PATH" managed_component_update openflux openflux /usr/local/bin/openflux || status=$?
  [[ "$status" == 20 ]] || die 'managed update did not report restoration after a failed daemon-reload'
  [[ -f "$work/fault-triggered" ]] || die 'installer failed before replacing the files'
  sha256sum --quiet -c "$work/before.sha256"
  systemctl is-active --quiet "$unit" && die 'rollback started a stopped profile'
  managed_component_update openflux openflux /usr/local/bin/openflux
  bash "$LIFECYCLE" start "$profile" >/dev/null
  assert_core_unchanged
  log 'reinstall rollback preserved the binary, unit, registry, profile and client bundle'
)

cleanup() {
  [[ $# -eq 1 ]] || die 'cleanup takes no arguments'
  read_state
  jq -e '.verifiedAfterReboot == true' "$STATE" >/dev/null || die 'run verify after reboot before cleanup'
  local profile profiles
  profile=$(jq -r .profile "$STATE"); profiles=$(bash "$LIFECYCLE" list)
  jq -e --arg id "$profile" 'length == 1 and .[0].id == $id' <<<"$profiles" >/dev/null \
    || die 'unexpected OpenFlux profiles found; refusing broad cleanup'
  assert_core_unchanged
  bash "$UNINSTALLER" --purge
  [[ ! -e /usr/local/bin/openflux && ! -e /etc/systemd/system/openflux-exit@.service &&
     ! -d /etc/openflux ]] || die 'OpenFlux artifacts remain after uninstall'
  assert_core_unchanged
  rm -f "$STATE"
  log 'systemd, reboot and scoped uninstall canary passed'
}

require_root_debian13
case "${1:-}" in
  prepare) prepare "$@" ;;
  verify) verify "$@" ;;
  rollback) test_reinstall_rollback "$@" ;;
  cleanup) cleanup "$@" ;;
  *) die 'usage: openflux-systemd-canary.sh prepare <public-host> [port] | verify | rollback | cleanup' ;;
esac
