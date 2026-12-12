#!/usr/bin/env bash
# Sourced with the real Caddy, Mita, Xray and Hysteria2 active on a disposable VM.
(
  set -euo pipefail
  fake="$work/caddy-same-core"
  printf '#!/bin/sh\nprintf "v2.11.7 from a different build\\n"\n' > "$fake"
  chmod 0755 "$fake"
  check_decision() (
    export VERTAFLUX_UPDATE_LIBRARY_ONLY=1
    source "$1"
    CADDY_BIN="$2"
    DRY_RUN=true
    FORCE=false
    update_caddy_naive
    update_mieru
  )
  check_decision "$baseline/update.sh" /usr/local/bin/caddy-naive > "$work/old-caddy-decision"
  check_decision "$root/update.sh" /usr/local/bin/caddy-naive > "$work/new-caddy-decision"
  check_decision "$root/update.sh" "$fake" > "$work/unverified-caddy-decision"
  cat "$work/"{old,new,unverified}-caddy-decision
  grep -Fq 'Would update caddy-naive' "$work/old-caddy-decision"
  grep -Fq 'caddy-forwardproxy-naive already up-to-date' "$work/new-caddy-decision"
  grep -Fq 'Would update caddy-naive' "$work/unverified-caddy-decision"
  grep -Fq 'Would update mita' "$work/old-caddy-decision"
  grep -Fq 'Mieru already up-to-date' "$work/new-caddy-decision"
  echo 'Baseline could not identify the pinned Caddy from its core version; fixed updater accepts the pinned executable SHA-256 and rejects a different build with the same core'
  echo 'Baseline planned to reinstall pinned Mita because its CLI omits v; fixed updater accepts the matching binary and Debian package'

  # Feed real Caddy bytes from the verified installation into the updater and
  # simulate a failed activation. The rollback target is the fixture, never the active executable.
  archive="$work/caddy-fixture.tar.xz"
  tar -cJf "$archive" -C /usr/local/bin caddy-naive
  cp "$fake" "$work/caddy-before-replacement"
  if (
    export VERTAFLUX_UPDATE_LIBRARY_ONLY=1
    source "$root/update.sh"
    CADDY_BIN="$fake"
    CADDY_NAIVE_SHA256=$(sha256sum "$archive" | awk '{print $1}')
    fix_caddy_perms() { :; }
    wget() { cp "$archive" "${@: -2:1}"; }
    systemctl() {
      if [[ $1 == restart ]]; then
        if [[ ! -f "$work/caddy-restart-tried" ]]; then
          touch "$work/caddy-restart-tried"
          return 1
        fi
        touch "$work/caddy-rollback-restarted"
      fi
    }
    update_caddy_naive
  ) > "$work/caddy-fixture-rollback" 2>&1; then
    echo 'Caddy updater accepted a failed candidate activation' >&2
    exit 1
  fi
  grep -Fq 'Pinned Caddy did not start; previous executable restored' "$work/caddy-fixture-rollback" ||
    { cat "$work/caddy-fixture-rollback" >&2; exit 1; }
  test -f "$work/caddy-rollback-restarted"
  cmp "$fake" "$work/caddy-before-replacement"
  echo 'Caddy rollback restored the previous executable after the candidate failed activation'

  (
    export VERTAFLUX_UPDATE_LIBRARY_ONLY=1
    source "$baseline/update.sh"
    COMPONENT_REGISTRY="$work/components-before.json"
    write_component_registry
  )
  expected_hy2=$(jq -er '.components[] | select(.name == "hysteria2").version | ltrimstr("app/v")' \
    "$root/supply-chain/components.json")
  jq -e --arg hy2 "$expected_hy2" '.components.hysteria2.installed and
    ((.components.hysteria2.version | ltrimstr("v")) != $hy2)' "$work/components-before.json" >/dev/null
  units=(caddy-naive mita hysteria-server xray)
  binaries=(/usr/local/bin/caddy-naive /usr/bin/mita /usr/local/bin/hysteria /usr/local/bin/xray)
  for unit in "${units[@]}"; do systemctl is-active --quiet "$unit"; done
  unit_identity "${units[@]}" > "$work/components-before-units"
  sha256sum "${binaries[@]}" > "$work/components-before-sha"
  identities "$db" > "$work/components-expected-identities"
  # Earlier scenarios add and delete users. Compare links for the users present
  # immediately before this update, including the surviving original fixture.
  links() {
    while IFS='|' read -r id name uuid token; do
      curl -fsS -b "$work/cookies" "$api/api/users/$id/sub-link" |
        jq -er '.link'
    done < "$work/components-expected-identities"
  }
  login
  links > "$work/components-before-links"
  env -u PANEL_GITHUB_TOKEN -u GITHUB_TOKEN -u GH_TOKEN \
    GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0="url.file://$work/no-remote.insteadOf" \
    GIT_CONFIG_VALUE_0=https://github.com/arivano81/Panel-Naive-Mieru.git \
    bash "$root/update.sh" --panel-only -y > "$work/components-panel-update.log" ||
    { cat "$work/components-panel-update.log" >&2; exit 1; }
  cmp "$root/panel/server/index.js" "$panel/server/index.js" ||
    { cat "$work/components-panel-update.log" >&2; exit 1; }
  grep -Fq 'proxy processes, executables and configs unchanged' "$work/components-panel-update.log"
  unit_identity "${units[@]}" | cmp - "$work/components-before-units"
  sha256sum "${binaries[@]}" | cmp - "$work/components-before-sha"
  identities "$db" | cmp - "$work/components-expected-identities"
  expected_mita=$(jq -er '.components[] | select(.name == "mita").version' "$root/supply-chain/components.json")
  jq -e --arg mita "$expected_mita" --arg hy2 "$expected_hy2" '.components |
    .caddyNaive.releaseVerified and (.caddyNaive.version == "v2.11.7-naive2") and
    ((.mieru.version | ltrimstr("v")) == $mita) and
    (.vless.version | test("^v?26\\.11\\.9$")) and
    ((.hysteria2.version | ltrimstr("v")) == $hy2) and
    (.openflux.installed == false and .openflux.version == "")' /etc/vertaflux/components.json >/dev/null
  login
  links | cmp - "$work/components-before-links"
  grep -Fxq "$(cat "$work/after/fixture-a.link")" "$work/components-before-links"
  echo 'Panel-only update recorded actual binary versions and preserved VPN PIDs, hashes, UUIDs and subscription URLs'
)
