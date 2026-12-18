#!/usr/bin/env bash
# Sourced with the panel and VPN services installed on a disposable Debian guest.
(
  set -euo pipefail
  [[ ${VERTAFLUX_DISPOSABLE_GUEST:-} == 1 && $EUID == 0 && $(ps -p 1 -o comm=) == systemd ]]
  stage="$work/xray-rollback"
  bin=/usr/local/bin/xray
  live_config=/etc/xray/config.json
  public=/etc/xray/reality-public.json
  registry=/etc/vertaflux/components.json
  dropin=/run/systemd/system/xray.service.d/vertaflux-canary.conf
  mkdir "$stage"
  [[ ! -e "$dropin" ]]
  cp -p "$bin" "$stage/client"
  cp -a "$live_config" "$stage/original.json"
  allow_previous=$(mktemp /run/vertaflux-xray-canary.XXXXXX)
  cleanup() {
    local status=$?
    if (( status )); then
      cat "$stage/client.log" 2>/dev/null || true
      journalctl -u vertaflux-panel-update.service -n 25 --no-pager || true
      journalctl -u xray -n 25 --no-pager || true
    fi
    rm -f -- "$allow_previous" "$dropin"
    systemctl daemon-reload || true
    if [[ -n ${client_pid:-} ]]; then kill "$client_pid" 2>/dev/null || true; fi
    if [[ -n ${origin_pid:-} ]]; then kill "$origin_pid" 2>/dev/null || true; fi
  }
  trap cleanup EXIT

  previous=v26.10.31
  curl -fsSL --retry 3 --max-time 120 \
    "https://github.com/XTLS/Xray-core/releases/download/$previous/Xray-linux-64.zip" -o "$stage/previous.zip"
  printf '%s  %s\n' e4bd9119f50ae7c41658b1abd0679ae06f98bd864a2907ff33f2f2cf7081b214 \
    "$stage/previous.zip" | sha256sum -c -
  unzip -q "$stage/previous.zip" xray -d "$stage"
  version=$(jq -er '.components[] | select(.name == "xray-core").version' "$root/supply-chain/components.json")
  # A synthetic ref with the same shape as the GitHub catalog response.
  printf -v catalog_commit '%040d' 1
  jq --arg commit "$catalog_commit" '{$commit, components}' "$root/supply-chain/components.json" > "$stage/catalog.json"
  cat > "$stage/catalog-hook.cjs" <<'NODE'
const catalog = require('./catalog.json');
require('/opt/panel-naive-mieru/server/updateInventory.js').fetchCatalog = async () => catalog;
NODE
  NODE_OPTIONS="--require=$stage/catalog-hook.cjs" pm2 restart panel-naive-mieru --update-env >/dev/null
  user_id=$(sqlite3 "$db" "SELECT id FROM users WHERE username = 'fixture-a'")
  uuid=$(sqlite3 "$db" "SELECT vless_uuid FROM users WHERE username = 'fixture-a'")
  identities "$db" > "$stage/identities"
  login
  curl -fsS -b "$work/cookies" "$api/api/users/$user_id/sub-link" | jq -er .link > "$stage/link"
  unit_identity caddy-naive mita hysteria-server pm2-root > "$stage/other-services"
  pm2 pid panel-naive-mieru > "$stage/panel-pid"

  fixture_path=/xhttp_rollback_canary
  node - "$root/panel/server/xrayConfig.js" "$stage" "$live_config" "$domain" "$uuid" "$fixture_path" <<'NODE'
const fs = require('node:fs');
const [adapter, stage, serverConfig, host, id, path] = process.argv.slice(2);
const { buildXhttpInbound } = require(adapter);
const config = JSON.parse(fs.readFileSync(serverConfig, 'utf8'));
config.inbounds.push(buildXhttpInbound({ host, path, port: 19146 }, [{ id, email: 'fixture-a' }]));
config.outbounds.find(item => item.tag === 'direct').settings = {
  finalRules: [{ action: 'allow', network: 'tcp', port: '19147', ip: ['127.0.0.1/32'] }],
};
fs.writeFileSync(stage + '/server.json', JSON.stringify(config));
fs.writeFileSync(stage + '/client.json', JSON.stringify({
  inbounds: [{ listen: '127.0.0.1', port: 19148, protocol: 'socks' }],
  outbounds: [{ protocol: 'vless', settings: {
    vnext: [{ address: '127.0.0.1', port: 19146, users: [{ id, encryption: 'none' }] }],
  }, streamSettings: { network: 'xhttp', xhttpSettings: { host, path, mode: 'auto' } } }],
}));
NODE
  echo xray-rollback-ok > "$stage/result.txt"
  python3 -m http.server 19147 --bind 127.0.0.1 --directory "$stage" > "$stage/origin.log" 2>&1 &
  origin_pid=$!
  "$stage/client" run -config "$stage/client.json" > "$stage/client.log" 2>&1 &
  client_pid=$!
  check_vless() {
    local body
    for _ in {1..15}; do
      if body=$(curl -fsS --noproxy '' --max-time 3 --socks5-hostname 127.0.0.1:19148 \
        http://127.0.0.1:19147/result.txt 2>"$stage/connect.log") && [[ "$body" == xray-rollback-ok ]]; then
        return 0
      fi
      sleep 0.25
    done
    cat "$stage/connect.log" >&2
    echo 'VLESS XHTTP fixture did not transfer data' >&2
    return 1
  }

  systemctl stop xray
  install -m 0755 "$stage/xray" "$bin"
  install -o root -g xray -m 0640 "$stage/server.json" "$live_config"
  jq --arg version "$previous" '.version = $version' "$public" > "$stage/public.json"
  install -o root -g xray -m 0640 "$stage/public.json" "$public"
  jq --arg version "$previous" '.components.vless.version = $version' "$registry" > "$stage/registry.json"
  install -m 0644 "$stage/registry.json" "$registry"
  sha256sum "$bin" > "$allow_previous"
  chmod 0644 "$allow_previous"
  sha256sum "$live_config" "$public" "$registry" > "$stage/previous.sha256"
  mkdir -p "$(dirname "$dropin")"
  printf '[Service]\nExecStartPre=/usr/bin/sha256sum --check --status %s\n' "$allow_previous" > "$dropin"
  systemctl daemon-reload
  systemctl start xray
  check_vless

  web_update() {
    local expected="$1" job result status
    if ! result=$(jq -nc --arg commit "$catalog_commit" --arg password "$admin_password" '{$commit,$password}' |
      curl --fail-with-body -sS -b "$work/cookies" -H "X-CSRF-Token: $csrf" -H 'Content-Type: application/json' --data @- \
        "$api/api/updates/xray"); then
      jq -c '{error,code}' <<< "$result" >&2 || true
      return 1
    fi
    job=$(jq -er 'select(.job.kind == "xray").job.id' <<< "$result")
    for _ in {1..120}; do
      result=$(curl -fsS -b "$work/cookies" "$api/api/updates/panel")
      status=$(jq -er --arg job "$job" 'select(.job.id == $job).job.status' <<< "$result")
      case "$status" in
        starting|running) sleep 1 ;;
        *) [[ "$status" == "$expected" ]] || { echo "Xray job returned $status instead of $expected" >&2; return 1; }; return ;;
      esac
    done
    echo 'The Xray update did not report a terminal result' >&2
    return 1
  }
  code=$(jq -nc --arg commit "$catalog_commit" --arg password "$admin_password" '{$commit,$password}' |
    curl -sS -b "$work/cookies" -H 'Content-Type: application/json' --data @- -o /dev/null -w '%{http_code}' \
      "$api/api/updates/xray")
  [[ "$code" == 403 ]]
  xray_before=$(systemctl show xray -p MainPID --value)
  web_update rolledBack
  [[ $(systemctl show xray -p MainPID --value) != "$xray_before" ]]
  sha256sum --quiet -c "$allow_previous"
  sha256sum --quiet -c "$stage/previous.sha256"
  check_vless
  identities "$db" | cmp - "$stage/identities"
  curl -fsS -b "$work/cookies" "$api/api/users/$user_id/sub-link" | jq -er .link | cmp - "$stage/link"
  unit_identity caddy-naive mita hysteria-server pm2-root | cmp - "$stage/other-services"
  pm2 pid panel-naive-mieru | cmp - "$stage/panel-pid"
  echo "Xray rollback to $previous restored VLESS XHTTP and preserved REALITY metadata"

  rm -f -- "$dropin"
  systemctl daemon-reload
  web_update succeeded
  cmp "$bin" "$stage/client"
  cmp "$live_config" "$stage/server.json"
  jq -e --arg version "$version" --slurpfile previous "$stage/public.json" \
    '. == ($previous[0] | .version = $version)' "$public" >/dev/null
  jq -e --arg version "$version" --slurpfile previous "$stage/registry.json" \
    '. == ($previous[0] | .components.vless.version = $version)' "$registry" >/dev/null
  check_vless
  identities "$db" | cmp - "$stage/identities"
  curl -fsS -b "$work/cookies" "$api/api/users/$user_id/sub-link" | jq -er .link | cmp - "$stage/link"
  unit_identity caddy-naive mita hysteria-server pm2-root | cmp - "$stage/other-services"
  pm2 pid panel-naive-mieru | cmp - "$stage/panel-pid"
  echo "Xray $version passed VLESS XHTTP after update with original UUIDs and subscription link"
  NODE_OPTIONS='' pm2 restart panel-naive-mieru --update-env >/dev/null
  login
  cp -a "$stage/original.json" "$live_config"
  systemctl restart xray
)
