#!/usr/bin/env bash
set -euo pipefail

[[ ${VERTAFLUX_DISPOSABLE_GUEST:-} == 1 && $EUID == 0 && $(ps -p 1 -o comm=) == systemd ]]
[[ ! -e /etc/vertaflux && ! -e /opt/panel-naive-mieru ]]
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
baseline=$(realpath "$1")
work=$(mktemp -d)
trap 'status=$?; if ((status)); then journalctl -u caddy-naive -u xray -u mita -n 25 --no-pager; pm2 logs panel-naive-mieru --lines 25 --nostream || true; fi; rm -rf "$work"' EXIT
db=/var/lib/vertaflux/db.sqlite
config=/etc/vertaflux/config.json
panel=/opt/panel-naive-mieru
api=http://127.0.0.1:3000
domain=vpn.vertaflux.test
admin_password=$(openssl rand -hex 16)

bash "$baseline/install.sh" -y --lang en --domain "$domain" --admin-pass "$admin_password"

# The guest has no public DNS. Give Xray's installer a trusted local TLS endpoint.
openssl req -x509 -newkey rsa:2048 -nodes -days 3 -subj "/CN=$domain" \
  -addext "subjectAltName=DNS:$domain,DNS:sub.vertaflux.test" -keyout "$work/tls.key" \
  -out /usr/local/share/ca-certificates/vertaflux-canary.crt 2>/dev/null
update-ca-certificates >/dev/null
systemctl stop caddy-naive
systemd-run --unit=vertaflux-canary-tls openssl s_server -quiet -accept 127.0.0.1:443 \
  -key "$work/tls.key" -cert /usr/local/share/ca-certificates/vertaflux-canary.crt
for _ in {1..20}; do
  ss -H -ltn 'sport = :443' | grep -q . && break
  sleep 0.25
done
bash "$panel/scripts/install_xray.sh"
systemctl stop vertaflux-canary-tls
systemctl start caddy-naive
jq '.subBaseUrl = "https://sub.vertaflux.test"' "$config" >"$work/config.json"
cat "$work/config.json" >"$config"
pm2 restart panel-naive-mieru

login() {
  curl -fsS --retry 20 --retry-connrefused --retry-delay 1 "$api/" >/dev/null
  csrf=$(jq -nc --arg password "$admin_password" '{username:"admin",$password}' |
    curl -fsS -c "$work/cookies" -H 'Content-Type: application/json' --data @- "$api/api/login" |
    jq -er '.csrfToken')
}
check_slow_stats() (
  local expected=$1 binary original marker query_pid second_pid
  binary=$(command -v mita)
  original="$binary.vertaflux-canary-real"
  marker="$work/mita-stats-$expected"
  [[ ! -e $original ]]
  mv -- "$binary" "$original"
  trap 'mv -f -- "$original" "$binary"' EXIT
  cat > "$binary" <<EOF
#!/bin/bash
if [[ \${1:-} == get && \${2:-} == users ]]; then
  echo sample >> '$marker'
  sleep 3
fi
exec '$original' "\$@"
EOF
  chmod 0755 "$binary"
  curl -fsS --max-time 15 -b "$work/cookies" "$api/api/stats/users" > "$work/stats-$expected.json" &
  query_pid=$!
  for _ in {1..100}; do
    [[ -e $marker ]] && break
    sleep 0.05
  done
  [[ -e $marker ]]
  if [[ $expected == blocked ]]; then
    if curl -fs --max-time 1 -b "$work/cookies" "$api/api/me" >/dev/null; then
      echo 'Expected the old synchronous stats command to block API requests' >&2
      exit 1
    fi
  else
    curl -fsS --max-time 15 -b "$work/cookies" "$api/api/stats/users" > "$work/stats-concurrent.json" &
    second_pid=$!
    curl -fsS --max-time 1 -b "$work/cookies" "$api/api/me" | jq -e '.authenticated' >/dev/null
    kill -0 "$query_pid"
    wait "$second_pid"
    [[ $(wc -l < "$marker") -eq 1 ]]
  fi
  wait "$query_pid"
  jq -e '.users | type == "array"' "$work/stats-$expected.json" >/dev/null
  echo "Concurrent API request during slow stats: $expected"
)
check_caddy_reload() (
  local caddy_pid
  cat > "$work/proxy.Caddyfile" <<'EOF'
{
  admin 127.0.0.1:20193
}
http://127.0.0.1:18083 {
  reverse_proxy 127.0.0.1:3000
  header X-Canary before
}
EOF
  /usr/local/bin/caddy-naive run --config "$work/proxy.Caddyfile" --adapter caddyfile > "$work/proxy.log" 2>&1 &
  caddy_pid=$!
  trap 'kill "$caddy_pid" 2>/dev/null || true; wait "$caddy_pid" || true' EXIT
  curl -fsS --retry 20 --retry-connrefused --retry-delay 1 -b "$work/cookies" http://127.0.0.1:18083/api/me >/dev/null
  node - "$work/proxy.Caddyfile" <<'NODE'
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const { once } = require('node:events');
const WebSocket = require('/opt/panel-naive-mieru/node_modules/ws');
const file = process.argv[2];
const ws = new WebSocket('ws://127.0.0.1:18083/ws');
const timeout = setTimeout(() => { ws.terminate(); process.exitCode = 1; }, 12000);
(async () => {
  await once(ws, 'open');
  const closed = once(ws, 'close');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('X-Canary before', 'X-Canary after'));
  execFileSync('/usr/local/bin/caddy-naive', ['reload', '--config', file, '--adapter', 'caddyfile', '--address', '127.0.0.1:20193']);
  await closed;
  assert.equal(process.exitCode, undefined, 'WebSocket must close on reload before the deadline');
  console.log('Caddy reload closed the metrics WebSocket');
})().catch(err => { console.error(err); process.exitCode = 1; }).finally(() => clearTimeout(timeout));
NODE
  curl -fsS -b "$work/cookies" http://127.0.0.1:18083/api/me | jq -e '.authenticated' >/dev/null
  echo 'Panel HTTP remained available after the metrics WebSocket closed'
)
login
for name in fixture-a fixture-b; do
  jq -nc --arg username "$name" '{ $username, password:"fixture-password", protocols:["naive","mieru","vless"] }' |
    curl -fsS -b "$work/cookies" -H "X-CSRF-Token: $csrf" -H 'Content-Type: application/json' \
      --data @- "$api/api/users" | jq -e '.ok' >/dev/null
done

identities() {
  sqlite3 -batch "$1" 'SELECT id, username, vless_uuid, sub_token FROM users ORDER BY username;'
}
capture() {
  local dir=$1 id name uuid token link
  mkdir "$dir"
  identities "$db" >"$dir/identities"
  sqlite3 -batch "$db" 'SELECT username, password, passHash FROM users ORDER BY username;' |
    sha256sum >"$dir/credential-hash"
  [[ $(wc -l <"$dir/identities") -eq 2 ]]
  while IFS='|' read -r id name uuid token; do
    link=$(curl -fsS -b "$work/cookies" "$api/api/users/$id/sub-link" | jq -er '.link')
    [[ $link == "https://sub.vertaflux.test/sub/$token" ]]
    printf '%s\n' "$link" >"$dir/$name.link"
    curl -fsS "$api/sub/$token" | base64 -d >"$dir/$name.uris"
    grep -qF "vless://$uuid@" "$dir/$name.uris"
    curl -fsS "$api/sub/$token?client=karing" | jq -S . >"$dir/$name.sing-box"
    jq -e --arg uuid "$uuid" 'any(.outbounds[]; .type == "vless" and .uuid == $uuid)' \
      "$dir/$name.sing-box" >/dev/null
  done <"$dir/identities"
}

# Exercise a real database copy, with an independent pre-update backup for comparison.
pm2 stop panel-naive-mieru
sqlite3 "$db" ".backup '$work/original.sqlite'"
rm -f "$db-wal" "$db-shm"
install -m 0600 "$work/original.sqlite" "$db"
pm2 restart panel-naive-mieru
login
capture "$work/before"
curl -fsS -b "$work/cookies" "$api/api/logs/panel?lines=20" | jq -er '.logs' > "$work/logs-before-panel"
curl -fsS -b "$work/cookies" "$api/api/logs/xray?lines=20" | jq -er '.logs' > "$work/logs-before-xray"
grep -qE '\[[0-9]{2}/[A-Za-z]{3}/[0-9]{4}:' "$work/logs-before-panel"
grep -qE '^[A-Za-z]{3} +[0-9]+ [0-9]{2}:[0-9]{2}:[0-9]{2} ' "$work/logs-before-xray"
echo 'Baseline used Common Log Format for the panel and local timestamps without offsets for systemd'
before_token=$(cut -d'|' -f4 "$work/before/identities" | head -n 1)
curl -fsS -A TelegramBot/1.0 "$api/sub/$before_token" | base64 -d | cmp - "$work/before/fixture-a.uris"
echo 'Baseline returned the subscription profile to a Telegram link preview'
check_slow_stats blocked
check_caddy_reload

cd "$root"
system_ipv6_policy() {
  sysctl -n net.ipv6.conf.all.disable_ipv6 net.ipv6.conf.default.disable_ipv6 net.ipv6.conf.lo.disable_ipv6
  if [[ -f /etc/gai.conf ]]; then sha256sum /etc/gai.conf; fi
  if [[ -f /etc/sysctl.d/99-vertaflux-disable-ipv6.conf ]]; then sha256sum /etc/sysctl.d/99-vertaflux-disable-ipv6.conf; fi
}
system_ipv6_policy > "$work/before-ipv6-policy"
caddy_pid_before_update=$(systemctl show caddy-naive -p MainPID --value)
# Model 1.21.1 with committed accounts that never reached the running Xray config.
jq '.inbounds[0].settings.clients = []' /etc/xray/config.json > "$work/xray-empty.json"
cat "$work/xray-empty.json" > /etc/xray/config.json
systemctl restart xray
systemctl is-active --quiet xray
# Force the updater's local-source fallback so the installed files come from this SHA.
local_update() {
  env -u PANEL_GITHUB_TOKEN -u GITHUB_TOKEN -u GH_TOKEN \
    GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0="url.file://$work/no-remote.insteadOf" \
    GIT_CONFIG_VALUE_0=https://github.com/arivano81/Panel-Naive-Mieru.git \
    bash "$root/update.sh" -y "$@"
}
local_update | tee "$work/update.log"
grep -F 'Xray users reconciled' "$work/update.log"
caddy_pid_after_update=$(systemctl show caddy-naive -p MainPID --value)
if [[ $caddy_pid_after_update != "$caddy_pid_before_update" ]]; then
  echo "Full update restarted pinned Caddy: PID $caddy_pid_before_update -> $caddy_pid_after_update" >&2
  exit 1
fi
echo 'Full update kept the pinned Caddy process and applied configuration without restarting it'
(export VERTAFLUX_UPDATE_LIBRARY_ONLY=1; source "$root/update.sh"; rebuild_and_reload_caddy) > "$work/caddy-noop.log"
grep -F 'Caddy active and unchanged; skipped reload' "$work/caddy-noop.log"
source "$root/tests/naive-http2-canary.sh"
system_ipv6_policy | cmp - "$work/before-ipv6-policy"
echo 'Full update preserved system IPv6 and address-selection settings'

cmp "$panel/server/xrayConfig.js" "$root/panel/server/xrayConfig.js"
[[ $(node -p "require('$panel/node_modules/ws/package.json').version") == 8.23.0 ]]
for unit in caddy-naive mita xray pm2-root; do systemctl is-active --quiet "$unit"; done
login
capture "$work/after"
[[ $(curl -sS -o /dev/null -w '%{http_code}' "$api/api/certificates/status") == 401 ]]
curl -fsS -b "$work/cookies" "$api/api/certificates/status" > "$work/certificates-first.json"
jq -e --arg vpn "$domain" '
  (.checkedAt | type == "string") and (.acme.events | type == "array") and
  any(.network[]; .host == $vpn and (.roles | index("VPN"))) and
  any(.network[]; .host == "sub.vertaflux.test" and (.roles | index("Subscription")))
' "$work/certificates-first.json" >/dev/null
curl -fsS -b "$work/cookies" "$api/api/certificates/status" | cmp - "$work/certificates-first.json"
echo 'Certificate status requires a panel session and shares recent TLS observations across requests'
curl -fsS "$api/" -D "$work/qr-csp" -o "$work/qr-panel"
grep -Fq 'src="assets/qrcode.js"' "$work/qr-panel"
grep -Eiq "^content-security-policy: .*script-src 'self';" "$work/qr-csp"
curl -fsS "$api/assets/qrcode.js" -D "$work/qr-headers" -o "$work/qr-browser.js"
grep -Eiq "^content-type: (text|application)/javascript" "$work/qr-headers"
cmp "$work/qr-browser.js" "$panel/node_modules/qrcode-generator/dist/qrcode.js"
echo "Panel serves the local QR generator with a self-only script policy"
curl -fsS -b "$work/cookies" "$api/api/settings/vless" | jq -e '
  .installed and .enabled and .active and .state == "active" and
  (.version | startswith("Xray 26.11.9")) and (has("privateKey") | not)
' >/dev/null
echo "Xray settings report the running binary and service state without private keys"
test "$(curl -sS -o /dev/null -w '%{http_code}' "$api/api/users/export.xlsx")" = 401
curl -fsS -b "$work/cookies" -D "$work/export-headers" "$api/api/users/export.xlsx" -o "$work/users.xlsx"
grep -qi '^cache-control: no-store' "$work/export-headers"
python3 - "$work" <<'PY'
import pathlib
import sys
import xml.etree.ElementTree as ET
import zipfile

work = pathlib.Path(sys.argv[1])
main = '{http://schemas.openxmlformats.org/spreadsheetml/2006/main}'
with zipfile.ZipFile(work / 'users.xlsx') as workbook:
    sheet = ET.fromstring(workbook.read('xl/worksheets/sheet1.xml'))
    links = ET.fromstring(workbook.read('xl/worksheets/_rels/sheet1.xml.rels'))
    assert workbook.testzip() is None
    header = [cell.text for cell in sheet.find(f'{main}sheetData')[0].iter(f'{main}t')]
    assert header == ['id', 'username', 'email', 'status', 'protocols', 'quota_mb',
                      'used_mb', 'created_at', 'expires_at', 'subscription_url']
    assert {node.attrib['Target'] for node in links} == {
        (work / 'after' / f'fixture-{name}.link').read_text().strip() for name in ('a', 'b')
    }
    assert not list(sheet.iter(f'{main}f'))
    assert b'fixture-password' not in workbook.read('xl/worksheets/sheet1.xml')
PY
echo 'Authenticated XLSX export preserved subscription links and omitted account secrets'
diff -qr "$work/before" "$work/after"
source "$root/tests/subscription-cache-canary.sh"
source "$root/tests/subscription-privacy-canary.sh"
source "$root/tests/journal-canary.sh"
check_slow_stats responsive
curl -fsS -b "$work/cookies" "$api/api/status?servicesOnly=1" | jq -e '
  (.serviceCheckedAt | type == "string") and
  (.services.naive.state == "active") and (.services.mieru.state == "active") and
  (.services.vless.state == "active") and (.services.hy2.state == "not-installed")
' >/dev/null
echo 'Monitoring API reports the live systemd services and the missing optional Hysteria2'
backup=$(find /etc/vertaflux/backups -name db.sqlite -type f -print -quit)
[[ -n $backup && $(sqlite3 "$db" 'PRAGMA integrity_check;') == ok ]]
identities "$backup" >"$work/backup-identities"
cmp "$work/before/identities" "$work/backup-identities"
cut -d'|' -f3 "$work/after/identities" | sort >"$work/expected-xray-users"
jq -r '.inbounds[0].settings.clients[].id' /etc/xray/config.json | sort >"$work/actual-xray-users"
cmp "$work/expected-xray-users" "$work/actual-xray-users"
echo 'Full update.sh: recovered pending Xray users and preserved credentials, UUIDs, subscription URLs and both HTTP profile formats'

# The candidate passes syntax and dependency staging but exits on launch.
mkdir "$work/broken-release"
cp -a "$root/panel" "$root/VERSION" "$work/broken-release/"
printf '9.99.0\n' > "$work/broken-release/VERSION"
sed -i '1i throw new Error("Canary: panel launch failure");' "$work/broken-release/panel/server/index.js"
unit_ids() {
  systemctl show caddy-naive mita xray -p MainPID -p InvocationID
}
unit_ids > "$work/pids-before-failed-update"
cp "$config" "$work/config-before-failed-update"
if (cd "$work/broken-release" && local_update) > "$work/failed-update.log" 2>&1; then
  echo 'Broken candidate was reported as a successful update' >&2
  exit 1
fi
if ! grep -F 'Pre-update snapshot restored and panel health check passed' "$work/failed-update.log"; then
  cat "$work/failed-update.log" >&2
  exit 1
fi
grep -F 'Outcome: failed; pre-update snapshot restored (panel activation)' /root/vertaflux-update-report.txt
cmp "$root/panel/server/index.js" "$panel/server/index.js"
cmp "$work/config-before-failed-update" "$config"
unit_ids | cmp - "$work/pids-before-failed-update"
login
capture "$work/after-automatic-rollback"
diff -qr "$work/before" "$work/after-automatic-rollback"
[[ $(sqlite3 "$db" 'PRAGMA integrity_check;') == ok ]]
echo 'Failed panel activation rolled back config, code and SQLite while VPN processes stayed active'

# Exercise normal authenticated writes while one real worker is waiting on Xray.
api_write() {
  curl -fsS --max-time 30 -b "$work/cookies" -H "X-CSRF-Token: $csrf" \
    -H 'Content-Type: application/json' "$@"
}
rebuild() { api_write -X POST "$api/api/services/rebuild-all"; }
unit_identity() { systemctl show "$@" -p MainPID -p ExecMainStartTimestampMonotonic; }

rebuild | jq -e '.servicesReloaded' >/dev/null
# Bring the managed Mita configuration to the current schema before the no-op check.
rebuild | jq -e '.servicesReloaded' >/dev/null
unit_identity caddy-naive mita xray > "$work/pids.before-noop"
rebuild | jq -e '.servicesReloaded and ([.skipped.caddy,.skipped.mieru,.skipped.xray] | all(. == "unchanged"))' >/dev/null
unit_identity caddy-naive mita xray > "$work/pids.after-noop"
cmp "$work/pids.before-noop" "$work/pids.after-noop"
echo 'No-op API apply skipped Caddy, Mieru and Xray with unchanged PIDs'

(
  xray=/usr/local/bin/xray
  original="$xray.vertaflux-canary-real"
  marker="$work/xray-validation-started"
  [[ ! -e $original ]]
  mv -- "$xray" "$original"
  trap 'mv -f -- "$original" "$xray"' EXIT
  cat > "$xray" <<EOF
#!/bin/bash
if [[ \${1:-} == run && \${2:-} == -test && ! -e '$marker' ]]; then
  touch '$marker'
  sleep 4
fi
exec '$original' "\$@"
EOF
  chmod 0755 "$xray"

  api_write --data '{"username":"parallel-first","password":"fixture-password","protocols":["vless"]}' \
    "$api/api/users" > "$work/parallel-first.json"
  for _ in {1..100}; do
    [[ -e $marker ]] && break
    sleep 0.05
  done
  [[ -e $marker ]]
  curl -fsS --max-time 1 -b "$work/cookies" "$api/api/me" | jq -e '.authenticated' >/dev/null
  curl -fsS --max-time 1 -b "$work/cookies" "$api/api/apply-status" | jq -e '.running' >/dev/null

  first_id=$(jq -er '.id' "$work/parallel-first.json")
  old_id=$(sqlite3 "$db" "SELECT id FROM users WHERE username = 'fixture-b'")
  api_write --data '{"username":"parallel-second","password":"fixture-password","protocols":["vless","mieru"]}' \
    "$api/api/users" > "$work/parallel-second.json" &
  second_request=$!
  api_write -X PUT --data '{"username":"parallel-renamed","protocols":["vless","naive"]}' \
    "$api/api/users/$first_id" > "$work/parallel-renamed.json" &
  rename_request=$!
  api_write -X DELETE "$api/api/users/$old_id" > "$work/parallel-delete.json" &
  delete_request=$!
  for request in "$second_request" "$rename_request" "$delete_request"; do wait "$request"; done
  for file in "$work"/parallel-*.json; do jq -e '.ok' "$file" >/dev/null; done
  # Read-only polling must see the queued changes apply without a manual rebuild.
  for _ in {1..120}; do
    curl -fsS --max-time 2 -b "$work/cookies" "$api/api/apply-status" > "$work/parallel-apply.json"
    if jq -e '.running == false' "$work/parallel-apply.json" >/dev/null; then break; fi
    sleep 0.25
  done
  jq -e '.running == false and .servicesReloaded' "$work/parallel-apply.json" >/dev/null
  sqlite3 "$db" 'SELECT username FROM users ORDER BY username;' > "$work/parallel-db"
  printf '%s\n' fixture-a parallel-renamed parallel-second | cmp - "$work/parallel-db"
  jq -r '.inbounds[0].settings.clients[].email' /etc/xray/config.json | sort | cmp - "$work/parallel-db"
  mita describe config | jq -r '.users[].name' | sort | cmp - <(printf '%s\n' fixture-a parallel-second)
  grep -q 'parallel-renamed' /etc/caddy-naive/Caddyfile
  ! grep -q 'fixture-b' /etc/caddy-naive/Caddyfile || exit 1
  echo 'HTTP stayed responsive during apply; parallel create, rename and delete reached all intended services'
)

# Hold actual restore and tuning requests in Xray validation, then inject two
# different failures. All credentials below belong to disposable fixture users.
(
  xray=/usr/local/bin/xray
  original="$xray.vertaflux-canary-real"
  marker="$work/operation-validation"
  mode="$work/operation-mode"
  [[ ! -e $original ]]
  mv -- "$xray" "$original"
  trap 'mv -f -- "$original" "$xray"' EXIT
  cat > "$xray" <<EOF
#!/bin/bash
if [[ \${1:-} == run && \${2:-} == -test && -s '$mode' ]]; then
  mode=\$(cat '$mode')
  rm -f '$mode'
  touch '$marker'
  sleep 4
  if [[ \$mode == reject ]]; then echo 'fixture rejected Xray configuration'; exit 23; fi
fi
if [[ \${1:-} == run && \${2:-} == -config ]] && grep -Eq '"tcpKeepAliveIdle": 123|"loglevel": "debug"|"path": "/xhttp_rejected_profile"' "\$3"; then
  echo 'fixture rejected Xray startup' >&2
  exit 1
fi
exec '$original' "\$@"
EOF
  chmod 0755 "$xray"
  sqlite3 -json "$db" "SELECT * FROM users WHERE username = 'fixture-a';" > "$work/restore-source.json"
  jq -n --slurpfile config "$config" --slurpfile source "$work/restore-source.json" '
    {backup:{format:"vertaflux-backup",schema:5,config:($config[0] + {serverFlag:"restored-fixture"}),
      users:[($source[0][0] + {id:"restore-fixture-id",username:"restore-fixture",email:null,
        protocols:"[\"vless\"]",quotaMB:500,expiry:"2099-01-01T00:00:00Z",usedMB:3,
        sub_token:"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",vless_uuid:"11111111-1111-4111-8111-111111111111"})]},domainMode:"current"}
  ' > "$work/restore-request.json"
  node - "$panel/server/backupCrypto.js" "$work/restore-request.json" "$work/restore-encrypted.json" <<'NODE'
const fs = require('node:fs');
const [, , modulePath, sourcePath, outputPath] = process.argv;
const { encryptBackup } = require(modulePath);
const { backup, domainMode } = JSON.parse(fs.readFileSync(sourcePath, 'utf8'));
const passphrase = 'disposable-fixture-passphrase';
fs.writeFileSync(outputPath, JSON.stringify({ backup: encryptBackup(backup, passphrase), domainMode, passphrase }), { mode: 0o600 });
NODE
  identities "$db" > "$work/before-restore-identities"
  jq -S . "$config" > "$work/before-restore-settings"
  cp /etc/xray/config.json "$work/before-restore-xray"
  unit_identity caddy-naive mita > "$work/before-exclusive-other-pids"

  assert_waiting_operation() {
    for _ in {1..100}; do
      [[ -e $marker ]] && break
      sleep 0.05
    done
    [[ -e $marker ]]
    curl -fsS --max-time 1 -b "$work/cookies" "$api/api/me" | jq -e '.authenticated' >/dev/null
    kill -0 "$operation_pid"
  }
  start_restore() {
    local request=$2
    rm -f -- "$marker"
    printf '%s\n' "$1" > "$mode"
    curl -sS --max-time 60 -b "$work/cookies" -H "X-CSRF-Token: $csrf" -H 'Content-Type: application/json' \
      --data-binary "@$request" -o "$work/restore-response.json" -w '%{http_code}' \
      "$api/api/backup/import" > "$work/restore-status" &
    operation_pid=$!
    assert_waiting_operation
    curl -fsS --max-time 1 -b "$work/cookies" "$api/api/users" |
      jq -e 'all(.[]; .username != "restore-fixture")' >/dev/null
  }
  start_restore reject "$work/restore-request.json"
  wait "$operation_pid"
  [[ $(cat "$work/restore-status") == 500 ]]
  jq -e '.previousStateRestored and (.error | contains("fixture rejected Xray configuration"))' \
    "$work/restore-response.json" >/dev/null
  identities "$db" | cmp - "$work/before-restore-identities"
  jq -S . "$config" | cmp - "$work/before-restore-settings"
  cmp /etc/xray/config.json "$work/before-restore-xray"
  echo 'Failed backup restore rolled back SQLite, panel settings and generated Xray configuration'

  start_restore allow "$work/restore-encrypted.json"
  api_write --data '{"language":"en"}' "$api/api/settings/language" > "$work/language-response.json" &
  language_pid=$!
  wait "$operation_pid" "$language_pid"
  [[ $(cat "$work/restore-status") == 200 ]]
  jq -e '.ok and .restoredUsers == 1' "$work/restore-response.json" >/dev/null
  jq -e '.ok and .language == "en"' "$work/language-response.json" >/dev/null
  jq -e '.language == "en" and .serverFlag == "restored-fixture"' "$config" >/dev/null
  identities "$db" | awk -F'|' '$2 != "restore-fixture"' | cmp - "$work/before-restore-identities"
  [[ $(sqlite3 "$db" "SELECT count(*) FROM users WHERE username='restore-fixture' AND quotaMB=500 AND expiry='2099-01-01T00:00:00Z' AND usedMB=3;") == 1 ]]
  curl -fsS "$api/sub/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" | base64 -d | grep -q '11111111-1111-4111-8111-111111111111@'
  echo 'Encrypted restore preserved existing identities and served the restored subscription while HTTP stayed responsive'

  dest_ip=$(jq -er .serverIp "$config")
  move_id=$(sqlite3 "$db" "SELECT id FROM users WHERE username='fixture-a';")
  move_token=$(sqlite3 "$db" "SELECT sub_token FROM users WHERE username='fixture-a';")
  move_link_endpoint="$api/api/users/$move_id/sub-link"
  identities "$db" > "$work/before-move-identities"
  cp "$config" "$work/before-move-config"
  cp /etc/xray/config.json "$work/before-move-xray"
  curl -fsS -b "$work/cookies" "$move_link_endpoint" | jq -er .link > "$work/before-move-link"
  sqlite3 -json "$db" 'SELECT * FROM users ORDER BY id;' > "$work/move-users.json"
  jq -n --slurpfile config "$config" --slurpfile user "$work/move-users.json" '
    {domainMode:"move", backup:{format:"vertaflux-backup",schema:7,
      config:($config[0] + {serverIp:"198.51.100.228",panelPort:3500,exposePanel:true,panelDomain:"admin.vertaflux.test"}),
      users:$user[0]}}
  ' > "$work/move-request.json"
  jq '.backup.users[0].sub_token = "conflicting-test-token"' "$work/move-request.json" > "$work/move-conflict.json"
  for action in inspect import; do
    move_status=$(api_write --no-fail -o "$work/move-rejected.json" -w '%{http_code}' \
      --data-binary "@$work/move-conflict.json" "$api/api/backup/$action")
    [[ $move_status == 409 ]]
    jq -e '.code == "MOVE_ACCOUNT_CONFLICT" and .fields == ["sub_token"]' "$work/move-rejected.json" >/dev/null
  done
  jq '.backup.config.vlessReality.publicKey = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"' "$work/move-request.json" > "$work/move-wrong-key.json"
  move_status=$(api_write --no-fail -o "$work/move-rejected.json" -w '%{http_code}' \
    --data-binary "@$work/move-wrong-key.json" "$api/api/backup/import")
  [[ $move_status == 409 ]]
  jq -e '.code == "MOVE_NOT_READY" and (.error | contains("original REALITY private key"))' "$work/move-rejected.json" >/dev/null
  cmp "$config" "$work/before-move-config"
  cmp /etc/xray/config.json "$work/before-move-xray"
  identities "$db" | cmp - "$work/before-move-identities"
  api_write --data-binary "@$work/move-request.json" "$api/api/backup/inspect" |
    jq -e --arg ip "$dest_ip" '.move.serverIp == $ip and .move.accounts.existing == .users and .move.accounts.new == 0' >/dev/null
  cmp "$config" "$work/before-move-config"
  identities "$db" | cmp - "$work/before-move-identities"
  api_write --data-binary "@$work/move-request.json" "$api/api/backup/import" |
    jq -e --arg ip "$dest_ip" '.ok and .domainMode == "move" and .serverIp == $ip and (.exposePanel == false)' >/dev/null
  jq -e --arg ip "$dest_ip" '.serverIp == $ip and .panelPort == 3000 and .panelHost == "127.0.0.1" and (.exposePanel == false)' "$config" >/dev/null
  cmp /etc/xray/config.json "$work/before-move-xray"
  identities "$db" | cmp - "$work/before-move-identities"
  curl -fsS -b "$work/cookies" "$move_link_endpoint" | jq -er .link | cmp - "$work/before-move-link"
  curl -fsS "$api/sub/$move_token?client=karing" | jq -e --arg ip "$dest_ip" \
    'any(.outbounds[]; .type == "mieru" and .server == $ip)' >/dev/null
  echo 'Migration restore retained the destination IP, private administration, subscription URL and original REALITY identity'

  identities "$db" > "$work/before-tuning-identities"
  jq -S . "$config" > "$work/before-tuning-settings"
  cp /etc/xray/config.json "$work/before-tuning-xray"
  rm -f -- "$marker"
  printf 'allow\n' > "$mode"
  curl -sS --max-time 40 -b "$work/cookies" -H "X-CSRF-Token: $csrf" -H 'Content-Type: application/json' \
    --data '{"tcpKeepAliveIdle":123}' -o "$work/tune-response.json" -w '%{http_code}' \
    "$api/api/settings/vless/tuning" > "$work/tune-status" &
  operation_pid=$!
  assert_waiting_operation
  wait "$operation_pid"
  [[ $(cat "$work/tune-status") == 409 ]]
  jq -e '.rolledBack' "$work/tune-response.json" >/dev/null
  cmp /etc/xray/config.json "$work/before-tuning-xray"
  jq -S . "$config" | cmp - "$work/before-tuning-settings"
  identities "$db" | cmp - "$work/before-tuning-identities"
  systemctl is-active --quiet xray

  api_write --data '{"tcpKeepAliveIdle":124}' "$api/api/settings/vless/tuning" |
    jq -e '.ok and .xrayRestarted' >/dev/null
  api_write --data '{"tcpKeepAliveIdle":124}' "$api/api/settings/vless/tuning" |
    jq -e '.ok and (.xrayRestarted == false)' >/dev/null
  identities "$db" | cmp - "$work/before-tuning-identities"
  unit_identity caddy-naive mita | cmp - "$work/before-exclusive-other-pids"
  echo 'Targeted tuning kept HTTP responsive, rolled back startup failure and skipped restart on a repeated setting'

  log_route="$api/api/settings/vless/log-level"
  cp /etc/xray/config.json "$work/before-log-xray"
  jq -S . "$config" > "$work/before-log-settings"
  curl -fsS -b "$work/cookies" "$api/api/users/$(sqlite3 "$db" "SELECT id FROM users WHERE username='fixture-a';")/sub-link" |
    jq -er '.link' > "$work/before-log-subscription"
  status=$(api_write --no-fail -o "$work/xray-log-invalid.json" -w '%{http_code}' \
    --data '{"logLevel":"trace"}' "$log_route")
  [[ $status == 400 ]]
  status=$(api_write --no-fail -o "$work/xray-log-failed.json" -w '%{http_code}' \
    --data '{"logLevel":"debug"}' "$log_route")
  [[ $status == 409 ]]
  jq -e '.rolledBack and .settingsRestored' "$work/xray-log-failed.json" >/dev/null
  cmp /etc/xray/config.json "$work/before-log-xray"
  jq -S . "$config" | cmp - "$work/before-log-settings"
  systemctl is-active --quiet xray

  api_write --data '{"logLevel":"error"}' "$log_route" |
    jq -e '.ok and .logLevel == "error" and .xrayRestarted' >/dev/null
  unit_identity xray > "$work/after-log-xray-unit"
  api_write --data '{"logLevel":"error"}' "$log_route" |
    jq -e '.ok and (.xrayRestarted == false)' >/dev/null
  api_write --data '{}' "$api/api/settings/vless/rebuild" |
    jq -e '.ok and .skipped == "unchanged"' >/dev/null
  unit_identity xray | cmp - "$work/after-log-xray-unit"
  jq -e '.log.loglevel == "error"' /etc/xray/config.json >/dev/null
  jq -S 'del(.log)' "$work/before-log-xray" > "$work/before-log-transport"
  jq -S 'del(.log)' /etc/xray/config.json | cmp - "$work/before-log-transport"
  identities "$db" | cmp - "$work/before-tuning-identities"
  curl -fsS -b "$work/cookies" "$api/api/users/$(sqlite3 "$db" "SELECT id FROM users WHERE username='fixture-a';")/sub-link" |
    jq -er '.link' | cmp - "$work/before-log-subscription"
  unit_identity caddy-naive mita | cmp - "$work/before-exclusive-other-pids"
  api_write --data '{"logLevel":"warning"}' "$log_route" | jq -e '.ok' >/dev/null
  echo 'Xray log level rolled back startup failure, survived rebuild, and preserved VPN identities and other services'

  unit_identity mita > "$work/profile-mita-unit"
  profile_api="$api/api/settings/vless"
  # Previous scenarios share this VM. Give the profile scenario its own start budget.
  systemctl reset-failed xray
  link_endpoint="$api/api/users/$(sqlite3 "$db" "SELECT id FROM users WHERE username='fixture-a';")/sub-link"
  fixture_token=$(sqlite3 "$db" "SELECT sub_token FROM users WHERE username='fixture-a';")
  user_uuid=$(sqlite3 "$db" "SELECT vless_uuid FROM users WHERE username='fixture-a';")
  fixture_sub="$api/sub/$fixture_token"
  curl -fsS -b "$work/cookies" "$link_endpoint" | jq -er .link > "$work/profile-sub-before"
  read_profile() { curl -fsS -b "$work/cookies" "$profile_api"; }
  karing_profiles() { curl -fsS "$fixture_sub?client=karing" | jq -c '[.outbounds[] | select(.type == "vless") | if .transport.type == "xhttp" then "xhttp" else "reality" end]'; }
  expect_profile_status() {
    local expected=$1 route=$2 payload=$3
    local actual
    actual=$(api_write --no-fail -o "$work/profile-error.json" -w '%{http_code}' --data "$payload" "$profile_api/$route")
    if [[ $actual != "$expected" ]]; then
      jq '{error, rolledBack, settingsRestored}' "$work/profile-error.json" >&2
      return 1
    fi
  }
  expect_profile_status 409 reality '{"enabled":false}'
  expect_profile_status 400 xhttp '{"enabled":true,"port":3000}'
  expect_profile_status 400 xhttp '{"enabled":"true"}'
  cp /etc/xray/config.json "$work/pre-xhttp-xray.json"
  cp /etc/caddy-naive/Caddyfile "$work/pre-xhttp-Caddyfile"
  jq -S . "$config" > "$work/pre-xhttp-settings"
  # One start in the interval: the injected failed candidate leaves none for rollback.
  mkdir -p /run/systemd/system/xray.service.d
  printf '[Unit]\nStartLimitIntervalSec=10s\nStartLimitBurst=1\n' > /run/systemd/system/xray.service.d/90-profile-test.conf
  systemctl daemon-reload
  systemctl reset-failed xray
  expect_profile_status 409 xhttp '{"enabled":true,"path":"/xhttp_rejected_profile"}'
  rm /run/systemd/system/xray.service.d/90-profile-test.conf
  systemctl daemon-reload
  systemctl reset-failed xray
  jq -e '.rolledBack and .settingsRestored' "$work/profile-error.json" >/dev/null
  cmp "$work/pre-xhttp-xray.json" /etc/xray/config.json
  cmp "$work/pre-xhttp-Caddyfile" /etc/caddy-naive/Caddyfile
  jq -S . "$config" | cmp - "$work/pre-xhttp-settings"
  [[ $(karing_profiles) == '["reality"]' ]]
  systemctl is-active --quiet xray
  systemctl is-active --quiet caddy-naive

  api_write --data '{"enabled":true,"path":"/xhttp_managed_profile"}' "$profile_api/xhttp" |
    jq -e '.ok and .enabled and .xrayRestarted and .caddyReloaded' >/dev/null
  [[ $(karing_profiles) == '["reality","xhttp"]' ]]
  unit_identity caddy-naive xray > "$work/profile-both-units"
  api_write --data '{"enabled":true,"path":""}' "$profile_api/xhttp" |
    jq -e '.path == "/xhttp_managed_profile" and (.xrayRestarted == false) and (.caddyReloaded == false)' >/dev/null
  unit_identity caddy-naive xray | cmp - "$work/profile-both-units"

  unit_identity caddy-naive > "$work/profile-caddy-unit"
  # The update began with a pre-profile database. Keep both legacy users on
  # both inbounds until an administrator changes their selection.
  fixture_id=$(sqlite3 "$db" "SELECT id FROM users WHERE username='fixture-a';")
  legacy_uuid=$(sqlite3 "$db" "SELECT vless_uuid FROM users WHERE username='restore-fixture';")
  [[ $(sqlite3 "$db" "SELECT count(*) FROM users WHERE id='$fixture_id' AND vlessProfiles IS NULL;") == 1 ]]
  profile_write() {
    api_write -X PUT --data "$1" "$api/api/users/$fixture_id"
  }
  wait_profile_apply() {
    for _ in {1..100}; do
      if curl -fsS --max-time 2 -b "$work/cookies" "$api/api/apply-status" |
        jq -e '(.running == false) and .xrayOk and .caddyOk' >/dev/null; then return; fi
      sleep 0.25
    done
    echo 'Profile change did not reach Xray' >&2
    return 1
  }
  uuid_profiles() {
    jq -c --arg uuid "$1" '[.inbounds[] | select(any(.settings.clients[]?; .id == $uuid)) | .tag]' /etc/xray/config.json
  }
  [[ $(uuid_profiles "$user_uuid") == '["vless-reality-in","vless-xhttp-in"]' ]]
  [[ $(uuid_profiles "$legacy_uuid") == '["vless-reality-in","vless-xhttp-in"]' ]]
  systemctl reset-failed xray
  profile_write '{"vlessProfiles":["reality"]}' | jq -e '.vlessProfiles == ["reality"]' >/dev/null
  wait_profile_apply
  [[ $(karing_profiles) == '["reality"]' ]]
  [[ $(uuid_profiles "$user_uuid") == '["vless-reality-in"]' ]]
  curl -fsS -b "$work/cookies" "$api/api/users/$fixture_id/config/vless" | jq -e '.link | startswith("vless://")' >/dev/null
  [[ $(curl -sS -b "$work/cookies" -o /dev/null -w '%{http_code}' "$api/api/users/$fixture_id/config/vless-xhttp") == 409 ]]

  invalid_status=$(api_write --no-fail -X PUT --data '{"vlessProfiles":[]}' -o "$work/user-profile-error.json" \
    -w '%{http_code}' "$api/api/users/$fixture_id")
  [[ $invalid_status == 400 ]]
  profile_write '{}' | jq -e '.vlessProfiles == ["reality"]' >/dev/null
  wait_profile_apply

  profile_write '{"vlessProfiles":["xhttp"]}' | jq -e '.vlessProfiles == ["xhttp"]' >/dev/null
  wait_profile_apply
  [[ $(karing_profiles) == '["xhttp"]' ]]
  [[ $(uuid_profiles "$user_uuid") == '["vless-xhttp-in"]' ]]
  [[ $(uuid_profiles "$legacy_uuid") == '["vless-reality-in","vless-xhttp-in"]' ]]
  [[ $(curl -sS -b "$work/cookies" -o /dev/null -w '%{http_code}' "$api/api/users/$fixture_id/config/vless") == 409 ]]
  curl -fsS -b "$work/cookies" "$api/api/users/$fixture_id/config/vless-xhttp" | jq -e '.link | contains("type=xhttp")' >/dev/null
  curl -fsS "$fixture_sub?client=shadowrocket" | base64 -d > "$work/user-profile-uris"
  grep -F "$user_uuid" "$work/user-profile-uris" | grep -q 'type=xhttp'
  if grep -F "$user_uuid" "$work/user-profile-uris" | grep -q 'security=reality'; then exit 1; fi

  profile_write '{"vlessProfiles":["xhttp","reality"]}' | jq -e '.vlessProfiles == ["reality","xhttp"]' >/dev/null
  wait_profile_apply
  [[ $(karing_profiles) == '["reality","xhttp"]' ]]
  [[ $(uuid_profiles "$user_uuid") == '["vless-reality-in","vless-xhttp-in"]' ]]
  profile_write '{"vlessProfiles":null}' | jq -e '.vlessProfiles == null' >/dev/null
  wait_profile_apply
  unit_identity caddy-naive | cmp - "$work/profile-caddy-unit"
  identities "$db" | cmp - "$work/before-tuning-identities"
  curl -fsS -b "$work/cookies" "$link_endpoint" | jq -er .link | cmp - "$work/profile-sub-before"
  systemctl reset-failed xray
  echo 'Per-user VLESS profiles changed both live inbounds and subscription formats while legacy access, UUIDs and URLs stayed intact'


  api_write --data '{"enabled":false}' "$profile_api/reality" |
    jq -e '.ok and (.enabled == false) and .xrayRestarted and (.caddyReloaded == false)' >/dev/null
  unit_identity caddy-naive | cmp - "$work/profile-caddy-unit"
  read_profile | jq -e '(.realityEnabled == false) and .xhttp.enabled' >/dev/null
  jq -e --arg uuid "$user_uuid" '
    (.inbounds[] | select(.tag == "vless-reality-in") | .settings.clients == []) and
    (.inbounds[] | select(.tag == "vless-xhttp-in") | .settings.clients | any(.id == $uuid))
  ' /etc/xray/config.json >/dev/null
  [[ $(karing_profiles) == '["xhttp"]' ]]
  curl -fsS "$fixture_sub?client=shadowrocket" | base64 -d > "$work/profile-uris"
  grep -F "$user_uuid" "$work/profile-uris" | grep -q 'type=xhttp'
  if grep -F "$user_uuid" "$work/profile-uris" | grep -q 'security=reality'; then exit 1; fi
  expect_profile_status 409 xhttp '{"enabled":false}'
  api_write --data '{"enabled":true}' "$profile_api/reality" | jq -e '.ok and .enabled' >/dev/null
  [[ $(karing_profiles) == '["reality","xhttp"]' ]]
  api_write --data '{"enabled":false}' "$profile_api/xhttp" | jq -e '.ok and (.enabled == false)' >/dev/null
  [[ $(karing_profiles) == '["reality"]' ]]
  identities "$db" | cmp - "$work/before-tuning-identities"
  curl -fsS -b "$work/cookies" "$link_endpoint" | jq -er .link | cmp - "$work/profile-sub-before"
  unit_identity mita | cmp - "$work/profile-mita-unit"
  cmp /etc/xray/config.json "$work/pre-xhttp-xray.json"
  echo 'VLESS profile management rolled back a failed XHTTP activation and preserved UUIDs, subscriptions and the REALITY keys'

  systemctl reset-failed xray
  unit_identity xray caddy-naive > "$work/pre-named-units"
  expect_profile_status 400 profiles '{"action":"create","name":"Reserved","type":"reality","port":10085}'
  expect_profile_status 400 profiles '{"action":"create","name":"Reserved","type":"xhttp","port":11443,"path":"/xhttp_managed_profile"}'
  named_write() { api_write --data "$1" "$profile_api/profiles"; }
  reality_id=$(named_write '{"action":"create","name":"REALITY branch","type":"reality","port":18443}' |
    jq -er 'select((.xrayRestarted == false) and (.caddyReloaded == false)) |
      .namedProfiles[] | select(.type == "reality" and (.enabled == false)) | .id')
  xhttp_id=$(named_write '{"action":"create","name":"XHTTP branch","type":"xhttp","port":11443,"path":"/xhttp_named_first"}' |
    jq -er '.namedProfiles[] | select(.type == "xhttp" and (.enabled == false)) | .id')
  unit_identity xray caddy-naive | cmp - "$work/pre-named-units"
  [[ $(karing_profiles) == '["reality"]' ]]
  expect_profile_status 400 profiles '{"action":"create","name":"reality branch","type":"xhttp","port":12443}'
  expect_profile_status 400 profiles '{"action":"create","name":"Conflicting port","type":"reality","port":11443}'

  named_update() {
    local id=$1 name=$2 port=$3 path=$4 enabled=$5
    jq -nc --arg id "$id" --arg name "$name" --argjson port "$port" --arg path "$path" --argjson enabled "$enabled" \
      '{action:"update",$id,$name,$port,$path,$enabled}'
  }
  named_write "$(named_update "$reality_id" 'REALITY branch' 18443 '' true)" |
    jq -e '.xrayRestarted and (.caddyReloaded == false)' >/dev/null
  named_write "$(named_update "$xhttp_id" 'XHTTP branch' 11443 '/xhttp_named_first' true)" |
    jq -e '.xrayRestarted and .caddyReloaded' >/dev/null
  [[ $(uuid_profiles "$user_uuid") == "[\"vless-reality-in\",\"$reality_id-in\",\"$xhttp_id-in\"]" ]]
  grep -F 'reverse_proxy h2c://127.0.0.1:11443' /etc/caddy-naive/Caddyfile >/dev/null
  curl -fsS "$fixture_sub?client=karing" | jq -e --arg uuid "$user_uuid" '
    any(.outbounds[]; .uuid == $uuid and .server_port == 18443 and .tls.reality.enabled) and
    any(.outbounds[]; .uuid == $uuid and .transport.path == "/xhttp_named_first")
  ' >/dev/null
  curl -fsS "$fixture_sub?client=shadowrocket" | base64 -d > "$work/named-vless-uris"
  grep -F "$user_uuid" "$work/named-vless-uris" | grep -q ':18443?'
  grep -F "$user_uuid" "$work/named-vless-uris" | grep -q 'xhttp_named_first'
  unit_identity xray caddy-naive > "$work/named-units"
  named_write "$(named_update "$reality_id" 'Renamed REALITY' 18443 '' true)" |
    jq -e '(.xrayRestarted == false) and (.caddyReloaded == false)' >/dev/null
  unit_identity xray caddy-naive | cmp - "$work/named-units"

  cp /etc/xray/config.json "$work/pre-named-rollback-xray"
  cp /etc/caddy-naive/Caddyfile "$work/pre-named-rollback-caddy"
  jq -S . "$config" > "$work/pre-named-rollback-settings"
  curl -fsS "$fixture_sub?client=karing" | jq -S '.outbounds' > "$work/pre-named-rollback-outbounds"
  expect_profile_status 409 profiles "$(named_update "$xhttp_id" 'XHTTP branch' 11443 '/xhttp_rejected_profile' true)"
  jq -e '.rolledBack and .settingsRestored' "$work/profile-error.json" >/dev/null
  cmp "$work/pre-named-rollback-xray" /etc/xray/config.json
  cmp "$work/pre-named-rollback-caddy" /etc/caddy-naive/Caddyfile
  jq -S . "$config" | cmp - "$work/pre-named-rollback-settings"
  curl -fsS "$fixture_sub?client=karing" | jq -S '.outbounds' | cmp - "$work/pre-named-rollback-outbounds"
  systemctl is-active --quiet xray
  systemctl is-active --quiet caddy-naive

  systemctl reset-failed xray
  named_write "$(named_update "$xhttp_id" 'XHTTP branch' 11443 '/xhttp_named_second' true)" |
    jq -e '.xrayRestarted and .caddyReloaded' >/dev/null
  profile_write '{"vlessProfiles":["xhttp"]}' | jq -e '.vlessProfiles == ["xhttp"]' >/dev/null
  wait_profile_apply
  [[ $(uuid_profiles "$user_uuid") == "[\"$xhttp_id-in\"]" ]]
  [[ $(karing_profiles) == '["xhttp"]' ]]
  jq -e --arg path '/xhttp_named_second' '.inbounds | any(.streamSettings.xhttpSettings.path == $path)' /etc/xray/config.json >/dev/null
  profile_write '{"vlessProfiles":null}' | jq -e '.vlessProfiles == null' >/dev/null
  wait_profile_apply
  # Match exact stable IDs in both the inbound ACL and the original subscription.
  systemctl reset-failed xray
  curl -fsS -b "$work/cookies" "$profile_api/profile-options" |
    jq -e --arg id "$reality_id" 'any(.[]; .id == $id and .name == "Renamed REALITY")' >/dev/null
  bad_profile_status=$(api_write --no-fail -X PUT \
    --data '{"vlessProfiles":{"profiles":["vf-000000000000"]}}' -o /dev/null -w '%{http_code}' "$api/api/users/$fixture_id")
  [[ $bad_profile_status == 400 ]]
  exact_reality=$(jq -nc --arg id "$reality_id" '{vlessProfiles:{profiles:[$id]}}')
  profile_write "$exact_reality" | jq -e --arg id "$reality_id" '.vlessProfiles.profiles == [$id]' >/dev/null
  wait_profile_apply
  [[ $(uuid_profiles "$user_uuid") == "[\"$reality_id-in\"]" ]]
  [[ $(uuid_profiles "$legacy_uuid") == "[\"vless-reality-in\",\"$reality_id-in\",\"$xhttp_id-in\"]" ]]
  curl -fsS "$fixture_sub?client=karing" | jq -e --arg uuid "$user_uuid" '
    [.outbounds[] | select(.type == "vless") | [.uuid,.server_port]] == [[$uuid,18443]]
  ' >/dev/null
  curl -fsS "$fixture_sub?client=shadowrocket" | base64 -d > "$work/exact-vless-uris"
  [[ $(grep -Fc "$user_uuid" "$work/exact-vless-uris") == 1 ]]
  grep -F "$user_uuid" "$work/exact-vless-uris" | grep -q ':18443?'
  [[ $(curl -sS -b "$work/cookies" -o /dev/null -w '%{http_code}' "$api/api/users/$fixture_id/config/vless") == 409 ]]
  curl -fsS -b "$work/cookies" "$api/api/users/$fixture_id/connection-diagnostics" |
    jq -e --arg id "$reality_id" 'any(.protocols[]; .name == $id and .listening and (.disabled == false))' >/dev/null
  profile_write '{}' | jq -e --arg id "$reality_id" '.vlessProfiles.profiles == [$id]' >/dev/null
  wait_profile_apply
  exact_mixed=$(jq -nc --arg id "$xhttp_id" '{vlessProfiles:{profiles:[$id,"reality"]}}')
  profile_write "$exact_mixed" |
    jq -e --arg id "$xhttp_id" '.vlessProfiles.profiles == ["reality",$id]' >/dev/null
  wait_profile_apply
  [[ $(uuid_profiles "$user_uuid") == "[\"vless-reality-in\",\"$xhttp_id-in\"]" ]]
  [[ $(karing_profiles) == '["reality","xhttp"]' ]]
  named_write "{\"action\":\"delete\",\"id\":\"$xhttp_id\"}" |
    jq -e '.xrayRestarted and .caddyReloaded' >/dev/null
  [[ $(uuid_profiles "$user_uuid") == '["vless-reality-in"]' ]]
  profile_write '{}' | jq -e --arg id "$xhttp_id" '.vlessProfiles.profiles == ["reality",$id]' >/dev/null
  wait_profile_apply
  profile_write '{"vlessProfiles":null}' | jq -e '.vlessProfiles == null' >/dev/null
  wait_profile_apply
  systemctl reset-failed xray
  named_write "{\"action\":\"delete\",\"id\":\"$reality_id\"}" |
    jq -e '.xrayRestarted and (.caddyReloaded == false) and .namedProfiles == []' >/dev/null
  [[ $(karing_profiles) == '["reality"]' ]]
  cmp /etc/xray/config.json "$work/pre-xhttp-xray.json"
  cmp /etc/caddy-naive/Caddyfile "$work/pre-xhttp-Caddyfile"
  identities "$db" | cmp - "$work/before-tuning-identities"
  curl -fsS -b "$work/cookies" "$link_endpoint" | jq -er .link | cmp - "$work/profile-sub-before"
  unit_identity mita | cmp - "$work/profile-mita-unit"
  echo 'Named VLESS profiles passed CRUD, transport permissions, live rollback and UUID/subscription checks'
  echo 'Exact VLESS selections preserved legacy access, UUIDs and URLs across restrictions and profile deletion'

)

(
  caddy=/usr/local/bin/caddy-naive
  original="$caddy.vertaflux-canary-real"
  [[ ! -e $original ]]
  mv -- "$caddy" "$original"
  trap 'mv -f -- "$original" "$caddy"' EXIT
  cat > "$caddy" <<EOF
#!/bin/bash
if [[ \${1:-} == validate ]]; then
  echo 'fixture rejected NaiveProxy port'
  echo 'unknown directive password=fixture-validator-secret' >&2
  exit 1
fi
exec '$original' "\$@"
EOF
  chmod 0755 "$caddy"
  cp /etc/caddy-naive/Caddyfile "$work/old-port-Caddyfile"
  jq -S . "$config" > "$work/old-port-settings"
  unit_identity caddy-naive mita xray > "$work/old-port-pids"
  status=$(curl -sS --max-time 15 -b "$work/cookies" -H "X-CSRF-Token: $csrf" -H 'Content-Type: application/json' \
    --data '{"port":18444}' -o "$work/port-response.json" -w '%{http_code}' "$api/api/settings/naive-port")
  [[ $status == 409 ]]
  jq -e '.error | contains("fixture rejected NaiveProxy port")' "$work/port-response.json" >/dev/null
  jq -e '.error | contains("unknown directive password=[REDACTED]") and
    (contains("fixture-validator-secret") | not)' "$work/port-response.json" >/dev/null
  cmp /etc/caddy-naive/Caddyfile "$work/old-port-Caddyfile"
  jq -S . "$config" | cmp - "$work/old-port-settings"
  unit_identity caddy-naive mita xray | cmp - "$work/old-port-pids"
  echo 'Rejected NaiveProxy port preserved useful stderr, masked credentials and kept the old Caddyfile and all VPN PIDs'
)

(
  cp "$config" "$work/recovery-settings"
  cp /etc/caddy-naive/Caddyfile "$work/recovery-Caddyfile"
  identities "$db" > "$work/recovery-identities"
  fixture_id=$(sqlite3 "$db" "SELECT id FROM users WHERE username='fixture-a';")
  fixture_token=$(sqlite3 "$db" "SELECT sub_token FROM users WHERE username='fixture-a';")
  link_endpoint="$api/api/users/$fixture_id/sub-link"
  curl -fsS -b "$work/cookies" "$link_endpoint" | jq -er .link > "$work/recovery-link"
  jq '.domain = "localhost" | .exposePanel = false' "$config" > "$work/recovery-incomplete"
  cat "$work/recovery-incomplete" > "$config"
  pm2 restart panel-naive-mieru >/dev/null
  login
  curl -fsS "$api/sub/$fixture_token?client=karing" |
    jq -e 'all(.outbounds[]; .type != "naive")' >/dev/null
  api_write --no-fail -X POST "$api/api/services/rebuild-all" |
    jq -e '(.caddyOk == false) and (.caddyError | contains("Public VPN address is missing"))' >/dev/null
  cmp "$work/recovery-Caddyfile" /etc/caddy-naive/Caddyfile
  [[ $(api_write --no-fail -o /dev/null -w '%{http_code}' --data '{"domain":"https://invalid.example.test/path"}' "$api/api/config") == 400 ]]
  api_write --data "$(jq -c '{domain,subBaseUrl,adminEmail}' "$work/recovery-settings")" "$api/api/config" |
    jq -e .ok >/dev/null
  curl -fsS "$api/sub/$fixture_token?client=karing" |
    jq -e --arg domain "$domain" 'any(.outbounds[]; .type == "naive" and .server == $domain and .tls.server_name == $domain)' >/dev/null
  curl -fsS -b "$work/cookies" "$link_endpoint" | jq -er .link | cmp - "$work/recovery-link"
  identities "$db" | cmp - "$work/recovery-identities"
  jq -e '.exposePanel == false' "$config" >/dev/null
  cmp "$work/recovery-Caddyfile" /etc/caddy-naive/Caddyfile
  echo 'Public domain recovery repaired Naive subscriptions and preserved existing routes, identities and links'
)
login

source "$root/tests/hy2-live-auth-canary.sh"
source "$root/tests/component-versions-canary.sh"
source "$root/tests/mieru-regressions-canary.sh"
