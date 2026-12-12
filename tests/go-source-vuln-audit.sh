#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MANIFEST="$ROOT/supply-chain/components.json"
AUDIT_DIR="${GO_VULN_AUDIT_DIR:-$ROOT/dist/go-vulnerability-audit}"
REPORT_DIR="$AUDIT_DIR/source"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

for tool in git jq go govulncheck; do
  command -v "$tool" >/dev/null || { echo "$tool is required" >&2; exit 2; }
done
mkdir -p "$REPORT_DIR"
failed=0
declare -A scanned_commits=()

checkout_commit() {
  local dir=$1 repo=$2 sha=$3
  mkdir -p "$dir" &&
    git -C "$dir" init -q &&
    git -C "$dir" fetch -q --depth 1 "$repo.git" "$sha" &&
    git -C "$dir" checkout -q --detach FETCH_HEAD &&
    [[ "$(git -C "$dir" rev-parse HEAD)" == "$sha" ]]
}

prepare_caddy() (
  local checkout=$1 core_commit=$2 launcher=$3 binary_report=$4
  local core="$WORK/caddy-core" module version
  local -a requirements=()
  [[ "$core_commit" =~ ^[a-f0-9]{40}$ && -f "$binary_report" ]] || return 2
  # Match the release's xcaddy recipe: apply the two upstream patches and
  # import forwardproxy alongside the standard modules. Retain the versions
  # and build tags recorded in the verified official executable.
  checkout_commit "$core" https://github.com/caddyserver/caddy "$core_commit" || return 2
  git -C "$core" apply "$checkout/caddy-sing-quic-bbrv1.patch" "$checkout/caddy-read-idle-timeout.patch" || return 2
  mkdir -p "$launcher" || return 2
  cp "$core/cmd/caddy/main.go" "$launcher/main.go" || return 2
  printf 'package main\nimport _ "github.com/caddyserver/forwardproxy"\n' > "$launcher/forwardproxy.go"
  cd "$launcher" || return 2
  while read -r module version; do
    requirements+=("-require=$module@$version")
  done < <(awk '$1 == "dep" {print $2, $3}' "$binary_report")
  ((${#requirements[@]} > 0)) || return 2
  go mod init caddy &&
    go mod edit "${requirements[@]}" \
      "-replace=github.com/caddyserver/caddy/v2=$core" \
      "-replace=github.com/caddyserver/forwardproxy=$checkout"
)

scan_module() (
  cd "$1" || return 2
  export GOOS=linux GOARCH=amd64 CGO_ENABLED=0 GOWORK=off
  export GOFLAGS="$2" GOTOOLCHAIN="$3"
  [[ "$(go env GOVERSION)" == "$GOTOOLCHAIN" ]] || return 2
  govulncheck "$4"
)

records=$(jq -er '.components[] |
  [.name, .version, .source, .sourceRef, .sourceCommit, .sourceGo, (.caddyCoreCommit // "-")] | @tsv' "$MANIFEST")
while IFS=$'\t' read -r component version source ref commit toolchain core_commit; do
  [[ "$source" =~ ^https://github\.com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || {
    echo "unsafe source URL for $component" >&2; exit 2;
  }
  [[ "$ref" =~ ^[A-Za-z0-9._/-]+$ && "$commit" =~ ^[a-f0-9]{40}$ &&
     "$toolchain" =~ ^go[0-9]+\.[0-9]+\.[0-9]+$ ]] || {
    echo "unpinned source revision for $component" >&2; exit 2;
  }
  # Scan each source commit once even if multiple artifacts share it.
  key="$commit/$toolchain"
  [[ -z "${scanned_commits[$key]:-}" ]] || continue
  scanned_commits[$key]=1

  checkout="$WORK/$component"
  if ! checkout_commit "$checkout" "$source" "$commit"; then
    echo "could not verify source commit for $component" >&2
    failed=1
    continue
  fi
  flags=
  pattern=./...
  if [[ "$component" == caddy-forwardproxy-naive ]]; then
    binary_report="$AUDIT_DIR/${component}-${version//\//_}-linux-amd64.txt"
    launcher="$WORK/caddy-launcher"
    if ! GOTOOLCHAIN="$toolchain" prepare_caddy "$checkout" "$core_commit" "$launcher" "$binary_report"; then
      echo "could not restore the official Caddy build context" >&2
      failed=1
      continue
    fi
    modules=("$launcher/go.mod")
    tags=$(awk '$1 == "build" && $2 ~ /^-tags=/ {sub(/^-tags=/, "", $2); print $2; exit}' "$binary_report")
    flags="-mod=mod ${tags:+-tags=$tags}"
    pattern=.
  else
    mapfile -d '' modules < <(find "$checkout" -name go.mod -type f \
      -not -path '*/vendor/*' -not -path '*/testdata/*' -print0 | sort -z)
  fi
  ((${#modules[@]} > 0)) || { echo "no Go module found for $component@$ref" >&2; exit 2; }

  index=0
  for go_mod in "${modules[@]}"; do
    index=$((index + 1))
    module_dir="$(dirname "$go_mod")"
    module_path="$(awk '$1 == "module" {print $2; exit}' "$go_mod")"
    report="$REPORT_DIR/${component}-${index}.txt"
    {
      printf 'component: %s\nsource_ref: %s\nsource_commit: %s\nsource_go: %s\nmodule: %s\nmodule_count: %s\n\n' \
        "$component" "$ref" "$commit" "$toolchain" "$module_path" "${#modules[@]}"
      if [[ "$core_commit" != "-" ]]; then printf 'caddy_core_commit: %s\n\n' "$core_commit"; fi
    } > "$report"
    echo "Source-auditing $component@$ref module $module_path using $toolchain"
    result=0
    scan_module "$module_dir" "$flags" "$toolchain" "$pattern" >> "$report" 2>&1 || result=$?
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
  done
done <<< "$records"

if (( failed != 0 )); then
  echo 'One or more exact upstream source modules failed source-mode govulncheck.' >&2
  exit 1
fi
echo 'All exact upstream source modules passed source-mode govulncheck.'
