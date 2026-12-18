#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
INSTALLER="$SCRIPT_DIR/install_xray.sh"
read_pin() { sed -nE "s/^$1=\"([^\"]+)\"/\1/p" "$INSTALLER" | head -n1; }
VERSION=$(read_pin XRAY_VERSION)
ASSET=$(read_pin XRAY_ASSET)
SHA256=$(read_pin XRAY_SHA256)
BIN=/usr/local/bin/xray
CONFIG=/etc/xray/config.json
PUBLIC=/etc/xray/reality-public.json
REGISTRY=/etc/vertaflux/components.json

die() { echo "[XRAY UPDATE] ERROR: $*" >&2; exit 1; }
[[ $EUID -eq 0 ]] || die 'run as root'
managed=false
if [[ $# != 0 ]]; then
  [[ $# == 4 && $1 == --catalog && $2 =~ ^v[0-9]{1,8}\.[0-9]{1,8}\.[0-9]{1,8}$ &&
     $3 =~ ^[a-f0-9]{64}$ && $4 =~ ^[0-9]{1,8}\.[0-9]{1,8}\.[0-9]{1,8}$ ]] || die 'invalid catalog target'
  managed=true
  VERSION="$2"
  SHA256="$3"
  expected_installed="$4"
  ASSET=Xray-linux-64.zip
  [[ $(uname -m) == x86_64 ]] || die 'the catalog Xray build requires amd64'
fi
if [[ "${VERTAFLUX_MAINTENANCE_LOCKED:-0}" != 1 ]]; then
  export VERTAFLUX_MAINTENANCE_LOCKED=1
  exec flock -n -E 75 --close /run/lock/vertaflux-maintenance.lock /bin/bash "${BASH_SOURCE[0]}" "$@"
fi
[[ -x "$BIN" && -f "$CONFIG" ]] || die 'installed Xray and config are required'
for command in curl unzip sha256sum jq systemctl; do command -v "$command" >/dev/null || die "missing $command"; done

read_version() {
  "$1" version 2>/dev/null | sed -nE '1s/^Xray[[:space:]]+v?([0-9]+\.[0-9]+\.[0-9]+)[[:space:]].*/\1/p'
}
installed=$(read_version "$BIN") || die 'could not read the installed version'
if $managed; then
  [[ "$installed" == "$expected_installed" && "$installed" != "${VERSION#v}" &&
     $(printf '%s\n' "$installed" "${VERSION#v}" | sort -V | tail -n 1) == "${VERSION#v}" ]] ||
    die 'the installed version changed or the target is no longer an upgrade'
fi
if [[ "$installed" == "${VERSION#v}" ]]; then
  echo "[XRAY UPDATE] Xray $VERSION is already installed"
  exit 0
fi

WORK=$(mktemp -d)
trap 'rm -rf "$WORK"; rm -f "${BIN}.new"' EXIT
mkdir -p "$WORK/unpacked" /etc/xray/backups
URL="https://github.com/XTLS/Xray-core/releases/download/${VERSION}/${ASSET}"
curl -fL --retry 3 --connect-timeout 15 --max-time 120 "$URL" -o "$WORK/$ASSET"
printf '%s  %s\n' "$SHA256" "$WORK/$ASSET" | sha256sum -c --status - \
  || die 'SHA-256 mismatch; running installation was not changed'
unzip -q "$WORK/$ASSET" xray -d "$WORK/unpacked"
CANDIDATE="$WORK/unpacked/xray"
chmod 755 "$CANDIDATE"
[[ "$(read_version "$CANDIDATE")" == "${VERSION#v}" ]] \
  || die 'candidate version mismatch'
"$CANDIDATE" run -test -config "$CONFIG" >/dev/null \
  || die 'current production config is incompatible with the candidate'

BACKUP=$(mktemp -d "/etc/xray/backups/binary-$(date -u +%Y%m%dT%H%M%SZ).XXXXXX")
cp -a "$BIN" "$BACKUP/xray"
[[ ! -f "$PUBLIC" ]] || cp -a "$PUBLIC" "$BACKUP/reality-public.json"
[[ ! -f "$REGISTRY" ]] || cp -a "$REGISTRY" "$BACKUP/components.json"
if [[ -f "$PUBLIC" ]]; then
  jq --arg version "$VERSION" '.version = $version' "$PUBLIC" > "$WORK/reality-public.json"
fi
if [[ -f "$REGISTRY" ]]; then
  jq --arg version "$VERSION" '.components.vless.version = $version' "$REGISTRY" > "$WORK/components.json"
fi

rollback() {
  install -m 0755 "$BACKUP/xray" "${BIN}.new" && mv "${BIN}.new" "$BIN" || return 1
  local metadata_ok=true
  if [[ -f "$BACKUP/reality-public.json" ]]; then cp -a "$BACKUP/reality-public.json" "$PUBLIC" || metadata_ok=false; fi
  if [[ -f "$BACKUP/components.json" ]]; then cp -a "$BACKUP/components.json" "$REGISTRY" || metadata_ok=false; fi
  systemctl reset-failed xray >/dev/null 2>&1 || true
  restart_xray && "$metadata_ok"
}

restart_xray() {
  systemctl restart xray || return 1
  sleep 3
  systemctl is-active --quiet xray
}

fail_and_restore() {
  local reason="$1"
  if ! rollback; then
    echo "[XRAY UPDATE] ERROR: recovery failed; backup: $BACKUP" >&2
    exit 2
  fi
  echo "[XRAY UPDATE] ERROR: $reason; previous binary restored" >&2
  if $managed; then exit 20; fi
  exit 1
}

install -m 0755 "$CANDIDATE" "${BIN}.new"
mv "${BIN}.new" "$BIN"
if ! restart_xray; then
  fail_and_restore 'candidate failed to start'
fi

if ! { [[ ! -f "$WORK/reality-public.json" ]] || install -o root -g xray -m 0640 "$WORK/reality-public.json" "$PUBLIC"; } ||
   ! { [[ ! -f "$WORK/components.json" ]] || install -m 0644 "$WORK/components.json" "$REGISTRY"; }; then
  fail_and_restore 'metadata update failed'
fi

echo "[XRAY UPDATE] Updated to $VERSION without changing config, REALITY keys or user UUIDs"
