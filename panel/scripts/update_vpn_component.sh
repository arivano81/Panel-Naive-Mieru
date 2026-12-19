#!/usr/bin/env bash
set -euo pipefail

die() { printf '[COMPONENT UPDATE] ERROR: %s\n' "$*" >&2; exit 1; }
[[ $# == 4 && $EUID == 0 && $(uname -m) == x86_64 ]] || die 'invalid invocation'
kind=$1 version=$2 checksum=$3 previous=$4
[[ "$version" =~ ^[0-9]{1,8}\.[0-9]{1,8}\.[0-9]{1,8}$ &&
   "$checksum" =~ ^[a-f0-9]{64}$ && "$previous" =~ ^[a-f0-9]{64}$ ]] || die 'invalid release target'

if [[ ${VERTAFLUX_MAINTENANCE_LOCKED:-0} != 1 ]]; then
  export VERTAFLUX_MAINTENANCE_LOCKED=1
  exec flock -n -E 75 --close /run/lock/vertaflux-maintenance.lock /bin/bash "${BASH_SOURCE[0]}" "$@"
fi

registry=/etc/vertaflux/components.json
script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
unit=
package=
case "$kind" in
  mita|mieruClient)
    package=mita
    component=mieru
    if [[ "$kind" == mieruClient ]]; then package=mieru; component=mieruClient; fi
    bin="/usr/bin/$package"
    unit="$package.service"
    asset="https://github.com/enfein/mieru/releases/download/v$version/${package}_${version}_amd64.deb"
    ;;
  hysteria2)
    component=hysteria2
    bin=/usr/local/bin/hysteria
    unit=hysteria-server.service
    asset="https://github.com/HyNetworks/hysteria/releases/download/app/v$version/hysteria-linux-amd64"
    ;;
  wgcf)
    component=wgcf
    bin=/usr/local/bin/wgcf
    asset="https://github.com/ViRb3/wgcf/releases/download/v$version/wgcf_${version}_linux_amd64"
    ;;
  openflux)
    bin=/usr/local/bin/openflux
    installer="$script_dir/install_openflux.sh"
    grep -Fx "OPENFLUX_VERSION=\"v$version\"" "$installer" >/dev/null &&
      grep -Fx "OPENFLUX_SHA256=\"$checksum\"" "$installer" >/dev/null ||
      die 'update VertaFlux first to get the matching OpenFlux adapter'
    ;;
  *) die 'unknown component' ;;
esac
[[ -x "$bin" && -f "$bin" && ! -L "$bin" ]] || die 'component is not installed at the managed path'
verify() { printf '%s  %s\n' "$1" "$2" | sha256sum --check --status; }
verify "$previous" "$bin" || die 'the installed binary changed after confirmation'

if [[ "$kind" == openflux ]]; then
  running=$(systemctl list-units 'openflux-exit@*.service' --state=active,activating,reloading,deactivating --no-legend --plain)
  [[ -z "$running" ]] || die 'stop active OpenFlux profiles before updating'
  # The installer validates and replaces the negotiated unit together with
  # the binary and restores both if its transaction fails.
  if /bin/bash "$installer"; then exit 0; fi
  if verify "$previous" "$bin"; then exit 20; fi
  exit 2
fi

active=false
relay=false
mita_running=false
if [[ -n "$unit" ]] && systemctl is-active --quiet "$unit"; then active=true; fi
if [[ "$kind" == mieruClient ]] && systemctl is-active --quiet redsocks.service; then relay=true; fi
if [[ "$kind" == mita ]] && "$active"; then
  previous_state=$(timeout 5 "$bin" status) || die 'could not read the Mita proxy state'
  if grep -F '"RUNNING"' <<< "$previous_state" >/dev/null; then mita_running=true; fi
fi
work=$(mktemp -d)
trap 'rm -rf -- "$work"; rm -f -- "${bin}.vertaflux-new" "${registry}.vertaflux-new"' EXIT
curl -fsSL --retry 3 --connect-timeout 15 --max-time 120 "$asset" -o "$work/asset"
verify "$checksum" "$work/asset" || die 'release checksum mismatch'
candidate="$work/asset"
if [[ -n "$package" ]]; then
  [[ $(dpkg-deb -f "$candidate" Package) == "$package" &&
     $(dpkg-deb -f "$candidate" Version) == "$version" &&
     $(dpkg-deb -f "$candidate" Architecture) == amd64 ]] || die 'package metadata mismatch'
  dpkg-deb -x "$candidate" "$work/package"
  candidate="$work/package/usr/bin/$package"
fi
[[ -f "$candidate" && ! -L "$candidate" ]] || die 'release executable was not found'
chmod 0755 "$candidate"
if [[ "$kind" == wgcf ]]; then
  "$candidate" --help >/dev/null
  account=/etc/vertaflux/warp/wgcf-account.toml
  if [[ -s "$account" ]]; then
    timeout 25 "$candidate" --config "$account" generate --profile "$work/wgcf.conf" >/dev/null 2>&1 ||
      die 'candidate could not read the existing WARP account'
    [[ -s "$work/wgcf.conf" ]] || die 'candidate did not generate a WireGuard profile'
  fi
else
  timeout 10 "$candidate" version >/dev/null
fi

umask 077
mkdir -p /var/lib/vertaflux/component-backups
backup=$(mktemp -d "/var/lib/vertaflux/component-backups/$kind-XXXXXXXX")
cp -a -- "$bin" "$backup/binary"
binary_sha=$(sha256sum "$candidate")
binary_sha=${binary_sha%% *}
if [[ -f "$registry" ]]; then
  cp -a -- "$registry" "$backup/components.json"
  jq --arg id "$component" --arg version "$version" --arg sha "$binary_sha" --arg file "$bin" \
    '.components[$id] |= (.installed = true | .version = $version | .path = $file |
      .binarySha256 = $sha | .releaseVerified = true)' "$registry" > "$work/components.json"
fi

wait_for_listener() {
  local service=$1 pid sockets
  for _ in {1..15}; do
    if systemctl is-active --quiet "$service"; then
      pid=$(systemctl show "$service" -p MainPID --value) || return 1
      sockets=$(ss -H -lntup) || return 1
      if [[ "$pid" =~ ^[1-9][0-9]*$ ]] && grep -F "pid=$pid," <<< "$sockets" >/dev/null; then return; fi
    fi
    sleep 1
  done
  return 1
}

restart_managed() {
  if "$active"; then
    systemctl restart "$unit" || return 1
    if [[ "$kind" == mita ]]; then
      local state ready=false
      for _ in {1..15}; do
        if state=$(timeout 2 "$bin" status 2>/dev/null); then
          ready=true
          break
        fi
        sleep 1
      done
      "$ready" || return 1
      if "$mita_running"; then
        if ! grep -F '"RUNNING"' <<< "$state" >/dev/null; then timeout 8 "$bin" start || return 1; fi
      else
        if grep -F '"RUNNING"' <<< "$state" >/dev/null; then timeout 8 "$bin" stop || return 1; fi
        return 0
      fi
    fi
    wait_for_listener "$unit" || return 1
    if "$relay"; then wait_for_listener redsocks.service || return 1; fi
  fi
}

restore() {
  cp -a -- "$backup/binary" "${bin}.vertaflux-new" && mv -f -- "${bin}.vertaflux-new" "$bin" || return 1
  local metadata_ok=true
  if [[ -f "$backup/components.json" ]]; then
    cp -a -- "$backup/components.json" "${registry}.vertaflux-new" &&
      mv -f -- "${registry}.vertaflux-new" "$registry" || metadata_ok=false
  fi
  if "$active"; then systemctl reset-failed "$unit" >/dev/null 2>&1 || true; fi
  restart_managed && "$metadata_ok"
}

cp -- "$candidate" "${bin}.vertaflux-new"
cp --attributes-only --preserve=mode,ownership,xattr -- "$bin" "${bin}.vertaflux-new"
mv -f -- "${bin}.vertaflux-new" "$bin"
if restart_managed && { [[ ! -f "$backup/components.json" ]] ||
    { install -m 0644 "$work/components.json" "${registry}.vertaflux-new" &&
      mv -f -- "${registry}.vertaflux-new" "$registry"; }; }; then
  printf '[COMPONENT UPDATE] %s updated to %s\n' "$kind" "$version"
  exit 0
fi
if restore; then
  printf '[COMPONENT UPDATE] Rollback complete for %s\n' "$kind" >&2
  exit 20
fi
printf '[COMPONENT UPDATE] Recovery failed. Backup at %s\n' "$backup" >&2
exit 2
