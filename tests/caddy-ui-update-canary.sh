#!/usr/bin/env bash
# Sourced after the Caddy CLI canary on a disposable Debian guest.
(
  set -Eeuo pipefail
  [[ ${VERTAFLUX_DISPOSABLE_GUEST:-} == 1 && $EUID == 0 && $(ps -p 1 -o comm=) == systemd ]]
  stage="$work/caddy-ui-update"
  bin=/usr/local/bin/caddy-naive
  caddyfile=/etc/caddy-naive/Caddyfile
  registry=/etc/vertaflux/components.json
  dropin=/run/systemd/system/caddy-naive.service.d/vertaflux-caddy-ui-canary.conf
  fixture_ip=198.51.100.70
  subscription_host=sub.vertaflux.test
  cert=/usr/local/share/ca-certificates/vertaflux-canary.crt
  key=/etc/caddy-naive/vertaflux-caddy-ui-canary.key
  [[ ! -e "$dropin" && ! -e "$key" ]]
  mkdir "$stage"
  cp -a "$caddyfile" "$stage/original.Caddyfile"
  allow_previous=$(mktemp /run/vertaflux-caddy-ui-canary.XXXXXX)
  cleanup() {
    local status=$?
    if (( status )); then
      journalctl -u vertaflux-panel-update.service -u caddy-naive -n 40 --no-pager || true
    fi
    rm -f -- "$allow_previous" "$dropin"
    systemctl daemon-reload || true
    if [[ -n ${origin_pid:-} ]]; then kill "$origin_pid" 2>/dev/null || true; fi
    ip addr del "$fixture_ip/32" dev lo 2>/dev/null || true
  }
  trap cleanup EXIT
  trap 'printf "Caddy UI canary failed at line %s\n" "$LINENO" >&2' ERR

  pin=$(jq -ec '.components[] | select(.name == "caddy-forwardproxy-naive")' "$root/supply-chain/components.json")
  previous=$(jq -er '.knownBinaries[] | select(.version == "v2.11.7-naive").binarySha256' <<< "$pin")
  next=$(jq -er '.artifacts[] | select(.arch == "linux-amd64").binarySha256' <<< "$pin")
  version=$(jq -er .version <<< "$pin")
  previous_bin=$(find "$work/caddy-rollback/previous" -type f \( -name caddy -o -name caddy-forwardproxy-naive -o -name caddy-naive \) -print -quit)
  printf '%s  %s\n' "$previous" "$previous_bin" | sha256sum --check
  printf '%s  %s\n' "$next" "$bin" | sha256sum --check
  port=$(jq -er .naivePort "$config")
  install -o root -g caddy -m 0640 "$work/tls.key" "$key"
  cat > "$stage/Caddyfile" <<EOF
{
  admin off
  auto_https off
  order forward_proxy first
}
:$port, $domain:$port {
  bind 127.0.0.1
  tls $cert $key
  forward_proxy {
    basic_auth canary fixture-caddy-password
  }
}
$subscription_host:$port {
  bind 127.0.0.1
  tls $cert $key
  reverse_proxy 127.0.0.1:3000
}
EOF
  systemctl stop caddy-naive
  install -o root -g caddy -m 0640 "$stage/Caddyfile" "$caddyfile"
  install -o root -g caddy -m 0755 "$previous_bin" "$bin"
  setcap 'cap_net_bind_service=+ep' "$bin"
  jq --arg version "v2.11.7-naive" --arg digest "$previous" '.components.caddyNaive |=
    (.version = $version | .binarySha256 = $digest | .releaseVerified = true)' "$registry" > "$stage/components.json"
  install -m 0644 "$stage/components.json" "$registry"
  sha256sum "$bin" > "$allow_previous"
  chmod 0644 "$allow_previous"
  mkdir -p "$(dirname "$dropin")"
  printf '[Service]\nExecStartPre=/usr/bin/sha256sum --check --status %s\n' "$allow_previous" > "$dropin"
  systemctl daemon-reload
  systemctl start caddy-naive
  sha256sum "$caddyfile" "$config" > "$stage/config.sha256"

  printf -v catalog_commit '%040d' 1
  jq --arg commit "$catalog_commit" --arg panelVersion "$(cat "$root/VERSION")" \
    '{$commit, $panelVersion, components}' "$root/supply-chain/components.json" > "$stage/catalog.json"
  cat > "$stage/catalog-hook.cjs" <<'NODE'
const catalog = require('./catalog.json');
const inventory = require('/opt/panel-naive-mieru/server/updateInventory.js');
const createInventory = inventory.createUpdateInventory;
const fetchCatalog = async () => catalog;
inventory.fetchCatalog = fetchCatalog;
inventory.createUpdateInventory = () => createInventory({ loadCatalog: fetchCatalog });
// Access-policy and accounting tests ran before this fixture. Prevent their
// expired synthetic users from triggering a config rewrite during this test.
require('/opt/panel-naive-mieru/node_modules/node-cron').schedule = () => {};
NODE
  NODE_OPTIONS="--require=$stage/catalog-hook.cjs" pm2 restart panel-naive-mieru --update-env >/dev/null
  login
  user_id=$(sqlite3 "$db" "SELECT id FROM users WHERE username = 'fixture-a'")
  token=$(sqlite3 "$db" "SELECT sub_token FROM users WHERE username = 'fixture-a'")
  link_endpoint="$api/api/users/$user_id/sub-link"
  identities "$db" > "$stage/identities"
  curl -fsS -b "$work/cookies" "$link_endpoint" | jq -er .link > "$stage/link"
  unit_identity mita hysteria-server xray pm2-root > "$stage/other-services"
  pm2 pid panel-naive-mieru > "$stage/panel-pid"
  ip addr add "$fixture_ip/32" dev lo
  echo caddy-ui-update-ok > "$stage/result.txt"
  python3 -m http.server 19149 --bind "$fixture_ip" --directory "$stage" > "$stage/origin.log" 2>&1 &
  origin_pid=$!
  check_connect() {
    local body
    for _ in {1..10}; do
      if body=$(curl -fsS --noproxy '' --max-time 3 --proxytunnel --proxy "https://$domain:$port" \
        --resolve "$domain:$port:127.0.0.1" --proxy-cacert "$cert" --proxy-user canary:fixture-caddy-password \
        "http://$fixture_ip:19149/result.txt" 2>"$stage/connect.log") && [[ "$body" == caddy-ui-update-ok ]]; then
        return 0
      fi
      sleep 0.25
    done
    cat "$stage/connect.log" >&2
    return 1
  }
  check_state() {
    check_connect
    sha256sum --check "$stage/config.sha256"
    identities "$db" | cmp - "$stage/identities"
    curl -fsS -b "$work/cookies" "$link_endpoint" | jq -er .link | cmp - "$stage/link"
    curl -fsS --max-time 5 --noproxy '*' --cacert "$cert" --resolve "$subscription_host:$port:127.0.0.1" \
      "https://$subscription_host:$port/sub/$token?client=karing" | jq -e 'any(.outbounds[]; .type == "naive")' >/dev/null
    unit_identity mita hysteria-server xray pm2-root | cmp - "$stage/other-services"
    pm2 pid panel-naive-mieru | cmp - "$stage/panel-pid"
  }
  web_update() {
    local expected="$1" job result status
    if ! result=$(jq -nc --arg commit "$catalog_commit" --arg password "$admin_password" '{$commit,$password}' |
      curl --fail-with-body -sS -b "$work/cookies" -H "X-CSRF-Token: $csrf" -H 'Content-Type: application/json' --data @- \
        "$api/api/updates/caddy"); then
      jq -c '{error,code}' <<< "$result" >&2 || true
      return 1
    fi
    job=$(jq -er 'select(.job.kind == "caddy").job.id' <<< "$result")
    for _ in {1..150}; do
      result=$(curl -fsS -b "$work/cookies" "$api/api/updates/panel")
      status=$(jq -er --arg job "$job" 'select(.job.id == $job).job.status' <<< "$result")
      case "$status" in
        starting|running) sleep 1 ;;
        *) [[ "$status" == "$expected" ]] || { echo "Caddy job returned $status instead of $expected" >&2; return 1; }; return ;;
      esac
    done
    echo 'The Caddy update did not report a terminal result' >&2
    return 1
  }
  check_state
  echo 'Previous Caddy build serves authenticated CONNECT and HTTPS subscriptions'
  curl -fsS -b "$work/cookies" "$api/api/updates" | jq -ec '.components[] | select(.id == "caddyNaive")' > "$stage/offer.json"
  jq -e '.available.managed and .status == "updateAvailable" and .installed.version == "v2.11.7-naive"' \
    "$stage/offer.json" >/dev/null || { cat "$stage/offer.json" >&2; exit 1; }
  code=$(jq -nc --arg commit "$catalog_commit" '{ $commit, password: "wrong-canary-password" }' |
    curl -sS -b "$work/cookies" -H "X-CSRF-Token: $csrf" -H 'Content-Type: application/json' --data @- \
      -o /dev/null -w '%{http_code}' "$api/api/updates/caddy")
  [[ "$code" == 403 ]] || { echo "Expected HTTP 403 for wrong update password, got $code" >&2; exit 1; }
  before=$(systemctl show caddy-naive -p MainPID --value)
  web_update rolledBack
  [[ $(systemctl show caddy-naive -p MainPID --value) != "$before" ]]
  sha256sum --quiet --check "$allow_previous"
  cmp "$registry" "$stage/components.json"
  check_state
  echo 'Caddy UI rollback restored authenticated NaiveProxy CONNECT, subscriptions and the previous official executable'

  rm -f -- "$dropin"
  systemctl daemon-reload
  web_update succeeded
  printf '%s  %s\n' "$next" "$bin" | sha256sum --check
  jq -e --arg version "$version" --arg digest "$next" '.components.caddyNaive |
    .releaseVerified and .version == $version and .binarySha256 == $digest' "$registry" >/dev/null
  curl -fsS -b "$work/cookies" "$api/api/updates" | jq -e '.components[] | select(.id == "caddyNaive") |
    .status == "current"' >/dev/null
  check_state
  echo "Caddy $version passed NaiveProxy CONNECT after UI update; UUIDs, subscriptions and unrelated service identities match"

  cp -a "$stage/original.Caddyfile" "$caddyfile"
  rm -f -- "$key"
  systemctl restart caddy-naive
  NODE_OPTIONS='' pm2 restart panel-naive-mieru --update-env >/dev/null
  login
)
