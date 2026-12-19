#!/usr/bin/env bash
set -euo pipefail

[[ ${VERTAFLUX_DISPOSABLE_GUEST:-} == 1 && $EUID == 0 && $(ps -p 1 -o comm=) == systemd ]]
[[ $(cat /etc/debian_version) == 13* ]]
[[ ! -e /etc/vertaflux && ! -e /opt/panel-naive-mieru && ! -e /var/lib/vertaflux ]]
if command -v mita >/dev/null; then
  echo 'Clean install requires a guest without Mita' >&2
  exit 1
fi
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
umask 077
work=$(mktemp -d)
origin_pid= client_pid=
cleanup() {
  for pid in "$client_pid" "$origin_pid"; do if [[ -n "$pid" ]]; then kill "$pid" 2>/dev/null || true; fi; done
  rm -rf "$work"
}
trap cleanup EXIT
trap 'echo "Clean install check failed at line $LINENO" >&2' ERR

cd "$root"
domain=clean.vertaflux.test
api=http://127.0.0.1:3000
report=/root/vertaflux-install-report.txt
db=/var/lib/vertaflux/db.sqlite
version=$(cat VERSION)
# The terminal banner contains generated credentials. Never send it to CI logs.
printf '%s\n' '[{"protocol":"TCP","port":29120},{"protocol":"TCP","portRange":"29124-29125"},{"protocol":"UDP","port":29120},{"protocol":"UDP","port":29127}]' > "$work/bindings.json"
sub_domain=sub.clean.vertaflux.test
bash install.sh --non-interactive --lang en --domain "$domain" --sub-domain "$sub_domain" \
  --mieru-bindings "$work/bindings.json" >"$work/install.out" 2>&1
[[ $(stat -c '%u:%a' "$report") == 0:600 ]]
grep -Eq '^Status: +installation completed$' "$report"
grep -Fxq "Panel version:       $version" "$report"
admin_password=$(sed -n 's/^Panel password: *//p' "$report")
[[ -n "$admin_password" ]]
if grep -Fq -- "$admin_password" /var/log/vertaflux-install.log; then
  echo 'Generated administrator password was written to the persistent installer log' >&2
  exit 1
fi
jq -e --arg version "$version" --arg domain "$domain" --arg sub "https://$sub_domain" \
  '.version == $version and .domain == $domain and .subBaseUrl == $sub and .exposePanel == false' /etc/vertaflux/config.json >/dev/null
grep -qF "$sub_domain {" /etc/caddy-naive/Caddyfile
grep -qF "https://$sub_domain" "$report"
cmp <(jq -S . "$work/bindings.json") <(jq -S .mieruPortBindings /etc/vertaflux/config.json)
[[ $(sqlite3 "$db" 'PRAGMA integrity_check;') == ok ]]
[[ $(sqlite3 "$db" 'SELECT count(*) FROM users;') == 0 ]]
systemctl is-active --quiet caddy-naive
systemctl is-active --quiet pm2-root
echo 'Clean install: exact checkout, healthy panel and Caddy, empty SQLite and completed root-only report'

csrf=$(jq -nc --arg password "$admin_password" '{username:"admin",$password}' |
  curl -fsS -c "$work/cookies" -H 'Content-Type: application/json' --data @- "$api/api/login" |
  jq -er '.csrfToken')
fixture_password=$(openssl rand -hex 16)
id=$(jq -nc --arg password "$fixture_password" \
  '{username:"clean-fixture",$password,protocols:["naive","mieru"],mieruAllowLoopbackIP:true}' |
  curl -fsS -b "$work/cookies" -H "X-CSRF-Token: $csrf" -H 'Content-Type: application/json' \
    --data @- "$api/api/users" | jq -er 'select(.ok).id')

for _ in {1..30}; do
  if systemctl is-active --quiet mita &&
     mita describe config 2>/dev/null | jq -e 'any(.users[]; .name == "clean-fixture")' >/dev/null; then
    break
  fi
  sleep 1
done
if ! systemctl is-active --quiet mita ||
   ! mita describe config | jq -e 'any(.users[]; .name == "clean-fixture")' >/dev/null ||
   ! mita status | grep -q '"RUNNING"'; then
  curl -fsS -b "$work/cookies" "$api/api/apply-status" |
    jq '{running, mitaOk, mitaError}' >&2
  journalctl -u mita -n 25 --no-pager -o cat >&2
  exit 1
fi
token=$(curl -fsS -b "$work/cookies" "$api/api/users/$id/sub-link" | jq -er '.token')
curl -fsS "$api/sub/$token?client=karing&mieruPorts=single" | jq -e '
  any(.outbounds[]; .type == "naive") and any(.outbounds[]; .type == "mieru" and .server_port == 29120 and .transport == "TCP")
' >/dev/null
curl -fsS -A 'Karing/1.2.26.2934' "$api/sub/$token" | jq -e '
  ([.outbounds[] | select(.type == "mieru") |
    {transport, server_ports, hasSingle: has("server_port")}] ==
    [{transport:"TCP",server_ports:["29120-29120","29124-29125"],hasSingle:false},
     {transport:"UDP",server_ports:["29120-29120","29127-29127"],hasSingle:false}]) and
  any(.outbounds[]; .type == "urltest" and (.outbounds | index("mieru-udp") != null))
' >/dev/null
curl -fsS "$api/sub/$token?client=karing&mieruPorts=all&port=29127&protocol=UDP" | jq -e '
  [.outbounds[] | select(.type == "mieru") | [.server_port,.transport,has("server_ports")]] == [[29127,"UDP",false]]
' >/dev/null
curl -fsS -b "$work/cookies" "$api/api/users/$id/config/mieru?port=29127&protocol=UDP" | jq -e '
  any(.outbounds[]; .type == "mieru" and .server_port == 29127 and .transport == "UDP")
' >/dev/null
curl -fsS -b "$work/cookies" "$api/api/users/$id/config/mieru-link?range=1" | jq -er .link |
  grep -qF 'port=29120&protocol=TCP&port=29124&protocol=TCP&port=29125&protocol=TCP&port=29120&protocol=UDP&port=29127&protocol=UDP'
curl -fsS -b "$work/cookies" "$api/api/users/$id/config/mieru-link?range=compact" | jq -er .link |
  grep -qF 'port=29120&protocol=TCP&port=29124-29125&protocol=TCP&port=29120&protocol=UDP&port=29127&protocol=UDP'
curl -fsS -b "$work/cookies" "$api/api/users/$id/sub-link" | jq -er .link > "$work/before-link"
systemctl show caddy-naive xray hysteria-server -p MainPID -p InvocationID > "$work/other-services"
change_ports() {
  curl -sS -b "$work/cookies" -H "X-CSRF-Token: $csrf" -H 'Content-Type: application/json' \
    --data "$1" -o "$work/ports-response" -w '%{http_code}' "$api/api/settings/mieru-ports"
}
next='{"bindings":[{"protocol":"TCP","port":29124},{"protocol":"UDP","portRange":"29127-29128"}]}'
[[ $(change_ports "$(jq -c '.preview=true' <<< "$next")") == 200 ]]
jq -e '.changed and (has("safetyBackup") | not)' "$work/ports-response" >/dev/null
[[ $(change_ports '{"bindings":[{"protocol":"TCP","port":3000}]}') == 400 ]]
status=$(change_ports "$next")
if [[ $status != 200 ]]; then jq '{error,rolledBack}' "$work/ports-response" >&2; exit 1; fi
[[ $(ss -H -ltn 'sport = :29120') == '' && $(ss -H -lun 'sport = :29120') == '' ]]
[[ -n $(ss -H -ltn 'sport = :29124') && -n $(ss -H -lun 'sport = :29128') ]]
curl -fsS -A 'Karing/1.2.26.2934' "$api/sub/$token" | jq -e '
  any(.outbounds[]; .type == "mieru" and .transport == "TCP" and .server_port == 29124) and
  any(.outbounds[]; .type == "mieru" and .transport == "UDP" and .server_ports == ["29127-29128"])
' >/dev/null
echo 'Refreshing the same Karing subscription URL returns the updated TCP/UDP bindings'
systemctl show mita -p MainPID -p InvocationID > "$work/mita-noop"
[[ $(change_ports "$next") == 200 ]]
jq -e '.changed == false' "$work/ports-response" >/dev/null
systemctl show mita -p MainPID -p InvocationID | cmp - "$work/mita-noop"
(
  mita=$(command -v mita)
  mv "$mita" "$mita.canary-original"
  trap 'mv -f "$mita.canary-original" "$mita"' EXIT
  cat > "$mita" <<EOF
#!/bin/bash
if [[ \${1:-} == replace && \${2:-} == config ]] && grep -q 29132 "\$3"; then
  echo 'Fixture rejected candidate binding' >&2
  exit 23
fi
exec "$mita.canary-original" "\$@"
EOF
  chmod 0755 "$mita"
  [[ $(change_ports '{"bindings":[{"protocol":"TCP","port":29132}]}') == 409 ]]
  jq -e '.rolledBack and (.error | contains("Fixture rejected candidate binding"))' "$work/ports-response" >/dev/null
)
[[ -n $(ss -H -ltn 'sport = :29124') && -n $(ss -H -lun 'sport = :29128') ]]
[[ $(ss -H -ltn 'sport = :29132') == '' ]]
( export VERTAFLUX_UPDATE_LIBRARY_ONLY=1; source "$root/update.sh"; rebuild_mita_state_direct )
cmp <(jq -S '.bindings' <<< "$next") <(jq -S .mieruPortBindings /etc/vertaflux/config.json)
[[ -n $(ss -H -ltn 'sport = :29124') && -n $(ss -H -lun 'sport = :29128') ]]
client_asset=$(jq -ce '.components[] | select(.name == "mieru-client") | .artifacts[] | select(.arch == "linux-amd64")' "$root/supply-chain/components.json")
curl -fsSL --retry 3 "$(jq -er .url <<< "$client_asset")" -o "$work/mieru-client.deb"
printf '%s  %s\n' "$(jq -er .sha256 <<< "$client_asset")" "$work/mieru-client.deb" | sha256sum -c --status -
dpkg-deb -x "$work/mieru-client.deb" "$work/client"
curl -fsS -b "$work/cookies" "$api/api/diagnostics" | jq -e --argjson next "$next" '
  .ports.mieruPortStatus | .state == "open" and .configured == $next.bindings and .missing == []
' >/dev/null
curl -fsS -b "$work/cookies" "$api/api/users/$id/config/mieru?format=native" > "$work/native.json"
jq -e --argjson next "$next" '.profiles[0].servers[0].portBindings == $next.bindings' "$work/native.json" >/dev/null
node -e 'require("node:http").createServer((req,res)=>res.end("mieru-fixture-ok")).listen(29140,"127.0.0.1")' &
origin_pid=$!
[[ $(curl -fsS --noproxy '*' --retry 5 --retry-connrefused --retry-delay 1 --max-time 3 \
  http://127.0.0.1:29140/) == 'mieru-fixture-ok' ]]
mita describe config | jq -e 'any(.users[]; .name == "clean-fixture" and .allowLoopbackIP)' >/dev/null
verify_mieru_profile() {
  local label=$1 result
  MIERU_CONFIG_JSON_FILE="$work/client.json" "$work/client/usr/bin/mieru" run > "$work/client.log" 2>&1 &
  client_pid=$!
  if ! result=$(curl -fsS --noproxy '' --retry 5 --retry-all-errors --retry-delay 1 --max-time 5 \
    --socks5-hostname 127.0.0.1:29141 http://127.0.0.1:29140/) || [[ $result != 'mieru-fixture-ok' ]]; then
    echo "Synthetic Mieru $label client could not reach the local HTTP fixture" >&2
    tail -n 25 "$work/client.log" >&2
    journalctl -u mita -n 25 --no-pager -o cat >&2
    exit 1
  fi
  kill "$client_pid"; wait "$client_pid" || true; client_pid=
  echo "Official Mieru client transferred data with the $label profile"
}
for protocol in TCP UDP; do
  port=29124
  if [[ $protocol == UDP ]]; then port=29128; fi
  jq -nc --arg password "$fixture_password" --arg protocol "$protocol" --argjson port "$port" '
    {profiles:[{profileName:"fixture",user:{name:"clean-fixture",$password},servers:[{ipAddress:"127.0.0.1",
    portBindings:[{$protocol,$port}]}]}],activeProfile:"fixture",rpcPort:29142,socks5Port:29141}' > "$work/client.json"
  verify_mieru_profile "$protocol"
done
jq '.profiles[0].servers[0] |= (del(.domainName) | .ipAddress = "127.0.0.1") | .rpcPort = 29142 | .socks5Port = 29141' \
  "$work/native.json" > "$work/client.json"
verify_mieru_profile 'downloaded full-list'
curl -fsS -b "$work/cookies" "$api/api/users/$id/sub-link" | jq -er .link | cmp - "$work/before-link"
systemctl show caddy-naive xray hysteria-server -p MainPID -p InvocationID | cmp - "$work/other-services"
echo 'Exact Mieru bindings: installed separate TCP/UDP ranges, switched listeners, rolled back a failure and preserved bindings on repair, the subscription and other services'
bash /opt/panel-naive-mieru/update.sh --doctor
echo 'Clean install: signed in with generated credentials, applied a Mieru user and served both subscription profiles'
