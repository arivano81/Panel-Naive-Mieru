#!/usr/bin/env bash
# Sourced inside the disposable Hysteria2 systemd fixture, with sing-box available.
karing_user=karing-fixture
karing_password='test @/%:with+symbols'
origin_host=origin.vertaflux.test
origin_ip=198.51.100.42
origin_port=19092
ip address add "$origin_ip/32" dev lo
printf '127.0.0.1 %s\n%s %s\n' "$domain" "$origin_ip" "$origin_host" >> /etc/hosts

node - "$origin_ip" "$origin_port" <<'NODE' > "$work/hy2-karing-origin.log" 2>&1 &
const http = require('node:http');
const udp = require('node:dgram').createSocket('udp4');
const [host, port] = process.argv.slice(2);
http.createServer((_req, res) => res.end('karing-fixture-ok')).listen(Number(port), host);
udp.on('message', (message, remote) => udp.send(message, remote.port, remote.address));
udp.bind(Number(port), host);
NODE
children+=("$!")

karing_id=$(jq -nc --arg username "$karing_user" --arg password "$karing_password" \
  '{$username,$password,protocols:["hy2"]}' |
  api_write --data-binary @- "$api/api/users" | jq -er '.id')
wait_apply
sub_token=$(curl -fsS -b "$work/cookies" "$api/api/users/$karing_id/sub-link" | jq -er '.token')
curl -fsS -b "$work/cookies" "$api/api/users/$karing_id/config/universal" > "$work/karing-profile.json"
karing_sub="$api/sub/$sub_token"
curl -fsS -A 'Karing/1.2.26.2934 (Windows; sing-box 1.14.0)' "$karing_sub" > "$work/karing-subscription.json"
curl -fsS -A 'Karing/1.2.26.2920 (iOS; sing-box 1.13.0)' "$karing_sub" | jq -S . | cmp - <(jq -S . "$work/karing-subscription.json")
curl -fsS "$karing_sub?format=singbox" | jq -S . | cmp - <(jq -S . "$work/karing-subscription.json")
jq -S . "$work/karing-profile.json" | cmp - <(jq -S . "$work/karing-subscription.json")

karing_ping() {
  curl -fsS --noproxy '' --max-time 2 --socks5-hostname "127.0.0.1:$1" "http://$origin_host:$origin_port/"
}
wait_karing_ping() {
  local socks=$1 log=$2
  for _ in {1..16}; do
    if [[ $(karing_ping "$socks" 2>/dev/null || true) == karing-fixture-ok ]]; then return; fi
    sleep 0.25
  done
  tail -n 10 "$log" >&2
  return 1
}

profile_cursor=$(cursor)
for format in profile subscription; do
  config_file="$work/karing-$format.json"
  jq -e --arg domain "$domain" --argjson port "$hy_port" --arg auth "$karing_user:$karing_password" \
    '([.outbounds[] | select(.type == "hysteria2")]) as $hy2 |
     ($hy2 | length == 1) and
     any($hy2[]; .server == $domain and .server_port == $port and
       .password == $auth and .tls.enabled and .tls.server_name == $domain and (.tls.insecure == false)) and
     any(.outbounds[]; .type == "urltest" and (.outbounds | index($hy2[0].tag)) and
       .url == "https://www.gstatic.com/generate_204") and .route.final == "select"' "$config_file" >/dev/null
  "$sing" check -c "$config_file"
  echo "Karing $format: sing-box accepted the generated JSON"
  # Add a local test entry point and keep the latency probe inside the VM.
  jq --arg url "http://$origin_host:$origin_port/" '
    .inbounds = [{type:"mixed", listen:"127.0.0.1", listen_port:19020}] |
    (.outbounds[] | select(.type == "urltest").url) = $url' "$config_file" > "$work/karing-run.json"
  "$sing" run -c "$work/karing-run.json" > "$work/karing-$format.log" 2>&1 &
  karing_pid=$!
  children+=("$karing_pid")
  wait_karing_ping 19020 "$work/karing-$format.log"
  python3 - "$origin_host" "$origin_port" <<'PY'
import socket
import struct
import sys

target = sys.argv[1].encode('ascii')
port = int(sys.argv[2])
with socket.create_connection(('127.0.0.1', 19020), timeout=5) as control, \
        control.makefile('rb') as reply, socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as udp:
    control.sendall(b'\x05\x01\x00')
    assert reply.read(2) == b'\x05\x00'
    control.sendall(b'\x05\x03\x00\x01\x00\x00\x00\x00\x00\x00')
    assert reply.read(4) == b'\x05\x00\x00\x01'
    address, relay_port = struct.unpack('!4sH', reply.read(6))
    assert socket.inet_ntoa(address) in ('127.0.0.1', '0.0.0.0')
    payload = b'hy2-karing-udp-ok'
    udp.settimeout(8)
    udp.sendto(b'\x00\x00\x00\x03' + bytes([len(target)]) + target + struct.pack('!H', port) + payload,
               ('127.0.0.1', relay_port))
    response, _ = udp.recvfrom(1024)
    assert response.startswith(b'\x00\x00\x00') and response.endswith(payload)
PY
  kill -TERM "$karing_pid"
  wait "$karing_pid"
  echo "Karing $format: TCP and UDP probes reached the named fixture"
done

hy2_link=$(curl -fsS -b "$work/cookies" "$api/api/users/$karing_id/config/hy2" | jq -er '.link')
curl -fsS -A Shadowrocket "$karing_sub" | base64 -d | cut -d '#' -f 1 | grep -Fx "${hy2_link%%#*}" > /dev/null
jq -n --arg server "$hy2_link" '{$server,socks5:{listen:"127.0.0.1:19021"}}' > "$work/karing-uri.json"
"$hybin" client --config "$work/karing-uri.json" > "$work/karing-uri.log" 2>&1 &
children+=("$!")
wait_karing_ping 19021 "$work/karing-uri.log"
wait_hy2_log "$profile_cursor" "TCP request.*$karing_user~.*$origin_host:$origin_port" 10
wait_hy2_log "$profile_cursor" "UDP request.*$karing_user~.*$origin_host:$origin_port" 10
if grep -E "${karing_user}~.*\"reqAddr\":[[:space:]]*\":0\"" "$work/hy2-close-journal"; then
  echo 'A normal panel profile produced an empty Hysteria2 destination' >&2
  exit 1
fi
echo 'Karing profile: generated JSON, negotiated subscription and encoded URI connected with valid TCP/UDP destinations'

empty_cursor=$(cursor)
jq -n --arg server "$hy2_link" '{$server,tcpForwarding:[{listen:"127.0.0.1:19022",remote:":0"}]}' > "$work/karing-empty-control.json"
"$hybin" client --config "$work/karing-empty-control.json" > "$work/karing-empty-control.log" 2>&1 &
children+=("$!")
for _ in {1..30}; do
  if grep -Fq 'TCP forwarding listening' "$work/karing-empty-control.log"; then break; fi
  sleep 0.25
done
grep -Fq 'TCP forwarding listening' "$work/karing-empty-control.log"
curl -fsS --max-time 2 'http://127.0.0.1:19022/' >/dev/null 2>&1 || true
wait_hy2_log "$empty_cursor" 'TCP error.*"reqAddr":[[:space:]]*":0".*resolve error: lookup : no such host' 20
[[ $(karing_ping 19021) == karing-fixture-ok ]]
echo 'Karing destination control: an explicit client TCP target :0 reproduced the journal error on the same valid panel URI'
