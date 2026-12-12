#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MANIFEST="$ROOT/supply-chain/components.json"
REPORT_DIR="${GO_VULN_AUDIT_DIR:-$ROOT/dist/go-vulnerability-audit}"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

command -v jq >/dev/null || { echo 'jq is required' >&2; exit 2; }
command -v govulncheck >/dev/null || { echo 'govulncheck is required' >&2; exit 2; }
mkdir -p "$REPORT_DIR"

audit_binary() {
  local component=$1 version=$2 arch=$3 url=$4 expected=$5
  local component_dir="$WORK/$component/$arch" archive binary goarch
  archive="$component_dir/artifact"
  mkdir -p "$component_dir/unpacked" || return 2

  echo "Downloading $component $version ($arch)"
  curl --fail --location --retry 3 --connect-timeout 15 --max-time 180 \
    --output "$archive" "$url" || return 2
  printf '%s  %s\n' "$expected" "$archive" | sha256sum --check - || return 2

  case "$component" in
    caddy-forwardproxy-naive)
      tar -xJf "$archive" -C "$component_dir/unpacked" || return 2
      binary="$(find "$component_dir/unpacked" -maxdepth 3 -type f \
        \( -name caddy -o -name caddy-naive -o -name caddy-forwardproxy-naive \) -print -quit)"
      ;;
    mita)
      dpkg-deb -x "$archive" "$component_dir/unpacked" || return 2
      binary="$(find "$component_dir/unpacked" -type f -name mita -print -quit)"
      ;;
    mieru-client)
      dpkg-deb -x "$archive" "$component_dir/unpacked" || return 2
      binary="$(find "$component_dir/unpacked" -type f -name mieru -print -quit)"
      ;;
    xray-core)
      unzip -q "$archive" -d "$component_dir/unpacked" || return 2
      binary="$(find "$component_dir/unpacked" -maxdepth 2 -type f -iname xray -print -quit)"
      ;;
    hysteria2|wgcf|openflux)
      binary="$archive"
      ;;
    *)
      echo "no extraction rule for $component" >&2
      return 2
      ;;
  esac

  [[ -n "${binary:-}" && -f "$binary" ]] || {
    echo "auditable binary not found for $component" >&2
    return 2
  }
  go version -m "$binary" > "$component_dir/build-info" || return 2
  cat "$component_dir/build-info"
  case "$arch" in
    linux-amd64|linux-arm64) goarch="${arch#linux-}" ;;
    linux-armv7)
      goarch=arm
      grep -Eq '^[[:space:]]+build[[:space:]]+GOARM=7(,.*)?$' "$component_dir/build-info" || return 2
      ;;
    *) return 2 ;;
  esac
  grep -Eq '^[[:space:]]+build[[:space:]]+GOOS=linux$' "$component_dir/build-info" || return 2
  grep -Eq "^[[:space:]]+build[[:space:]]+GOARCH=$goarch$" "$component_dir/build-info" || return 2
  govulncheck -mode binary "$binary"
}

failed=0
records=$(jq -er '.components[] | .name as $name | .version as $version |
  .artifacts[] | [$name, $version, .arch, .url, .sha256] | @tsv' "$MANIFEST")
while IFS=$'\t' read -r component version arch url expected; do
  report="$REPORT_DIR/${component}-${version//\//_}-$arch.txt"
  printf 'component: %s\nversion: %s\narch: %s\nartifact_sha256: %s\n\n' \
    "$component" "$version" "$arch" "$expected" > "$report"
  echo "Auditing $component $version ($arch)"
  result=0
  audit_binary "$component" "$version" "$arch" "$url" "$expected" >> "$report" 2>&1 || result=$?
  case "$result" in
    0) status=clean ;;
    3) status=findings ;;
    *) status=error ;;
  esac
  printf '\nscan_status: %s\n' "$status" >> "$report"
  if (( result == 0 )); then
    tail -n 8 "$report"
  else
    cat "$report" >&2
    failed=1
  fi
done <<< "$records"

if (( failed != 0 )); then
  echo 'One or more pinned Go binaries have findings or could not be scanned.' >&2
  exit 1
fi
echo 'All pinned Go artifacts passed govulncheck.'
