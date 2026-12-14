#!/usr/bin/env bash
set -euo pipefail

bin=$1
work=$2
mkdir -m 0700 "$work"
dns_pid= ca_pid= caddy_pid=
cleanup() {
  local status=$?
  for pid in "$caddy_pid" "$ca_pid" "$dns_pid"; do
    if [[ -n "$pid" ]]; then kill "$pid" 2>/dev/null || true; wait "$pid" || true; fi
  done
  if (( status )); then tail -n 40 "$work"/*.log >&2; fi
}
trap cleanup EXIT

domain=vpn.vertaflux.example.com
blocked=sub.vertaflux.example.com
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj '/CN=localhost' \
  -addext 'subjectAltName=DNS:localhost' \
  -keyout "$work/ca.key" -out "$work/ca.crt" 2>/dev/null
cat > "$work/pebble.json" <<EOF
{
  "pebble": {
    "listenAddress": "127.0.0.1:14000",
    "managementListenAddress": "127.0.0.1:15000",
    "certificate": "$work/ca.crt",
    "privateKey": "$work/ca.key",
    "httpPort": 18080,
    "tlsPort": 18443,
    "domainBlocklist": ["$blocked"],
    "certificateValidityPeriod": 30
  }
}
EOF
pebble-challtestsrv -http01= -https01= -tlsalpn01= -doh= -defaultIPv6= \
  -dns01=127.0.0.1:8053 -management=127.0.0.1:8055 > "$work/dns.log" 2>&1 & dns_pid=$!
PEBBLE_VA_NOSLEEP=1 PEBBLE_WFE_NONCEREJECT=0 \
  pebble -config "$work/pebble.json" -dnsserver 127.0.0.1:8053 > "$work/pebble.log" 2>&1 & ca_pid=$!
curl -fsS --noproxy '*' --cacert "$work/ca.crt" --retry 20 --retry-connrefused --retry-delay 1 \
  https://localhost:14000/dir >/dev/null
curl -fsS --noproxy '*' --cacert "$work/ca.crt" https://localhost:15000/roots/0 > "$work/issuer.crt"

file=$work/Caddyfile
cat > "$file" <<EOF
{
  admin off
  http_port 18080
  https_port 18443
  renew_interval 3s
  renewal_window_ratio 0.9
  cert_issuer acme {
    dir https://localhost:14000/dir
    test_dir https://localhost:14000/dir
    trusted_roots $work/ca.crt
    disable_tlsalpn_challenge
  }
}
$domain {
  respond "working TLS"
}
EOF
XDG_DATA_HOME="$work" "$bin" run --config "$file" --adapter caddyfile > "$work/caddy.log" 2>&1 & caddy_pid=$!
serial() {
  timeout 3 openssl s_client -connect 127.0.0.1:18443 -servername "$domain" \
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

cat >> "$file" <<EOF
$blocked {
  respond "pending TLS"
}
EOF
kill -USR1 "$caddy_pid"
for _ in {1..30}; do
  if grep -F 'could not get certificate from issuer' "$work/caddy.log" | grep -qF "$blocked"; then break; fi
  sleep 1
done
grep -F 'could not get certificate from issuer' "$work/caddy.log" | grep -F "$blocked" >/dev/null
[[ $(curl -fsS --noproxy '*' --cacert "$work/issuer.crt" --resolve "$domain:18443:127.0.0.1" \
  "https://$domain:18443/") == 'working TLS' ]]
echo 'After a rejected ACME order for a second domain, the original HTTPS endpoint still served a trusted certificate'
