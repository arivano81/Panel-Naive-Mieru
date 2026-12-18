#!/usr/bin/env bash
set -Eeuo pipefail

[[ ${VERTAFLUX_DISPOSABLE_GUEST:-} == 1 && $EUID == 0 && $(ps -p 1 -o comm=) == systemd ]]
[[ ! -e /etc/vertaflux && ! -e /opt/panel-naive-mieru ]]
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
baseline=$(realpath "$1")
umask 077
work=$(mktemp -d)
pids=()
cleanup() {
  local result=$? pid
  touch "$work/resume-update"
  for pid in "${pids[@]}"; do kill "$pid" 2>/dev/null || true; done
  if ((result)); then
    tail -n 16 "$work"/client-*.log "$work"/transfer-*.log "$work/update.log" 2>/dev/null || true
    journalctl -u caddy-naive -u mita -u hysteria-server -u xray -n 25 --no-pager -o cat >&2 || true
    echo 'Fixture logs above exclude installer output, database rows and subscription links' >&2
  fi
  rm -rf "$work"
}
trap cleanup EXIT
trap 'echo "Panel-only traffic check failed at line $LINENO" >&2' ERR

domain=panel-only.vertaflux.test
next_domain=next-vpn.vertaflux.test
origin_ip=198.51.100.70
origin_port=19230
api=http://127.0.0.1:3000
config=/etc/vertaflux/config.json
db=/var/lib/vertaflux/db.sqlite
caddy=/etc/caddy-naive/Caddyfile
xray=/etc/xray/config.json
hy2=/etc/hysteria/config.yaml
panel=/opt/panel-naive-mieru
version=$(cat "$root/VERSION")
previous=$(cat "$baseline/VERSION")
[[ $previous == 1.23.0 && $version != "$previous" ]]
admin_password=$(openssl rand -hex 18)
name=traffic-canary
password=$(openssl rand -hex 18)

(cd "$baseline"; bash install.sh -y --lang en --domain "$domain" --admin-pass "$admin_password") > "$work/install.log" 2>&1
[[ $(sed -n 's/^panel_version=//p' /etc/vertaflux/version) == "$previous" ]]
printf '127.0.0.1 %s\n' "$domain" >> /etc/hosts
ip addr add "$origin_ip/32" dev lo
cert_dir="/var/lib/caddy/caddy/certificates/canary-ca/$domain"
install -d -o caddy -g caddy -m 0755 "$cert_dir"
ca=/usr/local/share/ca-certificates/vertaflux-traffic-canary.crt
cert="$cert_dir/$domain.crt"
key="$cert_dir/$domain.key"
openssl req -x509 -newkey rsa:2048 -nodes -days 3 -subj '/CN=VertaFlux traffic canary CA' \
  -addext 'basicConstraints=critical,CA:TRUE' -addext 'keyUsage=critical,keyCertSign,cRLSign' \
  -keyout "$work/ca.key" -out "$ca" 2>/dev/null
openssl req -new -newkey rsa:2048 -nodes -subj "/CN=$domain" \
  -keyout "$key" -out "$work/tls.csr" 2>/dev/null
printf 'subjectAltName=DNS:%s,DNS:%s\nbasicConstraints=critical,CA:FALSE\nextendedKeyUsage=serverAuth\n' "$domain" "$next_domain" > "$work/tls.ext"
openssl x509 -req -in "$work/tls.csr" -CA "$ca" -CAkey "$work/ca.key" -CAserial "$work/ca.srl" \
  -CAcreateserial -days 3 -extfile "$work/tls.ext" -out "$cert" 2>/dev/null
leaf_pin=$(openssl x509 -in "$cert" -noout -fingerprint -sha256 | cut -d= -f2)
chmod 0644 "$ca" "$cert"
chown caddy:caddy "$cert" "$key"
chmod 0600 "$key"
update-ca-certificates >/dev/null

use_fixture_tls() {
  # Panel-generated routes and proxy authentication remain intact in the guest.
  sed -i -e "s|^[[:space:]]*tls admin@$domain$|  tls $cert $key|" "$caddy"
  grep -qF "tls $cert $key" "$caddy"
  systemctl reload caddy-naive
  for _ in {1..30}; do
    if timeout 3 openssl s_client -connect 127.0.0.1:443 -servername "$domain" \
      -verify_hostname "$domain" -verify_return_error -CAfile "$ca" </dev/null 2>/dev/null |
      openssl x509 -noout -checkend 3600 >/dev/null 2>&1; then return; fi
    sleep 0.25
  done
  echo 'Caddy did not serve the trusted fixture certificate' >&2
  return 1
}
use_fixture_tls
bash "$panel/scripts/install_xray.sh" > "$work/xray-install.log" 2>&1
xhttp_path=/xhttp_panel_only_fixture
jq '.udpEnabled = true' "$config" > "$work/fixture-panel.json"
cat "$work/fixture-panel.json" > "$config"
pm2 restart panel-naive-mieru >/dev/null

login() {
  curl -fsS --retry 15 --retry-connrefused --retry-delay 1 "$api/" >/dev/null
  csrf=$(jq -nc --arg password "$admin_password" '{username:"admin",$password}' |
    curl -fsS -c "$work/cookies" -H 'Content-Type: application/json' --data @- "$api/api/login" |
    jq -er '.csrfToken')
}
write_api() {
  local status
  status=$(curl -sS --max-time 180 -b "$work/cookies" -H "X-CSRF-Token: $csrf" -H 'Content-Type: application/json' \
    -o "$work/api-response" -w '%{http_code}' "$@") || return
  if [[ $status != 2* ]]; then
    echo "Fixture API ${*: -1} returned $status" >&2
    jq -c '{error,code,rolledBack}' "$work/api-response" >&2 || true
    return 1
  fi
  cat "$work/api-response"
}
login
write_api --data '{"port":18448,"enrollAll":false}' "$api/api/settings/hy2/install" |
  jq -e '.active and .liveAuth' >/dev/null
jq -nc --arg username "$name" --arg password "$password" --arg email "$name@vertaflux.test" \
  '{$username,$password,$email,protocols:["naive","mieru","hy2","vless"],mieruAllowPrivateIP:true}' |
  write_api --data @- "$api/api/users" | jq -er 'select(.ok).id' > "$work/id"
id=$(cat "$work/id")
for _ in {1..100}; do
  if curl -fsS -b "$work/cookies" "$api/api/apply-status" |
    jq -e '(.running == false) and .mitaOk and .xrayOk and .hy2Ok and .caddyOk' >/dev/null; then break; fi
  sleep 0.25
done
uuid=$(sqlite3 -readonly "$db" "SELECT vless_uuid FROM users WHERE username='$name'")
[[ -n "$uuid" ]]
reality_name=www.example.com
# Use the existing REALITY canary's reserved TLS target. All payloads go to the local origin.
jq --arg name "$reality_name" --arg ip "$origin_ip/32" --arg port "$origin_port" '
  (.inbounds[] | select(.tag == "vless-reality-in").streamSettings.realitySettings) |=
    (.dest = ($name+":443") | .serverNames = [$name]) |
  (.outbounds[] | select(.tag == "direct").settings.finalRules) = [{action:"allow",network:"tcp",$port,ip:[$ip]}]
' "$xray" > "$work/fixture-xray.json"
node - "$panel/server/xrayConfig.js" "$work/fixture-xray.json" "$caddy" "$domain" "$xhttp_path" "$uuid" "$name" <<'NODE'
const fs = require('node:fs');
const [adapter, xrayFile, caddyFile, host, path, id, email] = process.argv.slice(2);
const { buildXhttpInbound, buildCaddyXhttpRoute } = require(adapter);
const settings = { host, path, port: 11443 };
const config = JSON.parse(fs.readFileSync(xrayFile, 'utf8'));
config.inbounds.push(buildXhttpInbound(settings, [{ id, email }]));
fs.writeFileSync(xrayFile, JSON.stringify(config));
const caddy = fs.readFileSync(caddyFile, 'utf8');
const marker = '  @subscriptionHost ';
if (!caddy.includes(marker)) throw new Error('Expected the generated Caddy route marker');
fs.writeFileSync(caddyFile, caddy.replace(marker, buildCaddyXhttpRoute(settings) + marker));
NODE
install -o root -g xray -m 0640 "$work/fixture-xray.json" "$xray"
systemctl restart xray
use_fixture_tls
jq --arg host "$domain" --arg path "$xhttp_path" --arg real "$reality_name" '
  .stack.vlessXhttp = true | .vlessXhttpPort = 11443 | .vlessXhttp = {$host,$path} |
  .vlessReality.serverName = $real | .vlessReality.target = ($real+":443")
' "$config" > "$work/fixture-panel.json"
cat "$work/fixture-panel.json" > "$config"
pm2 restart panel-naive-mieru >/dev/null
login

client_asset=$(jq -ce '.components[] | select(.name == "mieru-client") | .artifacts[] | select(.arch == "linux-amd64")' "$root/supply-chain/components.json")
curl -fsSL --retry 3 "$(jq -er .url <<< "$client_asset")" -o "$work/mieru-client.deb"
printf '%s  %s\n' "$(jq -er .sha256 <<< "$client_asset")" "$work/mieru-client.deb" | sha256sum -c --status -
dpkg-deb -x "$work/mieru-client.deb" "$work/mieru"
mieru_port=$(jq -er '.mieruPortStart' "$config")
for binding in TCP:19231 UDP:19233; do
  transport=${binding%:*}; socks=${binding#*:}
  jq -nc --arg name "$name" --arg password "$password" --arg protocol "$transport" --argjson port "$mieru_port" --argjson socks "$socks" '
    {profiles:[{profileName:"fixture",user:{$name,$password},servers:[{ipAddress:"127.0.0.1",portBindings:[{$protocol,$port}]}]}],
    activeProfile:"fixture",rpcPort:($socks+1),socks5Port:$socks}' > "$work/mieru-$transport.json"
  MIERU_CONFIG_JSON_FILE="$work/mieru-$transport.json" "$work/mieru/usr/bin/mieru" run > "$work/client-mieru-$transport.log" 2>&1 &
  pids+=("$!")
done
jq -nc --arg auth "$name:$password" --arg sni "$domain" --arg ca "$ca" \
  '{server:"127.0.0.1:18448",$auth,tls:{$sni,$ca},socks5:{listen:"127.0.0.1:19235"}}' > "$work/hy2-client.json"
/usr/local/bin/hysteria client --config "$work/hy2-client.json" > "$work/client-hy2.log" 2>&1 &
pids+=("$!")

# Pin the disposable leaf in the synthetic XHTTP client and traverse Caddy on 443.
jq -nc --arg id "$uuid" --arg domain "$domain" --arg path "$xhttp_path" --arg real "$reality_name" \
  --arg leafPin "$leaf_pin" \
  --slurpfile reality /etc/xray/reality-public.json '
  def client($socks; $address; $port; $extra; $stream):
    {inbounds:[{listen:"127.0.0.1",port:$socks,protocol:"socks"}],outbounds:[{protocol:"vless",
    settings:{vnext:[{address:$address,port:$port,users:[({$id,encryption:"none"} + $extra)]}]},streamSettings:$stream}]};
  client(19236;"127.0.0.1";$reality[0].port;{flow:"xtls-rprx-vision"};
    {network:"tcp",security:"reality",realitySettings:{serverName:$real,fingerprint:"chrome",password:$reality[0].publicKey,shortId:$reality[0].shortId}}),
  client(19237;"127.0.0.1";443;{};
    {network:"xhttp",security:"tls",tlsSettings:{serverName:$domain,alpn:["h2"],pinnedPeerCertSha256:$leafPin},
    xhttpSettings:{host:$domain,$path,mode:"auto"}})
' | while IFS= read -r line; do
  printf '%s\n' "$line" > "$work/client-xray-$(jq -r '.inbounds[0].port' <<< "$line").json"
done
for socks in 19236 19237; do
  /usr/local/bin/xray run -config "$work/client-xray-$socks.json" > "$work/client-xray-$socks.log" 2>&1 &
  pids+=("$!")
done

node - "$work" "$origin_ip" "$origin_port" <<'NODE' > "$work/client-origin.log" 2>&1 &
const http = require('node:http');
const fs = require('node:fs');
const [work, host, port] = process.argv.slice(2);
const active = new Set();
http.createServer((req, res) => {
  const phases = ['before\n', 'during\n', 'after\n'];
  if (req.url === '/ping') return res.end('ready');
  if (active.has(req.url)) { res.writeHead(409); return res.end(); }
  active.add(req.url);
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.write(phases[0]);
  let step = 1;
  const timer = setInterval(() => {
    if (step === 1 && fs.existsSync(`${work}/send-during`)) { res.write(phases[step]); step++; }
    if (step === 2 && fs.existsSync(`${work}/send-after`)) res.end(phases[step++]);
  }, 50);
  const heartbeat = setInterval(() => res.write('tick\n'), 2000);
  res.on('close', () => { clearInterval(timer); clearInterval(heartbeat); });
}).listen(Number(port), host);
NODE
pids+=("$!")
curl -fsS --noproxy '*' --retry 5 --retry-connrefused --retry-delay 1 "http://$origin_ip:$origin_port/ping" >/dev/null

routes=(naive mieru-tcp mieru-udp hy2 reality xhttp)
proxy_curl() {
  local route=$1 options=()
  shift
  case "$route" in
    naive) options=(--proxy "https://$domain" --proxy-cacert "$ca" --proxy-user "$name:$password" --proxy-http2 --proxytunnel) ;;
    mieru-tcp) options=(--socks5-hostname 127.0.0.1:19231) ;;
    mieru-udp) options=(--socks5-hostname 127.0.0.1:19233) ;;
    hy2) options=(--socks5-hostname 127.0.0.1:19235) ;;
    reality) options=(--socks5-hostname 127.0.0.1:19236) ;;
    xhttp) options=(--socks5-hostname "127.0.0.1:${xhttp_socks:-19237}") ;;
  esac
  curl -fsS --noproxy '' "${options[@]}" "$@"
}
stream_pids=()
for route in "${routes[@]}"; do
  proxy_curl "$route" --retry 8 --retry-all-errors --retry-delay 1 --max-time 3 "http://$origin_ip:$origin_port/ping" >/dev/null
  echo "Fixture baseline transferred data via $route"
  proxy_curl "$route" --no-buffer --max-time 150 "http://$origin_ip:$origin_port/hold/$route" \
    > "$work/stream-$route" 2> "$work/transfer-$route.log" &
  stream_pids+=("$!"); pids+=("$!")
done
await_phase() {
  local phase=$1 route i
  for i in "${!routes[@]}"; do
    route=${routes[i]}
    for _ in {1..100}; do
      if grep -qx "$phase" "$work/stream-$route"; then break; fi
      kill -0 "${stream_pids[i]}" 2>/dev/null || { echo "$route disconnected before $phase" >&2; return 1; }
      sleep 0.05
    done
    grep -qx "$phase" "$work/stream-$route" || { echo "$route did not receive $phase" >&2; return 1; }
  done
}
await_phase before

services() { systemctl show caddy-naive mita hysteria-server xray -p MainPID -p InvocationID -p ActiveState -p ExecMainStartTimestampMonotonic; }
vpn_journal_cursor=$(journalctl -u caddy-naive -n 1 --show-cursor --no-pager -o cat | sed -n 's/^-- cursor: //p')
[[ -n "$vpn_journal_cursor" ]]
services > "$work/services-before"
sha256sum "$caddy" "$xray" "$hy2" /usr/local/bin/caddy-naive /usr/bin/mita /usr/local/bin/hysteria /usr/local/bin/xray > "$work/vpn.sha256"
identities() { sqlite3 -readonly "$db" 'SELECT id, username, password, passHash, sub_token, vless_uuid, protocols FROM users ORDER BY id;'; }
identities | sha256sum > "$work/users-before.sha256"
link() { curl -fsS -b "$work/cookies" "$api/api/users/$id/sub-link" | jq -er .link; }
link > "$work/link-before"

mkdir "$work/bin"
cat > "$work/bin/pm2" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
if [[ ${1:-} == stop && ${2:-} == panel-naive-mieru ]]; then
  "$CANARY_REAL_PM2" "$@"
  touch "$CANARY_WORK/panel-stopped"
  for _ in {1..200}; do
    if [[ -e "$CANARY_WORK/resume-update" ]]; then exit 0; fi
    sleep 0.1
  done
  exit 1
fi
exec "$CANARY_REAL_PM2" "$@"
SH
chmod 0755 "$work/bin/pm2"
(cd "$root"; env -u PANEL_GITHUB_TOKEN -u GITHUB_TOKEN -u GH_TOKEN \
  GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=protocol.https.allow GIT_CONFIG_VALUE_0=never \
  CANARY_REAL_PM2="$(command -v pm2)" CANARY_WORK="$work" PATH="$work/bin:$PATH" \
  bash ./update.sh --panel-only -y) > "$work/update.log" 2>&1 &
update_pid=$!
pids+=("$update_pid")
for _ in {1..950}; do
  if [[ -e "$work/panel-stopped" ]]; then break; fi
  kill -0 "$update_pid" 2>/dev/null || { wait "$update_pid"; exit 1; }
  sleep 0.1
done
[[ -e "$work/panel-stopped" ]]
if curl -fsS --max-time 1 "$api/" >/dev/null 2>&1; then echo 'Panel did not go offline for the check' >&2; exit 1; fi
touch "$work/send-during"
await_phase during
services | cmp - "$work/services-before"
touch "$work/resume-update"
wait "$update_pid"
touch "$work/send-after"
for i in "${!routes[@]}"; do
  wait "${stream_pids[i]}"
  grep -v '^tick$' "$work/stream-${routes[i]}" | cmp - <(printf 'before\nduring\nafter\n')
  echo "Live ${routes[i]} stream received data before, during the confirmed panel outage, and after the update"
done

grep -qF 'proxy processes, executables and configs unchanged' "$work/update.log"
[[ $(sed -n 's/^panel_version=//p' /etc/vertaflux/version) == "$version" ]]
cmp "$root/panel/server/index.js" "$panel/server/index.js"
services | cmp - "$work/services-before"
sha256sum --quiet -c "$work/vpn.sha256"
if journalctl -u caddy-naive --after-cursor "$vpn_journal_cursor" --no-pager -o cat | grep -iE '^Reload(ed|ing) '; then
  echo 'Caddy reloaded during the panel-only update' >&2
  exit 1
fi
identities | sha256sum | cmp - "$work/users-before.sha256"
login
link | cmp - "$work/link-before"
token=$(curl -fsS -b "$work/cookies" "$api/api/users/$id/sub-link" | jq -er .token)
curl -fsS "$api/sub/$token?client=karing" | jq -e --arg uuid "$uuid" '
  ([.outbounds[].type] | contains(["naive","mieru","hysteria2","vless"])) and
  any(.outbounds[]; .type == "vless" and .uuid == $uuid)
' >/dev/null
echo "Panel-only $previous to $version: subscriptions, UUID, VPN process identities and configuration digests preserved"

source "$root/tests/panel-ui-update-canary.sh"

source "$root/tests/domain-change-canary.sh"

# The old panel cannot apply a dual-file XHTTP change under umask 077. Test the
# actual settings endpoint after all continuity assertions have completed.
write_api --data '{"enabled":true,"port":11443,"path":"/xhttp_updated_fixture"}' "$api/api/settings/vless/xhttp" |
  jq -e '.ok and .xrayRestarted and .caddyReloaded' >/dev/null
[[ $(stat -c '%a:%G' "$xray") == '640:xray' ]]
systemctl is-active --quiet xray
systemctl is-active --quiet caddy-naive
echo 'Updated panel applied XHTTP through both services under umask 077'

checkpoint=/var/tmp/vertaflux-domain-canary
mkdir -m 0700 "$checkpoint"
link > "$checkpoint/subscription"
printf '%s\n' "$next_domain" > "$checkpoint/vpn-host"
identities | sha256sum > "$checkpoint/users.sha256"
sha256sum "$caddy" > "$checkpoint/caddy.sha256"
