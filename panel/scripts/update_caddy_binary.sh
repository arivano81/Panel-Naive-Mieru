#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
PIN_SOURCE="$SCRIPT_DIR/../../install.sh"
[[ -f "$PIN_SOURCE" ]] || PIN_SOURCE="$SCRIPT_DIR/../install.sh"
read_pin() { sed -nE "s/^$1=\"([^\"]+)\"/\1/p" "$PIN_SOURCE" | head -n1; }
VERSION=$(read_pin CADDY_NAIVE_VERSION)
SHA256=$(read_pin CADDY_NAIVE_SHA256)
BINARY_SHA256=$(read_pin CADDY_NAIVE_BINARY_SHA256)
BASE_VERSION=${VERSION%%-naive*}
BIN=/usr/local/bin/caddy-naive
CONFIG=/etc/caddy-naive/Caddyfile
REGISTRY=/etc/vertaflux/components.json

die() { echo "[CADDY UPDATE] ERROR: $*" >&2; exit 1; }
[[ $EUID -eq 0 ]] || die 'run as root'
seamless=false
if [[ "${1:-}" == --seamless ]]; then
  seamless=true
  shift
fi
managed=false
if [[ $# != 0 ]]; then
  [[ $# == 5 && $1 == --catalog && $2 =~ ^v[0-9]{1,8}\.[0-9]{1,8}\.[0-9]{1,8}-naive([1-9][0-9]{0,7})?$ &&
     $3 =~ ^[a-f0-9]{64}$ && $4 =~ ^[a-f0-9]{64}$ && $5 =~ ^[a-f0-9]{64}$ ]] || die 'invalid catalog target'
  managed=true
  VERSION="$2"
  SHA256="$3"
  BINARY_SHA256="$4"
  expected_installed="$5"
  BASE_VERSION=${VERSION%%-naive*}
  [[ $(uname -m) == x86_64 ]] || die 'the catalog Caddy build requires amd64'
fi
if [[ "${VERTAFLUX_MAINTENANCE_LOCKED:-0}" != 1 ]]; then
  export VERTAFLUX_MAINTENANCE_LOCKED=1
  if $seamless; then set -- --seamless "$@"; fi
  exec flock -n -E 75 --close /run/lock/vertaflux-maintenance.lock /bin/bash "${BASH_SOURCE[0]}" "$@"
fi
[[ -x "$BIN" && -f "$CONFIG" ]] || die 'installed Caddy and Caddyfile are required'
for command in curl sha256sum tar jq systemctl setcap ss; do command -v "$command" >/dev/null || die "missing $command"; done
if $managed; then
  printf '%s  %s\n' "$expected_installed" "$BIN" | sha256sum -c --status - ||
    die 'the installed binary changed after confirmation'
fi

port=443
if [[ -f /etc/vertaflux/config.json ]]; then
  port=$(jq -er '.naivePort // 443' /etc/vertaflux/config.json) || die 'could not read the NaiveProxy port'
fi
[[ "$port" =~ ^[1-9][0-9]{0,4}$ && "$port" -le 65535 ]] || die 'invalid NaiveProxy port'

if printf '%s  %s\n' "$BINARY_SHA256" "$BIN" | sha256sum -c --status -; then
  echo "[CADDY UPDATE] Caddy $VERSION is already installed"
  exit 0
fi

WORK=$(mktemp -d)
trap 'rm -rf "$WORK"; rm -f "${BIN}.new" "${REGISTRY}.caddy-new"' EXIT
ARCHIVE="$WORK/caddy-forwardproxy-naive.tar.xz"
URL="https://github.com/klzgrad/forwardproxy/releases/download/${VERSION}/caddy-forwardproxy-naive.tar.xz"
curl -fL --retry 3 --connect-timeout 15 --max-time 120 "$URL" -o "$ARCHIVE"
printf '%s  %s\n' "$SHA256" "$ARCHIVE" | sha256sum -c --status - \
  || die 'SHA-256 mismatch; running installation was not changed'
tar -xJf "$ARCHIVE" -C "$WORK"
CANDIDATE=$(find "$WORK" -type f \( -name caddy -o -name caddy-naive -o -name caddy-forwardproxy-naive \) -print -quit)
[[ -n "$CANDIDATE" ]] || die 'candidate binary not found'
chmod 755 "$CANDIDATE"
printf '%s  %s\n' "$BINARY_SHA256" "$CANDIDATE" | sha256sum -c --status - \
  || die 'candidate executable SHA-256 mismatch'
[[ "$("$CANDIDATE" version 2>/dev/null | awk 'NR == 1 {print $1}')" == "$BASE_VERSION" ]] \
  || die 'candidate version mismatch'
"$CANDIDATE" list-modules | grep -Fx 'http.handlers.forward_proxy' >/dev/null \
  || die 'candidate has no forward_proxy module'
"$CANDIDATE" validate --config "$CONFIG" --adapter caddyfile >/dev/null \
  || die 'current production Caddyfile is incompatible with the candidate'

mkdir -p /etc/caddy-naive/backups
BACKUP=$(mktemp -d "/etc/caddy-naive/backups/binary-$(date -u +%Y%m%dT%H%M%SZ).XXXXXX")
cp -a "$BIN" "$BACKUP/caddy-naive"
[[ ! -f "$REGISTRY" ]] || cp -a "$REGISTRY" "$BACKUP/components.json"
if [[ -f "$REGISTRY" ]]; then
  jq --arg version "$VERSION" --arg core "$BASE_VERSION" --arg sha "$BINARY_SHA256" \
    '.components.caddyNaive |= (.version = $version | .binaryVersion = $core | .binarySha256 = $sha |
      .releaseVerified = true)' "$REGISTRY" > "$WORK/components.json"
fi

restart_caddy() {
  local pid listeners
  systemctl restart caddy-naive || return 1
  sleep 3
  systemctl is-active --quiet caddy-naive || return 1
  pid=$(systemctl show caddy-naive -p MainPID --value) || return 1
  [[ "$pid" =~ ^[1-9][0-9]*$ ]] || return 1
  listeners=$(ss -H -ltnp "sport = :$port") || return 1
  grep -F "pid=$pid," <<< "$listeners" >/dev/null || return 1
  if $seamless; then handover_primary_ready "$port"; fi
}

rollback() {
  install -o root -g caddy -m 0755 "$BACKUP/caddy-naive" "${BIN}.new" &&
    setcap 'cap_net_bind_service=+ep' "${BIN}.new" && mv "${BIN}.new" "$BIN" || return 1
  local metadata_ok=true
  if [[ -f "$BACKUP/components.json" ]]; then
    cp -a "$BACKUP/components.json" "${REGISTRY}.caddy-new" &&
      mv "${REGISTRY}.caddy-new" "$REGISTRY" || metadata_ok=false
  fi
  systemctl reset-failed caddy-naive >/dev/null 2>&1 || true
  restart_caddy && "$metadata_ok"
}

fail_and_restore() {
  local reason="$1"
  if ! rollback; then
    echo "[CADDY UPDATE] ERROR: recovery failed; backup: $BACKUP" >&2
    return 2
  fi
  echo "[CADDY UPDATE] ERROR: $reason; previous binary restored" >&2
  if $managed || $seamless; then return 20; fi
  return 1
}

replace_binary() {
  install -o root -g caddy -m 0755 "$CANDIDATE" "${BIN}.new" &&
    setcap 'cap_net_bind_service=+ep' "${BIN}.new" && mv "${BIN}.new" "$BIN" || return 1
  if ! restart_caddy; then
    fail_and_restore 'candidate failed to start or listen on the configured port'
    return $?
  fi
  if [[ -f "$WORK/components.json" ]] &&
     ! { install -m 0644 "$WORK/components.json" "${REGISTRY}.caddy-new" && mv "${REGISTRY}.caddy-new" "$REGISTRY"; }; then
    fail_and_restore 'metadata update failed'
    return $?
  fi
}

if $seamless; then
  # The root updater holds the general maintenance lock through both handovers.
  # shellcheck source=caddy_handover.sh
  source "$SCRIPT_DIR/caddy_handover.sh"
  caddy_with_handover "$port" "$BIN" 90 replace_binary
else
  replace_binary
fi

echo "[CADDY UPDATE] Updated to $VERSION without changing the Caddyfile"
