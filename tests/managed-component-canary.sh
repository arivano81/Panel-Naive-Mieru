#!/usr/bin/env bash
# Shared by the disposable systemd fixtures. Callers verify real client traffic
# before and after the component operation using their existing peer.

managed_component_update() (
  set -euo pipefail
  [[ ${VERTAFLUX_DISPOSABLE_GUEST:-} == 1 && $EUID == 0 ]]
  local kind=$1 pin=$2 bin=$3 version sha old
  version=$(jq -er --arg name "$pin" '.components[] | select(.name == $name) |
    .version | sub("^(app/)?v?"; "")' "$root/supply-chain/components.json")
  sha=$(jq -er --arg name "$pin" '.components[] | select(.name == $name) |
    .artifacts[] | select(.arch == "linux-amd64").sha256' "$root/supply-chain/components.json")
  old=$(sha256sum "$bin")
  bash "$root/panel/scripts/update_vpn_component.sh" "$kind" "$version" "$sha" "${old%% *}"
)

managed_component_rollback() (
  set -euo pipefail
  [[ ${VERTAFLUX_DISPOSABLE_GUEST:-} == 1 && $EUID == 0 ]]
  local kind=$1 pin=$2 bin=$3 unit=$4 before dropin status=0
  before=$(mktemp /run/vertaflux-component-canary.XXXXXX)
  dropin="/run/systemd/system/$unit.d/vertaflux-component-canary.conf"
  [[ ! -e "$dropin" ]]
  trap 'rm -f -- "$before" "$dropin"; systemctl daemon-reload' EXIT
  sha256sum "$bin" > "$before"
  chmod 0644 "$before"
  mkdir -p "$(dirname "$dropin")"
  printf '[Service]\nExecStartPre=/usr/bin/sha256sum --check --status %s\n' "$before" > "$dropin"
  systemctl daemon-reload
  managed_component_update "$kind" "$pin" "$bin" || status=$?
  [[ "$status" == 20 ]]
  sha256sum --check "$before"
  systemctl is-active --quiet "$unit"
  echo "Managed $kind update restored the running service after systemd rejected the candidate"
)
