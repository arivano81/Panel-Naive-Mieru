#!/usr/bin/env bash
# Run inside the disposable systemd VM after the panel-only traffic check.
[[ ${VERTAFLUX_DISPOSABLE_GUEST:-} == 1 && $EUID == 0 ]]

old_sub=old-sub.vertaflux.test
next_sub=next-sub.vertaflux.test
printf '127.0.0.1 %s %s %s\n' "$next_domain" "$old_sub" "$next_sub" >> /etc/hosts

# Give Caddy the fixture CA's certificates in the normal managed storage
# layout. No domain-change step edits the generated Caddyfile or orders TLS.
seed_caddy_pair() {
  local host=$1 pem="$work/$1-managed.crt" private="$work/$1-managed.key"
  local dir="/var/lib/caddy/caddy/certificates/acme-v02.api.letsencrypt.org-directory/$host"
  openssl req -new -newkey rsa:2048 -nodes -subj "/CN=$host" \
    -keyout "$private" -out "$work/managed.csr" 2>/dev/null
  printf 'subjectAltName=DNS:%s\nextendedKeyUsage=serverAuth\n' "$host" > "$work/managed.ext"
  openssl x509 -req -in "$work/managed.csr" -CA "$ca" -CAkey "$work/ca.key" -CAserial "$work/ca.srl" \
    -days 3 -extfile "$work/managed.ext" -out "$pem" 2>/dev/null
  install -d -o caddy -g caddy -m 0700 "$dir"
  install -o caddy -g caddy -m 0600 "$pem" "$dir/$host.crt"
  install -o caddy -g caddy -m 0600 "$private" "$dir/$host.key"
  jq -nc --arg host "$host" '{sans:[$host],issuer_data:{}}' > "$work/managed-tls.json"
  install -o caddy -g caddy -m 0600 "$work/managed-tls.json" "$dir/$host.json"
}
for host in "$domain" "$next_domain" "$old_sub" "$next_sub"; do seed_caddy_pair "$host"; done

fingerprint() { openssl x509 -in "$work/$1-managed.crt" -noout -fingerprint -sha256 | cut -d= -f2; }

federation_token=$(openssl rand -hex 24)
jq -nc --arg subBaseUrl "https://$old_sub" --arg federationToken "$federation_token" \
  '{$subBaseUrl,$federationToken}' | write_api --data @- "$api/api/config" | jq -e .ok >/dev/null

subscription_url() { printf 'https://%s/sub/%s' "$1" "$token"; }
tls_get() {
  curl -fsS --noproxy '*' --cacert "$ca" --max-time 10 "$@"
}
for _ in {1..20}; do
  if tls_get "$(subscription_url "$old_sub")?client=karing" >/dev/null 2>&1 &&
     proxy_curl naive --max-time 2 "http://$origin_ip:$origin_port/ping" >/dev/null 2>&1; then break; fi
  sleep 0.25
done
xhttp_socks=19241
jq --argjson port "$xhttp_socks" --arg pin "$(fingerprint "$domain")" '
  .inbounds[0].port = $port | .outbounds[0].streamSettings.tlsSettings.pinnedPeerCertSha256 = $pin
' "$work/client-xray-19237.json" > "$work/managed-xhttp-client.json"
/usr/local/bin/xray run -config "$work/managed-xhttp-client.json" > "$work/client-managed-xhttp.log" 2>&1 &
pids+=("$!")
tls_get -D "$work/old-sub.headers" "$(subscription_url "$old_sub")?client=karing" > "$work/old-sub.json"
etag=$(sed -n 's/^[Ee][Tt][Aa][Gg]: \(.*\)\r$/\1/p' "$work/old-sub.headers")
[[ -n "$etag" ]]
cp "$config" "$work/domain-old-panel"
cp "$caddy" "$work/domain-old-caddy"
sha256sum "$xray" "$hy2" > "$work/domain-vpn-config.sha256"
services > "$work/domain-services"
identities | sha256sum > "$work/domain-users.sha256"

jq -nc --arg subBaseUrl "https://$next_sub" '{domain:"uncovered.vertaflux.test",$subBaseUrl}' > "$work/bad-domain.json"
status=$(curl -sS -b "$work/cookies" -H "X-CSRF-Token: $csrf" -H 'Content-Type: application/json' \
  --data @"$work/bad-domain.json" -o "$work/bad-domain-response" -w '%{http_code}' "$api/api/config")
[[ $status == 409 ]]
jq -e '.code == "HY2_TLS_DOMAIN_UNVERIFIED"' "$work/bad-domain-response" >/dev/null
cmp "$config" "$work/domain-old-panel"
cmp "$caddy" "$work/domain-old-caddy"
services | cmp - "$work/domain-services"

rm -f -- "$work/send-during" "$work/send-after"
stream_pids=()
for route in "${routes[@]}"; do
  proxy_curl "$route" --retry 5 --retry-all-errors --retry-delay 1 --max-time 3 \
    "http://$origin_ip:$origin_port/ping" >/dev/null
  proxy_curl "$route" --no-buffer --max-time 90 "http://$origin_ip:$origin_port/domain-change/$route" \
    > "$work/stream-$route" 2> "$work/transfer-$route.log" &
  stream_pids+=("$!"); pids+=("$!")
done
await_phase before
touch "$work/send-during"
await_phase during

jq -nc --arg domain "$next_domain" --arg subBaseUrl "https://$next_sub" \
  '{$domain,$subBaseUrl}' | write_api --data @- "$api/api/config" |
  jq -e '.ok and (.hysteriaRestarted != true)' >/dev/null
touch "$work/send-after"
for i in "${!routes[@]}"; do
  route=${routes[i]}
  if wait "${stream_pids[i]}"; then
    grep -v '^tick$' "$work/stream-$route" | cmp - <(printf 'before\nduring\nafter\n')
    echo "Live $route stream survived the VPN and subscription domain change"
  else
    status=$?
    # A Caddy reload can close an established HTTP/2 stream while the
    # process remains active. Require the replacement profile to work below.
    if [[ ( $route == naive || $route == xhttp ) && ( $status == 18 || $status == 56 || $status == 92 ) ]]; then
      echo "Live $route stream required reconnection after the Caddy reload (curl $status)"
    else
      echo "Unexpected domain-change interruption on $route (curl $status)" >&2
      exit "$status"
    fi
  fi
done
services | cmp - "$work/domain-services"
sha256sum --quiet -c "$work/domain-vpn-config.sha256"
identities | sha256sum | cmp - "$work/domain-users.sha256"
link | cmp - <(printf '%s\n' "$(subscription_url "$next_sub")")
jq -e --arg vpn "$next_domain" --arg sub "https://$next_sub" \
  '.domain == $vpn and .subBaseUrl == $sub and (.exposePanel == false)' "$config" >/dev/null

tls_get --retry 5 --retry-all-errors --retry-delay 1 -D "$work/new-sub.headers" -H "If-None-Match: $etag" \
  "$(subscription_url "$next_sub")?client=karing" > "$work/new-sub.json"
new_etag=$(sed -n 's/^[Ee][Tt][Aa][Gg]: \(.*\)\r$/\1/p' "$work/new-sub.headers")
[[ -n "$new_etag" && $new_etag != "$etag" ]]
[[ $(tls_get -o /dev/null -w '%{http_code}' -H "If-None-Match: $new_etag" \
  "$(subscription_url "$next_sub")?client=karing") == 304 ]]

assert_outbounds() {
  jq -e --arg vpn "$next_domain" --arg uuid "$uuid" --arg path "$xhttp_path" --arg sni "$reality_name" '
    any(.outbounds[]; .type == "naive" and .server == $vpn and .tls.server_name == $vpn) and
    any(.outbounds[]; .type == "hysteria2" and .server == $vpn and .tls.server_name == $vpn) and
    any(.outbounds[]; .type == "vless" and .server == $vpn and .uuid == $uuid and .tls.server_name == $sni and .tls.reality.enabled) and
    any(.outbounds[]; .type == "vless" and .server == $vpn and .uuid == $uuid and .tls.server_name == $vpn and
      .transport.type == "xhttp" and .transport.host == $vpn and .transport.path == $path)
  ' >/dev/null
}
assert_outbounds < "$work/new-sub.json"
jq -cS '.outbounds[] | select(.type == "mieru")' "$work/old-sub.json" |
  cmp - <(jq -cS '.outbounds[] | select(.type == "mieru")' "$work/new-sub.json")
tls_get "$(subscription_url "$next_sub")" | base64 -d > "$work/new-sub.uris"
jq -nc --arg email "$name@vertaflux.test" '{$email,format:"singbox"}' |
  tls_get -H "Authorization: Bearer $federation_token" -H 'Content-Type: application/json' --data @- \
  "https://$next_sub/api/federation/fetch" > "$work/new-fed.json"
assert_outbounds < "$work/new-fed.json"
jq -r '.uris[]' "$work/new-fed.json" > "$work/new-fed.uris"
cmp <(sort "$work/new-sub.uris") <(sort "$work/new-fed.uris")
grep -qF "$uuid@$next_domain:" "$work/new-sub.uris"
if grep -qF "$domain" "$work/new-sub.uris"; then
  echo 'A regenerated URI still uses the old VPN hostname' >&2
  exit 1
fi

[[ $(curl -sS --noproxy '*' --cacert "$ca" -o /dev/null -w '%{http_code}' \
  "https://$next_sub/api/config") == 404 ]]
curl -fsS -b "$work/cookies" "$api/api/users/export.xlsx" -o "$work/domain-users.xlsx"
node - "$work/domain-users.xlsx" "$(subscription_url "$next_sub")" <<'NODE'
const fs = require('node:fs');
const assert = require('node:assert/strict');
const [file, link] = process.argv.slice(2);
const yauzl = require('/opt/panel-naive-mieru/node_modules/yauzl');
yauzl.fromBuffer(fs.readFileSync(file), { lazyEntries: true }, (error, zip) => {
  if (error) throw error;
  let found = false;
  zip.on('entry', entry => {
    if (!entry.fileName.startsWith('xl/') || !entry.fileName.endsWith('.xml')) return zip.readEntry();
    zip.openReadStream(entry, (err, stream) => {
      if (err) throw err;
      let text = '';
      stream.setEncoding('utf8').on('data', chunk => { text += chunk; }).on('end', () => {
        found ||= text.includes(link);
        zip.readEntry();
      });
    });
  });
  zip.on('end', () => assert(found, 'XLSX must include the same subscription token at the new host'));
  zip.readEntry();
});
NODE

curl -fsS --max-time 10 --noproxy '' --proxy "https://$next_domain" --proxy-cacert "$ca" \
  --proxy-user "$name:$password" --proxy-http2 --proxytunnel "http://$origin_ip:$origin_port/ping" >/dev/null
jq --arg host "$next_domain" '.server = ($host+":" + (.server | split(":")[-1])) | .tls.sni = $host |
  .socks5.listen = "127.0.0.1:19238"' "$work/hy2-client.json" > "$work/next-hy2-client.json"
/usr/local/bin/hysteria client --config "$work/next-hy2-client.json" > "$work/client-next-hy2.log" 2>&1 &
pids+=("$!")
jq --arg host "$next_domain" --arg pin "$(fingerprint "$next_domain")" '
  .inbounds[0].port = 19239 | .outbounds[0].settings.vnext[0].address = $host |
  .outbounds[0].streamSettings |= (.tlsSettings.serverName = $host | .tlsSettings.pinnedPeerCertSha256 = $pin |
    .xhttpSettings.host = $host)' \
  "$work/client-xray-19237.json" > "$work/next-xhttp-client.json"
/usr/local/bin/xray run -config "$work/next-xhttp-client.json" > "$work/client-next-xhttp.log" 2>&1 &
pids+=("$!")
jq --arg host "$next_domain" '.inbounds[0].port = 19240 | .outbounds[0].settings.vnext[0].address = $host' \
  "$work/client-xray-19236.json" > "$work/next-reality-client.json"
/usr/local/bin/xray run -config "$work/next-reality-client.json" > "$work/client-next-reality.log" 2>&1 &
pids+=("$!")
for socks in 19238 19239 19240; do
  curl -fsS --noproxy '' --socks5-hostname "127.0.0.1:$socks" --retry 8 --retry-all-errors --retry-delay 1 \
    --max-time 3 "http://$origin_ip:$origin_port/ping" >/dev/null
done
echo 'Domain change preserved the accounts and token, refreshed TLS and ETags, and passed real Naive, Hysteria2, REALITY and XHTTP checks at the new hostname'
