#!/usr/bin/env bash
set -euo pipefail
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
package_mode=false
if [[ "${1:-}" == --systemd ]]; then
  [[ $EUID == 0 && "$(ps -p 1 -o comm=)" == systemd ]] || exit 1
  # Package changes belong only on the disposable guest.
  [[ "${VERTAFLUX_DISPOSABLE_GUEST:-}" == 1 && ! -e /etc/mita ]] || exit 1
  package_mode=true
fi
work=$(mktemp -d)
mita_pid=""
client_pid=""
http_pid=""
cleanup() {
  local result=$? pid
  if $package_mode; then
    if (( result != 0 )); then journalctl -u mita -u mieru -n 35 --no-pager >&2 || true; fi
    systemctl stop mieru 2>/dev/null || true
    systemctl stop mita 2>/dev/null || true
    mita_pid=""
  fi
  for pid in "$mita_pid" "$client_pid" "$http_pid"; do
    if [[ -n "$pid" ]]; then kill "$pid" 2>/dev/null || true; fi
  done
  wait || true
  rm -rf -- "$work"
}
trap cleanup EXIT

fetch() {
  local package=$1 version=$2 sha=$3
  local name="${package}_${version}_amd64.deb"
  curl -fsSL --retry 3 --max-time 90 \
    "https://github.com/enfein/mieru/releases/download/v${version}/$name" -o "$work/$name"
  printf '%s  %s\n' "$sha" "$work/$name" | sha256sum -c -
  dpkg-deb -x "$work/$name" "$work/$package-$version"
}
fetch mita 3.34.0 e2aa4ab67a518b161dbaa12bc6b7508348ef0222df240dd6476cc1e1e5dd96a0
fetch mita 3.38.0 5170555aace38f76862541587b632d61848bba12f2e845b057977c9f9257e59a
fetch mieru 3.34.0 dc66562d598cb56df053f6f1a797f9b525b6e96e460285b2f40a37fe1d3ff506

export MITA_CONFIG_FILE="$work/server.conf.pb"
export MITA_UDS_PATH="$work/mita.sock"
if $package_mode; then
  export MITA_CONFIG_FILE=/etc/mita/server.conf.pb
  unset MITA_UDS_PATH
fi
export MIERU_CONFIG_JSON_FILE="$work/client.json"
client="$work/mieru-3.34.0/usr/bin/mieru"
printf '%s\n' '{"portBindings":[{"protocol":"TCP","portRange":"10000-10060"}],"users":[{"name":"StaffOne","password":"synthetic-test-password","allowLoopbackIP":true,"allowPrivateIP":true}],"mtu":1400,"loggingLevel":"INFO"}' >"$work/source.json"
printf '%s\n' '{"profiles":[{"profileName":"legacy","user":{"name":"StaffOne","password":"synthetic-test-password"},"servers":[{"ipAddress":"127.0.0.1","portBindings":[{"port":10000,"protocol":"TCP"}]}]}],"activeProfile":"legacy","rpcPort":18964,"socks5Port":18080,"loggingLevel":"INFO"}' >"$MIERU_CONFIG_JSON_FILE"
printf '%s\n' 'mieru-canary-ok' >"$work/result.txt"
python3 -m http.server 19090 --bind 127.0.0.1 --directory "$work" >"$work/http.log" 2>&1 &
http_pid=$!

start_mita() {
  if $package_mode; then
    if systemctl cat mita.service >/dev/null 2>&1; then systemctl reset-failed mita; fi
    dpkg -i "$work/mita_${1}_amd64.deb"
    systemctl reset-failed mita
    systemctl start mita
    [[ $(dpkg-query -W -f='${Version}' mita) == "$1" ]]
    mita=/usr/bin/mita
    mita_pid=$(systemctl show mita --property=MainPID --value)
  else
    mita="$work/mita-$1/usr/bin/mita"
    "$mita" run >"$work/mita.log" 2>&1 &
    mita_pid=$!
  fi
  for ((i=0; i<30; i++)); do
    if "$mita" status >/dev/null 2>&1; then return; fi
    if ! kill -0 "$mita_pid" 2>/dev/null; then break; fi
    sleep 1
  done
  if ! $package_mode; then tail -n 25 "$work/mita.log" >&2; fi
  return 1
}

stop_mita() {
  if $package_mode; then systemctl stop mita
  else
    kill "$mita_pid"
    wait "$mita_pid" || true
  fi
  mita_pid=""
}

check_client() {
  local result socks_port=${1:-18080}
  for ((i=0; i<8; i++)); do
    if result=$(curl -fsS --max-time 5 --noproxy '' --socks5-hostname "127.0.0.1:$socks_port" \
      http://127.0.0.1:19090/result.txt 2>/dev/null) && [[ "$result" == mieru-canary-ok ]]; then return; fi
    sleep 1
  done
  if ! $package_mode; then tail -n 25 "$work/mita.log" >&2; fi
  tail -n 25 "$work/client.log" >&2
  return 1
}

check_cascade_client_rollback() (
  local previous=3.38.0 manifest client_release next_version next_sha version
  manifest="$root/supply-chain/components.json"
  client_release=$(jq -er '.components[] | select(.name == "mieru-client")' "$manifest")
  next_version=$(jq -er .version <<<"$client_release")
  next_sha=$(jq -er '.artifacts[] | select(.arch == "linux-amd64").sha256' <<<"$client_release")
  fetch mieru "$previous" 648e382183eb87480c5ac52726f0417a2fd970cf79831d00137bf7bc4798abae
  fetch mieru "$next_version" "$next_sha"

  # Use the cascade's config and unit generators with isolated listener ports.
  source <(sed '/^case "\$ACTION" in/,$d' "$root/panel/scripts/cascade_mieru.sh") \
    status --exit-host 127.0.0.1 --exit-port-start 10000 --exit-port-end 10000 \
    --exit-user StaffOne --exit-pass-stdin <<< 'synthetic-test-password'
  MIERU_CLIENT_CONFIG="$work/cascade-client.json"
  RPC_PORT=18965
  SOCKS5_PORT=18081
  write_mieru_client_config
  write_mieru_service
  systemctl daemon-reload
  sha256sum "$MIERU_CLIENT_CONFIG" "$MITA_CONFIG_FILE" > "$work/client-upgrade-configs"
  systemctl show mita caddy-naive pm2-root -p MainPID -p InvocationID > "$work/client-upgrade-services"

  for version in "$previous" "$next_version" "$previous"; do
    systemctl stop mieru
    dpkg -i "$work/mieru_${version}_amd64.deb"
    [[ $(dpkg-query -W -f='${Version}' mieru) == "$version" ]]
    systemctl start mieru
    check_client "$SOCKS5_PORT"
    sha256sum --quiet -c "$work/client-upgrade-configs"
    systemctl show mita caddy-naive pm2-root -p MainPID -p InvocationID | cmp - "$work/client-upgrade-services"
    echo "Cascade Mieru Client $version transferred traffic through Mita $target with the same profile"
    if [[ "$version" == "$previous" && ! -f "$work/managed-mieru-verified" ]]; then
      managed_component_update mieruClient mieru-client /usr/bin/mieru
      check_client "$SOCKS5_PORT"
      sha256sum --quiet -c "$work/client-upgrade-configs"
      unit_identity=$(systemctl show mita caddy-naive pm2-root -p MainPID -p InvocationID)
      printf '%s\n' "$unit_identity" | cmp - "$work/client-upgrade-services"
      touch "$work/managed-mieru-verified"
      echo 'Managed Mieru Client update preserved the existing cascade profile and connectivity'
    fi
  done
  systemctl stop mieru
  echo 'Client package rollback preserved the profile and left Mita, Caddy and the panel running'
)

start_mita 3.34.0
"$mita" apply config "$work/source.json"
"$mita" start
"$client" run >"$work/client.log" 2>&1 &
client_pid=$!
check_client
echo 'Original Mieru client works against Mita 3.34.0'

"$mita" describe config >"$work/live.json"
if $package_mode; then
  source "$root/tests/managed-component-canary.sh"
  if ! bash "$root/install.sh" --preserve-mieru --non-interactive --lang en \
      --domain vpn.localhost --naive-port 19443 --mieru-start 10000 --mieru-end 10060 \
      --admin-pass ci-fixture-only-password >"$work/install.log" 2>&1; then
    tail -n 65 "$work/install.log" >&2
    exit 1
  fi
  [[ $(systemctl show mita --property=MainPID --value) == "$mita_pid" ]]
  check_client
  echo 'The original client and Mita PID survived the VertaFlux installer'
  jq -c '{format:"vertaflux-legacy-mieru",schema:1,mitaConfig:.}' "$work/live.json" >"$work/export.json"
  chmod 0600 "$work/export.json"
  importer="/opt/panel-naive-mieru/scripts/import-legacy-mieru.js"
  node "$importer" "$work/export.json" organization.example
  printf '[Service]\nExecStart=/bin/sleep infinity\n' >/run/systemd/system/mieru-panel.service
  systemctl daemon-reload
  systemctl start mieru-panel.service
  if node "$importer" --handover; then
    echo 'Unexpected handover while the old panel is active' >&2
    exit 1
  fi
  systemctl stop mieru-panel.service
  node "$importer" --handover
  python3 "$root/scripts/migrate-legacy-mieru.py" verify "$work/live.json" /var/lib/vertaflux/mita-state.json

  panel=http://127.0.0.1:3000
  csrf=$(curl -fsS -c "$work/cookie" -H 'Content-Type: application/json' \
    --data '{"username":"admin","password":"ci-fixture-only-password"}' "$panel/api/login" | jq -er '.csrfToken')
  user_id=$(curl -fsS -b "$work/cookie" -H "X-CSRF-Token: $csrf" -H 'Content-Type: application/json' \
    --data '{"username":"Temporary","password":"fixture-user-password","protocols":["mieru"]}' \
    "$panel/api/users" | jq -er '.id')
  wait_user() {
    local expected=$1
    for ((attempt=0; attempt<30; attempt++)); do
      if "$mita" describe config | jq -e --argjson expected "$expected" \
        'any(.users[]; .name == "Temporary") == $expected' >/dev/null; then return; fi
      sleep 1
    done
    return 1
  }
  wait_user true
  curl -fsS -b "$work/cookie" -H "X-CSRF-Token: $csrf" -X DELETE "$panel/api/users/$user_id" >/dev/null
  wait_user false
  echo 'VertaFlux added and removed a test account on the adopted Mita'
else
  node -e 'const {mitaWriteVerb}=require(process.argv[1]); if(mitaWriteVerb(process.argv[2]) !== "apply") process.exit(1)' \
    "$root/panel/server/mieruAdoption.js" "$("$mita" version)"
  node "$root/tests/legacy-mieru-import.test.js" "$work/live.json"
fi
kill -0 "$mita_pid"
if $package_mode; then
  [[ $(systemctl show mita --property=MainPID --value) == "$mita_pid" ]]
fi
check_client
echo 'The original client and daemon survived the handover test'

cp -p "$MITA_CONFIG_FILE" "$work/original.pb"
stop_mita
start_mita 3.38.0
"$mita" replace config "$work/live.json"
"$mita" start
check_client
echo 'The same client works against Mita 3.38.0 with the preserved hash'

if $package_mode; then
  target=$(jq -er '.components[] | select(.name == "mita").version' "$root/supply-chain/components.json")
  cp -p "$MITA_CONFIG_FILE" "$work/before-mita-upgrade.pb"
  "$mita" describe config | jq -S '{users, portBindings, dns}' > "$work/before-mita-upgrade.json"
  systemctl show caddy-naive pm2-root -p MainPID -p InvocationID > "$work/before-mita-upgrade-units"
  managed_component_rollback mita mita /usr/bin/mita mita.service
  check_client
  managed_component_update mita mita /usr/bin/mita
  check_client
  "$mita" describe config | jq -S '{users, portBindings, dns}' | cmp - "$work/before-mita-upgrade.json"
  echo 'Managed Mita update preserved the previous client and existing user credentials'
  (
    export VERTAFLUX_UPDATE_LIBRARY_ONLY=1
    source "$root/update.sh"
    update_mieru
  )
  [[ $(dpkg-query -W -f='${Version}' mita) == "$target" ]]
  active_version=$("$mita" version)
  [[ ${active_version#v} == "$target" ]]
  systemctl is-active --quiet mita
  check_client
  "$mita" describe config | jq -S '{users, portBindings, dns}' | cmp - "$work/before-mita-upgrade.json"
  echo "Production updater installed Mita $target; Mieru 3.34.0 reused its original account and transferred data"
  check_cascade_client_rollback

  stop_mita
  cp -p "$work/before-mita-upgrade.pb" "$MITA_CONFIG_FILE"
  start_mita 3.38.0
  check_client
  "$mita" describe config | jq -S '{users, portBindings, dns}' | cmp - "$work/before-mita-upgrade.json"
  systemctl show caddy-naive pm2-root -p MainPID -p InvocationID | cmp - "$work/before-mita-upgrade-units"
  echo 'Rollback to the previous Mita 3.38.0 package and configuration restored connectivity without restarting the panel or Caddy'
fi

stop_mita
cp -p "$work/original.pb" "$MITA_CONFIG_FILE"
start_mita 3.34.0
"$mita" start
check_client
echo 'The same client works again after restoring the previous binary and configuration'
