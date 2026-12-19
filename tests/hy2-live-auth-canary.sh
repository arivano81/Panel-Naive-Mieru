#!/usr/bin/env bash
# Sourced by the disposable Debian VM test after the main update assertions.
(
  set -euo pipefail
  hybin=/usr/local/bin/hysteria
  hy_port=18448
  echo_port=19090
  fetch_hy2() {
    local url=$1 checksum=$2 destination=$3
    curl -fsSL --retry 3 "$url" -o "$destination"
    printf '%s  %s\n' "$checksum" "$destination" | sha256sum -c
    chmod 0755 "$destination"
  }
  manifest="$root/supply-chain/components.json"
  previous="$work/hysteria-previous"
  candidate="$work/hysteria-candidate"
  candidate_asset=$(jq -ce '.components[] | select(.name == "hysteria2") |
    .artifacts[] | select(.arch == "linux-amd64")' "$manifest")
  fetch_hy2 https://github.com/HyNetworks/hysteria/releases/download/app/v2.12.3/hysteria-linux-amd64 \
    8c7a68a906998b747a0db87586e364f995fbfddb95693ae6e2fdb68a6e920d3e "$previous"
  fetch_hy2 "$(jq -er '.url' <<< "$candidate_asset")" "$(jq -er '.sha256' <<< "$candidate_asset")" "$candidate"
  "$candidate" version >/dev/null
  install -m 0755 "$previous" "$hybin"
  id hysteria >/dev/null 2>&1 || useradd --system --user-group hysteria
  usermod -aG caddy hysteria
  install -d -m 0750 -o root -g hysteria /etc/hysteria
  install -m 0640 -o root -g hysteria "$work/tls.key" /etc/hysteria/fixture.key
  cat >/etc/hysteria/config.yaml <<EOF
listen: :$hy_port
tls:
  cert: /usr/local/share/ca-certificates/vertaflux-canary.crt
  key: /etc/hysteria/fixture.key
auth:
  type: userpass
  userpass:
    bootstrap: fixture-bootstrap-secret
trafficStats:
  listen: 127.0.0.1:9999
  secret: fixture-stats-secret
acl:
  inline:
    - direct(all)
EOF
  chown root:hysteria /etc/hysteria/config.yaml
  chmod 0640 /etc/hysteria/config.yaml
  cat >/etc/systemd/system/hysteria-server.service <<EOF
[Service]
User=hysteria
Group=hysteria
Environment=HYSTERIA_LOG_LEVEL=debug
ExecStart=$hybin server --config /etc/hysteria/config.yaml
EOF
  systemctl daemon-reload
  systemctl start hysteria-server
  bash "$panel/scripts/hy2-traffic-stop.sh"
  jq --argjson port "$hy_port" '.stack.hy2 = true | .hy2Port = $port' "$config" > "$work/hy2-config.json"
  cat "$work/hy2-config.json" > "$config"
  pm2 restart panel-naive-mieru
  login

  children=()
  trap 'for pid in "${children[@]}"; do kill "$pid" 2>/dev/null || true; done' EXIT
  node - "$work" "$echo_port" <<'NODE' > "$work/hy2-origin.log" 2>&1 &
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const [work, port] = process.argv.slice(2);
http.createServer((req, res) => {
  if (req.url === '/ping') return res.end('pong');
  if (req.url === '/download') return res.end(Buffer.alloc(2 * 1048576));
  if (req.url === '/upload') {
    req.resume();
    return req.on('end', () => res.end('ok'));
  }
  const id = /^\/hold\/([a-z-]+)$/.exec(req.url)?.[1];
  if (!id) { res.statusCode = 404; return res.end(); }
  res.writeHead(200, { 'Content-Length': Buffer.byteLength('begin\nafter\n') });
  res.write('begin\n');
  const timer = setInterval(() => {
    if (fs.existsSync(path.join(work, `hy2-release-${id}`))) res.end('after\n');
  }, 50);
  res.on('close', () => clearInterval(timer));
}).listen(Number(port), '127.0.0.1');
NODE
  children+=("$!")
  wait_apply() {
    for _ in {1..120}; do
      if curl -fsS --max-time 2 -b "$work/cookies" "$api/api/apply-status" |
        jq -e '(.running == false) and .servicesReloaded' >/dev/null; then return; fi
      sleep 0.25
    done
    echo 'Hysteria2 user apply did not complete successfully' >&2
    return 1
  }
  add_hy2() {
    jq -nc --arg user "$1" '{username:$user,password:"fixture-hy2-password",protocols:["hy2"]}' > "$work/hy2-user.json"
    api_write --data-binary "@$work/hy2-user.json" "$api/api/users" > "$work/hy2-$1.json"
    jq -e '.ok' "$work/hy2-$1.json" >/dev/null
    wait_apply
  }
  hy_pid() { systemctl show hysteria-server -p MainPID --value; }
  start_client() {
    local name=$1 socks=$2 client_bin=${3:-$hybin} ca=${4:-} server_name=${5:-$domain}
    jq -nc --arg server "127.0.0.1:$hy_port" --arg auth "$name:fixture-hy2-password" \
      --arg sni "$server_name" --arg listen "127.0.0.1:$socks" \
      --arg ca "$ca" '{$server,$auth,tls:({$sni} + if $ca == "" then {} else {$ca} end),socks5:{$listen}}' > "$work/hy2-client-$socks.json"
    "$client_bin" client --config "$work/hy2-client-$socks.json" > "$work/hy2-client-$socks.log" 2>&1 &
    children+=("$!")
    for _ in {1..24}; do
      if [[ $(curl -fs --noproxy '' --max-time 1 --socks5-hostname "127.0.0.1:$socks" "http://127.0.0.1:$echo_port/ping" || true) == pong ]]; then return; fi
      sleep 0.25
    done
    tail -n 8 "$work/hy2-client-$socks.log" >&2
    return 1
  }
  begin_stream() {
    local id=$1 socks=$2
    curl -fsS --noproxy '' --no-buffer --max-time 40 --socks5-hostname "127.0.0.1:$socks" \
      "http://127.0.0.1:$echo_port/hold/$id" > "$work/hy2-stream-$id" 2> "$work/hy2-stream-$id.log" &
    stream_pid=$!
    children+=("$stream_pid")
    for _ in {1..40}; do
      if grep -qx begin "$work/hy2-stream-$id"; then return; fi
      sleep 0.1
    done
    return 1
  }

  add_hy2 live-a
  start_client live-a 19010
  begin_stream legacy 19010
  legacy_stream=$stream_pid
  legacy_pid=$(hy_pid)
  add_hy2 live-b
  [[ $(hy_pid) != "$legacy_pid" ]]
  touch "$work/hy2-release-legacy"
  if wait "$legacy_stream" || grep -qx after "$work/hy2-stream-legacy"; then
    echo 'Expected legacy userpass reload to break the active stream' >&2; exit 1
  fi
  echo 'Legacy userpass: adding a second user restarted Hysteria2 and interrupted an active stream'

  if ! api_write --no-fail --data '{}' "$api/api/settings/hy2/live-auth" > "$work/hy2-activation.json" ||
      ! jq -e '.ok and .changed' "$work/hy2-activation.json" >/dev/null; then
    jq '{error, phase, rolledBack, rollbackError}' "$work/hy2-activation.json" >&2
    exit 1
  fi
  live_pid=$(hy_pid)
  [[ $live_pid != "$legacy_pid" && $live_pid -gt 0 ]]
  api_write --data '{}' "$api/api/settings/hy2/live-auth" | jq -e '.ok and (.changed == false)' >/dev/null
  start_client live-a 19011
  begin_stream keep 19011
  survivor=$stream_pid
  count_hy2_clients() {
    curl -fsS --max-time 20 -b "$work/cookies" "$api/api/users/$1/connection-diagnostics" |
      jq -er '.protocols[] | select(.name == "hy2").onlineClients'
  }
  live_id=$(jq -er '.id' "$work/hy2-live-a.json")
  [[ $(count_hy2_clients "$live_id") == 1 ]]
  start_client live-a 19018
  second_client=${children[-1]}
  [[ $(count_hy2_clients "$live_id") == 2 ]]
  kill "$second_client"
  echo "Hysteria2 diagnostics counted two authenticated clients sharing one source address"
  node - "$panel" <<'NODE' > "$work/hy2-import.xlsx"
const { writeWorkbook } = require(process.argv[2] + '/server/userExport');
writeWorkbook([{ name: 'Users', rows: [
  ['username', 'password', 'hysteria2'],
  ['live-c', 'fixture-hy2-password', 'TRUE'],
  ['live-d', '', 'TRUE'],
] }]).pipe(process.stdout);
NODE
  unit_identity caddy-naive mita xray > "$work/before-hy2-import-units"
  upload_hy2() {
    curl -fsS --max-time 10 -b "$work/cookies" -H "X-CSRF-Token: $csrf" \
      -H 'Content-Type: application/octet-stream' --data-binary "@$work/hy2-import.xlsx" \
      "$api/api/users/import/$1"
  }
  upload_hy2 preview | jq -e '.canConfirm and (.rows | length == 2)' >/dev/null
  [[ $(sqlite3 "$db" "SELECT count(*) FROM users WHERE username IN ('live-c', 'live-d');") == 0 ]]
  import_job=$(upload_hy2 commit | jq -er '.jobId')
  for _ in {1..100}; do
    curl -fsS --max-time 2 -b "$work/cookies" "$api/api/users/import/jobs/$import_job" > "$work/hy2-import-result"
    if jq -e '.status != "running"' "$work/hy2-import-result" >/dev/null; then break; fi
    sleep 0.25
  done
  jq -e '.status == "done" and .applied and (.rows | all(.status == "created"))' "$work/hy2-import-result" >/dev/null
  unit_identity caddy-naive mita xray | cmp - "$work/before-hy2-import-units"
  id=$(sqlite3 "$db" "SELECT id FROM users WHERE username='live-c';")
  token_c=$(sqlite3 "$db" "SELECT sub_token FROM users WHERE username='live-c';")
  curl -fsS --max-time 3 -b "$work/cookies" "$api/api/users/import/jobs/$import_job/report.xlsx" -o "$work/hy2-import-report.xlsx"
  unzip -p "$work/hy2-import-report.xlsx" xl/worksheets/_rels/sheet1.xml.rels > "$work/hy2-import-links"
  grep -Fq "/sub/$token_c" "$work/hy2-import-links"
  [[ $(hy_pid) == "$live_pid" ]]
  start_client live-c 19012
  begin_stream revoke 19012
  revoked=$stream_pid
  api_write -X PUT --data '{"expiry":"2000-01-01T00:00:00Z"}' "$api/api/users/$id" | jq -e '.ok' >/dev/null
  wait_apply
  touch "$work/hy2-release-revoke" "$work/hy2-release-keep"
  if wait "$revoked" || grep -qx after "$work/hy2-stream-revoke"; then
    echo 'Suspended client retained its active stream' >&2; exit 1
  fi
  wait "$survivor"
  printf 'begin\nafter\n' | cmp - "$work/hy2-stream-keep"
  [[ $(hy_pid) == "$live_pid" ]]
  status=$(curl -sS --noproxy '' --max-time 12 --socks5-hostname 127.0.0.1:19012 -o /dev/null -w '%{http_code}' \
    "http://127.0.0.1:$echo_port/ping" 2>/dev/null || true)
  [[ $status == 000 ]]
  echo 'Live auth: original stream survived the XLSX batch and suspension, the new user connected, and only the suspended user was disconnected'

  traffic_a() {
    curl -fsS --max-time 10 -b "$work/cookies" "$api/api/stats/users" |
      jq -ce '.users[] | select(.username == "live-a") | {hy2MB, uploadMB, downloadMB, usedMB}'
  }
  hy2_curl() {
    curl -fsS --noproxy '' --max-time 10 --socks5-hostname "127.0.0.1:$1" "http://127.0.0.1:$echo_port/$2" "${@:3}"
  }
  head -c 262144 /dev/zero > "$work/hy2-upload"
  hy2_curl 19011 upload --data-binary "@$work/hy2-upload" >/dev/null
  hy2_curl 19011 download -o /dev/null
  before=$(traffic_a)
  jq -e '.uploadMB >= 0.25 and .uploadMB < 0.5 and .downloadMB >= 2' <<< "$before" >/dev/null
  [[ $(traffic_a) == "$before" ]]
  id_a=$(jq -er '.id' "$work/hy2-live-a.json")
  api_write -X PUT --data '{"quotaMB":5}' "$api/api/users/$id_a" | jq -e '.ok' >/dev/null
  wait_apply
  # Pause the panel so the second download can only be saved by ExecStop.
  pm2 stop panel-naive-mieru
  hy2_curl 19011 download -o /dev/null
  systemctl restart hysteria-server
  pm2 restart panel-naive-mieru
  login
  after=$(traffic_a)
  jq -e --argjson before "$before" '.hy2MB >= ($before.hy2MB + 2) and .usedMB < 5' <<< "$after" >/dev/null || {
    echo "Hysteria2 counters discarded on restart: before=$before after=$after" >&2; exit 1;
  }
  start_client live-a 19013
  begin_stream quota 19013
  quota_stream=$stream_pid
  hy2_curl 19013 download -o /dev/null
  after_quota=$(traffic_a)
  jq -e --argjson after "$after" '.hy2MB >= ($after.hy2MB + 2) and .usedMB >= 5' <<< "$after_quota" >/dev/null
  wait_apply
  touch "$work/hy2-release-quota"
  if wait "$quota_stream" || grep -qx after "$work/hy2-stream-quota"; then
    echo 'Hysteria2 client retained its stream after exceeding its quota' >&2; exit 1
  fi
  systemctl restart hysteria-server
  traffic_a | jq -e --argjson before "$after_quota" '.hy2MB >= $before.hy2MB and .usedMB >= 5' >/dev/null
  start_client live-b 19019
  jq '.socks5.listen = "127.0.0.1:19015"' "$work/hy2-client-19013.json" > "$work/hy2-client-19015.json"
  assert_quota_rejected() {
    timeout 6 "$previous" client --config "$work/hy2-client-19015.json" > "$work/hy2-quota-rejected.log" 2>&1 || true
    grep -Fq 'authentication error, HTTP status code:' "$work/hy2-quota-rejected.log"
  }
  assert_quota_rejected
  echo 'Hysteria2 traffic: upload/download counted once, unsampled bytes saved during stop, quota enforced after both restarts'

  cp /etc/hysteria/config.yaml "$work/hy2-before-binary-update.yaml"
  identities "$db" > "$work/hy2-before-binary-identities"
  unit_identity caddy-naive mita xray pm2-root > "$work/hy2-before-binary-units"
  quota_before=$(traffic_a)
  id_b=$(jq -er '.id' "$work/hy2-live-b.json")
  subscription_b() {
    curl -fsS -b "$work/cookies" "$api/api/users/$id_b/sub-link" | jq -er '.link'
  }
  subscription_b > "$work/hy2-before-binary-link"

  replace_hy2() {
    local binary=$1 socks=$2 initial_pid
    initial_pid=$(hy_pid)
    systemctl stop hysteria-server
    install -m 0755 "$binary" "$hybin.new"
    mv -f "$hybin.new" "$hybin"
    cmp "$binary" "$hybin"
    systemctl start hysteria-server
    start_client live-b "$socks" "$previous"
    [[ $(hy_pid) != "$initial_pid" ]]
    hy2_curl "$socks" download -o "$work/hy2-binary-download"
    [[ $(stat -c '%s' "$work/hy2-binary-download") == 2097152 ]]
    assert_quota_rejected
    traffic_a | jq -e --argjson before "$quota_before" '.hy2MB >= $before.hy2MB and .usedMB >= $before.usedMB' >/dev/null
    cmp /etc/hysteria/config.yaml "$work/hy2-before-binary-update.yaml"
    identities "$db" | cmp - "$work/hy2-before-binary-identities"
    subscription_b | cmp - "$work/hy2-before-binary-link"
    unit_identity caddy-naive mita xray pm2-root | cmp - "$work/hy2-before-binary-units"
  }

  # Keep the upgrade clients separate from the Karing probes on 19020–19022.
  source "$root/tests/managed-component-canary.sh"
  managed_component_rollback hysteria2 hysteria2 "$hybin" hysteria-server.service
  start_client live-b 19039 "$previous"
  hy2_curl 19039 download -o "$work/hy2-managed-rollback-download"
  [[ $(stat -c '%s' "$work/hy2-managed-rollback-download") == 2097152 ]]
  managed_component_update hysteria2 hysteria2 "$hybin"
  cmp "$candidate" "$hybin"
  start_client live-b 19031 "$previous"
  hy2_curl 19031 download -o "$work/hy2-managed-download"
  [[ $(stat -c '%s' "$work/hy2-managed-download") == 2097152 ]]
  assert_quota_rejected
  cmp /etc/hysteria/config.yaml "$work/hy2-before-binary-update.yaml"
  identities "$db" | cmp - "$work/hy2-before-binary-identities"
  subscription_b | cmp - "$work/hy2-before-binary-link"
  unit_identity caddy-naive mita xray pm2-root | cmp - "$work/hy2-before-binary-units"
  echo 'Hysteria2 binary upgrade: previous client transferred data with unchanged legacy ACL, subscription and quota enforcement'
  replace_hy2 "$previous" 19032
  echo 'Hysteria2 rollback: restored previous binary, counters and exhausted quota survived, other services kept their PIDs'
  replace_hy2 "$candidate" 19033
  # The close canary uses this port for its peer with the newly pinned client.
  start_client live-b 19014

  source "$root/tests/hy2-quic-close-canary.sh"

  trap 'echo "Hysteria2 certificate fixture failed at line $LINENO" >&2; journalctl -u hysteria-server -u caddy-cert-watcher -n 25 --no-pager >&2' ERR
  # Caddy applies its own directory permissions elsewhere in the VM. Give
  # this fixture a traversable storage root and keep both files private.
  cert_dir="/var/lib/vertaflux-hy2-fixture/caddy/certificates/vertaflux-fixture/$domain"
  install -d -o caddy -g caddy -m 0755 "$cert_dir"
  cert="$cert_dir/$domain.crt"
  key="$cert_dir/$domain.key"
  install -o caddy -g caddy -m 0600 /usr/local/share/ca-certificates/vertaflux-canary.crt "$cert"
  install -o caddy -g caddy -m 0600 "$work/tls.key" "$key"
  sed -i "s|^  cert: .*|  cert: $cert|; s|^  key: .*|  key: $key|" /etc/hysteria/config.yaml
  # Cover replacing the watcher shipped by earlier versions.
  printf '[Service]\nType=oneshot\nExecStart=/bin/systemctl restart hysteria-server.service\n' \
    > /etc/systemd/system/caddy-cert-watcher.service
  bash "$panel/scripts/hy2-cert-access.sh" --install
  echo 'Hysteria2 certificate watcher installed in fixture'
  systemctl restart hysteria-server
  unit_identity caddy-naive mita hysteria-server xray > "$work/hy2-rotation-units"
  start_client live-b 19034
  begin_stream rotation 19034
  rotation_stream=$stream_pid
  next_domain=next-vpn.vertaflux.test
  openssl req -x509 -newkey rsa:2048 -nodes -days 3 -subj "/CN=$domain" \
    -addext "subjectAltName=DNS:$domain,DNS:$next_domain" -keyout "$work/hy2-renewed.key" -out "$work/hy2-renewed.crt" 2>/dev/null
  for file in "$cert" "$key"; do
    install -o caddy -g caddy -m 0600 "$work/hy2-renewed.${file##*.}" "$file.new"
    mv -f "$file.new" "$file"
  done
  for _ in {1..40}; do
    if runuser -u hysteria -- test -r "$cert" && runuser -u hysteria -- test -r "$key"; then break; fi
    sleep 0.25
  done
  runuser -u hysteria -- test -r "$key"
  if runuser -u nobody -- test -r "$key"; then
    echo 'The rotated key must remain private' >&2
    exit 1
  fi
  start_client live-b 19035 "$hybin" "$work/hy2-renewed.crt"
  touch "$work/hy2-release-rotation"
  wait "$rotation_stream"
  grep -qx after "$work/hy2-stream-rotation"
  unit_identity caddy-naive mita hysteria-server xray | cmp - "$work/hy2-rotation-units"
  subscription_b | cmp - "$work/hy2-before-binary-link"
  echo 'Hysteria2 served the replacement certificate without restarting or interrupting an existing stream'

  cp "$config" "$work/hy2-before-domain-panel.json"
  cp /etc/caddy-naive/Caddyfile "$work/hy2-before-domain-Caddyfile"
  cp /etc/hysteria/config.yaml "$work/hy2-before-domain.yaml"
  response=$(api_write --no-fail -o "$work/hy2-domain-rejected.json" -w '%{http_code}' \
    --data '{"domain":"uncovered.vertaflux.test"}' "$api/api/config")
  [[ $response == 409 ]]
  jq -e '.code == "HY2_TLS_DOMAIN_UNVERIFIED" and .tlsState == "candidate_missing"' "$work/hy2-domain-rejected.json" >/dev/null
  cmp "$config" "$work/hy2-before-domain-panel.json"
  cmp /etc/caddy-naive/Caddyfile "$work/hy2-before-domain-Caddyfile"
  subscription_b | cmp - "$work/hy2-before-binary-link"
  api_write --data "$(jq -nc --arg domain "$next_domain" '{$domain}')" "$api/api/config" | jq -e .ok >/dev/null
  token_b=$(sqlite3 "$db" "SELECT sub_token FROM users WHERE username='live-b';")
  curl -fsS "$api/sub/$token_b?client=karing" | jq -e --arg host "$next_domain" \
    'any(.outbounds[]; .type == "hysteria2" and .server == $host and .tls.server_name == $host)' >/dev/null
  start_client live-b 19036 "$hybin" "$work/hy2-renewed.crt" "$next_domain"
  cmp /etc/hysteria/config.yaml "$work/hy2-before-domain.yaml"
  subscription_b | cmp - "$work/hy2-before-binary-link"
  unit_identity caddy-naive mita hysteria-server xray | cmp - "$work/hy2-rotation-units"
  api_write --data "$(jq -nc --arg domain "$domain" '{$domain}')" "$api/api/config" | jq -e .ok >/dev/null
  echo 'Hysteria2 rejected a domain missing from SAN and issued working profiles for a covered domain without restarting VPN services'

  switch_domain=switch-vpn.vertaflux.test
  switch_dir="${cert_dir%/*/*}/second-issuer/$switch_domain"
  install -d -o caddy -g caddy -m 0755 "$switch_dir"
  openssl req -new -newkey rsa:2048 -nodes -subj "/CN=$switch_domain" \
    -keyout "$work/hy2-switch.key" -out "$work/hy2-switch.csr" 2>/dev/null
  printf 'subjectAltName=DNS:%s,DNS:%s\nextendedKeyUsage=serverAuth\n' "$switch_domain" "$domain" > "$work/hy2-switch.ext"
  openssl x509 -req -in "$work/hy2-switch.csr" -CA /usr/local/share/ca-certificates/vertaflux-canary.crt \
    -CAkey "$work/tls.key" -set_serial 42 -days 2 -extfile "$work/hy2-switch.ext" -out "$work/hy2-switch.crt" 2>/dev/null
  install -o caddy -g caddy -m 0600 "$work/hy2-switch.crt" "$switch_dir/$switch_domain.crt"
  install -o caddy -g caddy -m 0600 "$work/hy2-switch.key" "$switch_dir/$switch_domain.key"
  # Force systemd to reject only the candidate configuration and allow the previous one.
  printf '#!/bin/sh\n! grep -Fq -- "%s" /etc/hysteria/config.yaml\n' "$switch_dir" > /usr/local/bin/vf-reject-hy2-candidate
  chmod 0755 /usr/local/bin/vf-reject-hy2-candidate
  printf '[Service]\nExecStartPre=+/usr/local/bin/vf-reject-hy2-candidate\n' \
    > /etc/systemd/system/hysteria-server.service.d/90-fixture-reject.conf
  systemctl daemon-reload
  payload=$(jq -nc --arg domain "$switch_domain" '{$domain}')
  identities "$db" > "$work/hy2-switch-identities"
  unit_identity caddy-naive mita xray > "$work/hy2-switch-other-units"
  response=$(api_write --no-fail -o "$work/hy2-switch-rejected.json" -w '%{http_code}' \
    --data "$payload" "$api/api/config")
  [[ $response == 409 ]]
  jq -e '.rolledBack and (.error | contains("Hysteria2 rejected"))' "$work/hy2-switch-rejected.json" >/dev/null
  jq -e --arg domain "$domain" '.domain == $domain' "$config" >/dev/null
  cmp /etc/hysteria/config.yaml "$work/hy2-before-domain.yaml"
  cmp /etc/caddy-naive/Caddyfile "$work/hy2-before-domain-Caddyfile"
  subscription_b | cmp - "$work/hy2-before-binary-link"
  start_client live-b 19037 "$hybin" "$work/hy2-renewed.crt"
  unit_identity caddy-naive mita xray | cmp - "$work/hy2-switch-other-units"
  echo 'Hysteria2 certificate-path switch rolled back after an injected startup failure'
  rm /etc/systemd/system/hysteria-server.service.d/90-fixture-reject.conf
  systemctl daemon-reload

  api_write --data "$payload" "$api/api/config" | jq -e '.ok and .hysteriaRestarted' >/dev/null
  grep -F "cert: $switch_dir/$switch_domain.crt" /etc/hysteria/config.yaml >/dev/null
  grep -F "PathChanged=$switch_dir/$switch_domain.key" /etc/systemd/system/caddy-cert-watcher.path >/dev/null
  curl -fsS "$api/sub/$token_b?client=karing" | jq -e --arg host "$switch_domain" \
    'any(.outbounds[]; .type == "hysteria2" and .server == $host and .tls.server_name == $host)' >/dev/null
  start_client live-b 19038 "$hybin" /usr/local/share/ca-certificates/vertaflux-canary.crt "$switch_domain"
  subscription_b | cmp - "$work/hy2-before-binary-link"
  identities "$db" | cmp - "$work/hy2-switch-identities"
  unit_identity caddy-naive mita xray | cmp - "$work/hy2-switch-other-units"
  response=$(api_write --no-fail -o "$work/hy2-switch-return.json" -w '%{http_code}' \
    --data "$(jq -nc --arg domain "$domain" '{$domain}')" "$api/api/config")
  if [[ $response != 200 ]]; then
    jq -c '{error,code,tlsState,rolledBack}' "$work/hy2-switch-return.json" >&2
    exit 1
  fi
  jq -e .ok "$work/hy2-switch-return.json" >/dev/null
  echo 'Hysteria2 selected a trusted pair at a different Caddy path and served the new domain with unchanged subscriptions'
)
