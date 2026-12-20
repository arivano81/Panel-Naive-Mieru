#!/usr/bin/env bash
set -euo pipefail

bin=$1
work=$2
mkdir -m 0700 "$work"
dns_pid= ca_pid= caddy_pid= proxy_pid=
cleanup() {
  local status=$?
  for pid in "$caddy_pid" "$proxy_pid" "$ca_pid" "$dns_pid"; do
    if [[ -n "$pid" ]]; then kill "$pid" 2>/dev/null || true; wait "$pid" || true; fi
  done
  if (( status )); then tail -n 40 "$work"/*.log >&2; fi
}
trap cleanup EXIT

domain=vpn.vertaflux.example.com
blocked=sub.vertaflux.example.com
initial=manual.vertaflux.example.com
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj '/CN=localhost' \
  -addext 'subjectAltName=DNS:localhost' \
  -keyout "$work/ca.key" -out "$work/ca.crt" 2>/dev/null
cat > "$work/pebble.json" <<EOF
{
  "pebble": {
    "listenAddress": "127.0.0.1:14002",
    "managementListenAddress": "127.0.0.1:15000",
    "certificate": "$work/ca.crt",
    "privateKey": "$work/ca.key",
    "httpPort": 28086,
    "tlsPort": 28446,
    "domainBlocklist": ["$blocked"],
    "certificateValidityPeriod": 120
  }
}
EOF
pebble-challtestsrv -http01= -https01= -tlsalpn01= -doh= -defaultIPv6= \
  -dns01=127.0.0.1:8053 -management=127.0.0.1:8055 > "$work/dns.log" 2>&1 & dns_pid=$!
PEBBLE_VA_NOSLEEP=1 PEBBLE_WFE_NONCEREJECT=0 PEBBLE_AUTHZREUSE=0 \
  pebble -config "$work/pebble.json" -dnsserver 127.0.0.1:8053 > "$work/pebble.log" 2>&1 & ca_pid=$!
node "$(dirname "${BASH_SOURCE[0]}")/pebble-without-ari.js" "$work" > "$work/ari.log" 2>&1 & proxy_pid=$!
curl -fsS --noproxy '*' --cacert "$work/ca.crt" --retry 20 --retry-connrefused --retry-delay 1 \
  https://localhost:14000/dir >/dev/null
curl -fsS --noproxy '*' --cacert "$work/ca.crt" https://localhost:15000/roots/0 > "$work/issuer.crt"

file=$work/Caddyfile
cat > "$file" <<EOF
{
  admin off
  http_port 28086
  https_port 28446
  renew_interval 3s
  renewal_window_ratio 0.98
  cert_issuer acme {
    dir https://localhost:14000/dir
    test_dir https://localhost:14000/dir
    trusted_roots $work/ca.crt
    disable_tlsalpn_challenge
  }
}
:28446, $domain {
  tls {
    issuer acme {
      dir https://localhost:14000/dir
      test_dir https://localhost:14000/dir
      email ops@vertaflux.example.com
      trusted_roots $work/ca.crt
      disable_tlsalpn_challenge
    }
  }
  respond "working TLS"
}
EOF
XDG_CONFIG_HOME="$work" XDG_DATA_HOME="$work" "$bin" run --config "$file" --adapter caddyfile > "$work/caddy.log" 2>&1 & caddy_pid=$!
serial() {
  timeout 3 openssl s_client -connect 127.0.0.1:28446 -servername "$domain" \
    -verify_hostname "$domain" -verify_return_error -CAfile "$work/issuer.crt" </dev/null 2>/dev/null |
    openssl x509 -noout -serial 2>/dev/null
}
wait_for_new_serial() {
  local previous=$1 observed
  for _ in {1..45}; do
    if observed=$(serial) && [[ -n "$observed" && "$observed" != "$previous" ]]; then
      printf '%s\n' "$observed"
      return
    fi
    sleep 1
  done
  return 1
}
original=$(wait_for_new_serial '')
wait_for_new_serial "$original" >/dev/null
echo 'Caddy issued and renewed certificates through isolated ACME, with a different verified serial served over TLS'

# Pause normal renewal for the managed reissue test so a change of serial can
# only be attributed to the administrator's operation.
sed -i 's/renewal_window_ratio 0.98/renewal_window_ratio 0.05/' "$file"
kill -USR1 "$caddy_pid"
sleep 10
NODE_EXTRA_CA_CERTS="$work/issuer.crt" node "$(dirname "${BASH_SOURCE[0]}")/caddy-managed-tls-canary.js" \
  "$bin" "$work" "$caddy_pid" "$domain"

curl -fsS --noproxy '*' -d "{\"host\":\"$initial\"}" http://127.0.0.1:8055/set-servfail >/dev/null
cat >> "$file" <<EOF
$blocked {
  respond "pending TLS"
}
$initial {
  respond "manually issued TLS"
}
EOF
kill -USR1 "$caddy_pid"
for _ in {1..30}; do
  if grep -F 'could not get certificate from issuer' "$work/caddy.log" | grep -qF "$blocked"; then break; fi
  sleep 1
done
grep -F 'could not get certificate from issuer' "$work/caddy.log" | grep -F "$blocked" >/dev/null
[[ $(curl -fsS --noproxy '*' --cacert "$work/issuer.crt" --resolve "$domain:28446:127.0.0.1" \
  "https://$domain:28446/") == 'working TLS' ]]
echo 'After a rejected ACME order for a second domain, the original HTTPS endpoint still served a trusted certificate'

NODE_EXTRA_CA_CERTS="$work/issuer.crt" node "$(dirname "${BASH_SOURCE[0]}")/caddy-initial-tls-canary.js" \
  "$bin" "$work" "$caddy_pid" "$domain" "$initial" "$blocked"
