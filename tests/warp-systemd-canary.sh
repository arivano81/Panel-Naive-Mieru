#!/usr/bin/env bash
set -euo pipefail

if [[ ${VERTAFLUX_DISPOSABLE_GUEST:-} != 1 || $EUID != 0 ||
      $(ps -p 1 -o comm=) != systemd || $(cat /etc/debian_version) != 13* ||
      -e /etc/wireguard/warp.conf || -e /etc/vertaflux/warp ]] ||
   command -v wgcf >/dev/null || ip link show warp >/dev/null 2>&1; then
  echo "This test requires a disposable Debian 13 VM without WARP" >&2
  exit 1
fi

apt-get install -y --no-install-recommends wireguard-tools openresolv iptables openssl
umask 077
work=$(mktemp -d)
namespace=vertaflux-warp-peer
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
script="$root/panel/scripts/warp_egress.sh"
export WARP_ENDPOINT_PORTS=2408 WARP_PERSIST=1
source <(sed '/^ACTION=/,$d' "$script")
WARP_SELF="$script"
chmod +x "$script"
cp /etc/hosts "$work/hosts"
cleanup() {
  local status=$?
  if (( status != 0 )); then
    journalctl -u wg-quick@warp --no-pager -n 40 || true
    cat "$work"/*.log 2>/dev/null || true
  fi
  warp_down || true
  for pid in "${api_pid:-}" "${http_pid:-}"; do
    [[ -z "$pid" ]] || kill "$pid" 2>/dev/null || true
  done
  ip netns del "$namespace" 2>/dev/null || true
  cp "$work/hosts" /etc/hosts
  rm -rf -- "$work"
}
trap cleanup EXIT

previous="$work/wgcf-2.3.0"
curl -fsSL --retry 3 --max-time 60 -o "$previous" \
  https://github.com/ViRb3/wgcf/releases/download/v2.3.0/wgcf_2.3.0_linux_amd64
echo "01614e38c0eb5f3405232e71cfaf02d64d4809e4988ad8f5a8071af16d193405  $previous" | sha256sum -c -
chmod +x "$previous"
ensure_packages
echo "$(wgcf_sha256 "$(wgcf_arch)")  /usr/local/bin/wgcf" | sha256sum -c -
cp /usr/local/bin/wgcf "$work/wgcf-candidate"

wg genkey > "$work/client.key"
wg genkey > "$work/peer.key"
ip netns add "$namespace"
ip link add warp-carrier type veth peer name peer-carrier netns "$namespace"
ip addr add 198.18.6.1/30 dev warp-carrier
ip link set warp-carrier up
ip -n "$namespace" addr add 198.18.6.2/30 dev peer-carrier
ip -n "$namespace" link set peer-carrier up
ip -n "$namespace" link set lo up
ip -n "$namespace" link add warp-peer type wireguard
ip netns exec "$namespace" wg set warp-peer private-key "$work/peer.key" listen-port 2408 \
  peer "$(wg pubkey < "$work/client.key")" allowed-ips 172.16.0.2/32
ip -n "$namespace" addr add 198.18.7.1/32 dev warp-peer
ip -n "$namespace" link set warp-peer up
ip -n "$namespace" route add 172.16.0.2/32 dev warp-peer
mkdir "$work/http"
echo 198.18.7.1 > "$work/http/index.html"
ip netns exec "$namespace" python3 -m http.server 18080 --bind 198.18.7.1 \
  --directory "$work/http" > "$work/http.log" 2>&1 &
http_pid=$!

printf '\n127.0.0.1 api.cloudflareclient.com\n' >> /etc/hosts
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj '/CN=api.cloudflareclient.com' \
  -addext 'subjectAltName=DNS:api.cloudflareclient.com' -keyout "$work/api.key" -out "$work/api.crt" 2>/dev/null
export SSL_CERT_FILE="$work/api.crt"
# Reproduce a Cloudflare device response that omits the optional fields.
jq -n --arg key "$(wg pubkey < "$work/peer.key")" '{
  id: "fixture-device", account: {id: "fixture-account", account_type: "free"},
  config: {client_id: "fixture", interface: {addresses: {v4: "172.16.0.2", v6: "fd00::2"}},
    peers: [{endpoint: {v4: "198.18.6.2", v6: "[::]", host: "198.18.6.2:2408", ports: [2408]}, public_key: $key}],
    services: {http_proxy: ""}}
}' > "$work/response.json"
python3 - "$work" > "$work/api.log" 2>&1 <<'PY' &
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import ssl
import sys

work = Path(sys.argv[1])

class DeviceAPI(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path != "/v0a5641/reg/fixture-device":
            self.send_error(404)
            return
        response = (work / "response.json").read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(response)))
        self.end_headers()
        self.wfile.write(response)

server = ThreadingHTTPServer(("127.0.0.1", 443), DeviceAPI)
tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
tls.load_cert_chain(work / "api.crt", work / "api.key")
server.socket = tls.wrap_socket(server.socket, server_side=True)
server.serve_forever()
PY
api_pid=$!
curl --noproxy '*' -fsS --retry 8 --retry-connrefused --retry-delay 1 \
  https://api.cloudflareclient.com/v0a5641/reg/fixture-device > /dev/null
mkdir -p "$WGCF_DIR"
printf 'device_id = "fixture-device"\naccess_token = "fixture-token"\nprivate_key = "%s"\n' \
  "$(cat "$work/client.key")" > "$WGCF_ACCOUNT"
cp "$WGCF_ACCOUNT" "$work/account"
if "$previous" --config "$WGCF_ACCOUNT" generate --profile "$work/legacy.conf" > "$work/legacy.log" 2>&1; then
  echo "wgcf 2.3.0 unexpectedly accepted a response without key_type and tunnel_type" >&2
  exit 1
fi
ensure_profile

warp_healthcheck() {
  curl --noproxy '*' -fsS --interface "$1" --max-time 4 http://198.18.7.1:18080/
}

ip -4 rule show > "$work/rules"
ip -4 route show default > "$work/default"
iptables -t mangle -S > "$work/mangle"
ip -4 route get 198.18.7.1 ipproto tcp sport 22 > "$work/ssh-route"
assert_native_routing() {
  cmp "$work/rules" <(ip -4 rule show)
  cmp "$work/default" <(ip -4 route show default)
  cmp "$work/mangle" <(iptables -t mangle -S)
  [[ ! -e "$WG_CONF" && -z $(ip -4 route show table "$RT_TABLE" 2>/dev/null || true) ]]
  if ip link show "$WG_IFACE" >/dev/null 2>&1 || systemctl is-enabled -q "wg-quick@$WG_IFACE"; then
    echo "WARP remained enabled after rollback" >&2
    exit 1
  fi
  cmp "$work/account" "$WGCF_ACCOUNT"
}

build_wg_conf
warp_up > "$work/up.log"
grep -F 'WARP_RESULT=ok egressIP=198.18.7.1' "$work/up.log"
ip -4 route get 198.18.7.1 | grep -F 'dev warp'
cmp "$work/ssh-route" <(ip -4 route get 198.18.7.1 ipproto tcp sport 22)
wg show warp latest-handshakes | awk '$2 > 0 {ok=1} END {exit !ok}'
systemctl is-enabled -q wg-quick@warp
warp_down
assert_native_routing

# Drop the carrier traffic without removing the peer's routes and addresses.
ip netns exec "$namespace" iptables -A INPUT -i peer-carrier -p udp --dport 2408 -j DROP
build_wg_conf
if (warp_up) > "$work/down.log" 2>&1; then
  echo "WARP unexpectedly started without a peer" >&2
  exit 1
fi
grep -F 'WARP_RESULT=no_handshake' "$work/down.log"
assert_native_routing
ip netns exec "$namespace" iptables -D INPUT -i peer-carrier -p udp --dport 2408 -j DROP

jq '. + {key_type: "curve25519", tunnel_type: "wireguard"}' "$work/response.json" > "$work/legacy.json"
mv "$work/legacy.json" "$work/response.json"
install -m 0755 "$previous" /usr/local/bin/wgcf
cmp "$previous" /usr/local/bin/wgcf
mv "$WGCF_PROFILE" "$work/profile-2.3.1"
ensure_profile
cmp "$work/profile-2.3.1" "$WGCF_PROFILE"
build_wg_conf
warp_up > "$work/rollback.log"
grep -F 'WARP_RESULT=ok egressIP=198.18.7.1' "$work/rollback.log"
source "$root/tests/managed-component-canary.sh"
systemctl show wg-quick@warp -p InvocationID > "$work/wgcf-units"
sha256sum "$WGCF_ACCOUNT" "$WGCF_PROFILE" "$WG_CONF" > "$work/wgcf-configs"
# The synthetic WireGuard peer has no internet access. Serve the pinned asset
# fetched above while leaving the running tunnel in place.
mkdir "$work/download"
cat > "$work/download/curl" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
if [[ "${@: -3:1}" == "$WGCF_FIXTURE_URL" && "${@: -2:1}" == -o ]]; then
  cp -- "$WGCF_FIXTURE_BINARY" "${@: -1}"
else
  exec /usr/bin/curl "$@"
fi
SH
chmod 0755 "$work/download/curl"
WGCF_FIXTURE_URL=$(jq -er '.components[] | select(.name == "wgcf").artifacts[] | select(.arch == "linux-amd64").url' \
  "$root/supply-chain/components.json")
export WGCF_FIXTURE_URL WGCF_FIXTURE_BINARY="$work/wgcf-candidate"
PATH="$work/download:$PATH" managed_component_update wgcf wgcf /usr/local/bin/wgcf
sha256sum --quiet --check "$work/wgcf-configs"
systemctl show wg-quick@warp -p InvocationID | cmp - "$work/wgcf-units"
[[ "$(warp_healthcheck "$WG_IFACE")" == 198.18.7.1 ]]
echo 'Managed wgcf update preserved WireGuard profile, route and connectivity'
warp_down
assert_native_routing
echo "wgcf profile compatibility, WireGuard traffic and rollback verified"
