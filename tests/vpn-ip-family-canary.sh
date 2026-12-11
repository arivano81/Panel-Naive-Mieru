#!/usr/bin/env bash
# Sourced in the disposable Debian systemd guest. All destinations are fixtures.
(
  set -euo pipefail
  namespace=vf-ip-origin
  host_link=vf-ip-host
  peer_link=vf-ip-peer
  ipv4=198.51.100.62
  ipv6=2001:db8:707::2
  prefix=2001:db8:707::/64
  origin_port=19100
  dual=dual.vertaflux.test
  v6only=v6-only.vertaflux.test
  pids=()
  reject_v6=(-d "$ipv6" -p tcp --dport "$origin_port" -j REJECT --reject-with tcp-reset)
  blocked=false
  cleanup_families() {
    local status=$? pid
    if $blocked; then ip6tables -D OUTPUT "${reject_v6[@]}"; fi
    for pid in "${pids[@]}"; do kill "$pid" 2>/dev/null || true; done
    ip link del "$host_link" 2>/dev/null || true
    ip -6 route del unreachable "$prefix" 2>/dev/null || true
    ip netns del "$namespace" 2>/dev/null || true
    if ((status)); then
      tail -n 25 "$work"/ip-family-*.log >&2 || true
      journalctl -u mita -u hysteria-server -n 20 --no-pager -o cat >&2
    fi
  }
  trap cleanup_families EXIT
  ip netns add "$namespace"
  ip link add "$host_link" type veth peer name "$peer_link" netns "$namespace"
  ip link set "$host_link" up
  ip -n "$namespace" link set "$peer_link" up
  ip -n "$namespace" link set lo up
  ip address add 198.51.100.61/30 dev "$host_link"
  ip -n "$namespace" addr add "$ipv4/30" dev "$peer_link"
  ip -n "$namespace" -6 addr add "$ipv6/64" dev "$peer_link" nodad
  ip -6 addr add 2001:db8:707::1/64 dev "$host_link" nodad
  printf '%s %s\n%s %s %s\n' "$ipv4" "$dual" "$ipv6" "$dual" "$v6only" >> /etc/hosts

  ip netns exec "$namespace" node - "$origin_port" <<'NODE' > "$work/ip-family-origin.log" 2>&1 &
const port = Number(process.argv[2]);
require('node:http').createServer((req, res) => {
  res.end(req.socket.localAddress.startsWith('::ffff:') ? 'IPv4' : 'IPv6');
}).listen(port, '::');
NODE
  pids+=("$!")

  name=ip-family-fixture
  password=fixture-ip-family-password
  mita describe config | jq '.dns.hosts["custom.vertaflux.test"] = "198.51.100.62"' > "$work/ip-family-mita-custom.json"
  mita apply config "$work/ip-family-mita-custom.json"
  jq -nc --arg username "$name" --arg password "$password" \
    '{$username,$password,protocols:["mieru"],mieruAllowPrivateIP:true}' |
    api_write --data-binary @- "$api/api/users" | jq -e '.ok' >/dev/null
  wait_apply
  mita describe config | jq -e '.dns.dualStack == "PREFER_IPv4" and
    .dns.hosts["custom.vertaflux.test"] == "198.51.100.62"' >/dev/null
  # Mita's reload does not refresh its address-selection policy.
  systemctl restart mita

  mieru_port=$(jq -er '.mieruPortStart' "$config")
  version=$(mita version | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -n 1)
  [[ $version == 3.38.0 ]]
  curl -fsSL --retry 3 "https://github.com/enfein/mieru/releases/download/v$version/mieru_${version}_amd64.deb" -o "$work/ip-family-mieru.deb"
  printf '%s  %s\n' 648e382183eb87480c5ac52726f0417a2fd970cf79831d00137bf7bc4798abae "$work/ip-family-mieru.deb" | sha256sum -c
  dpkg-deb -x "$work/ip-family-mieru.deb" "$work/ip-family-mieru"
  jq -n --arg name "$name" --arg password "$password" --argjson port "$mieru_port" '
    {profiles:[{profileName:"fixture",user:{$name,$password},servers:[{ipAddress:"127.0.0.1",portBindings:[{$port,protocol:"TCP"}]}]}],
      activeProfile:"fixture",rpcPort:19111,socks5Port:19110,loggingLevel:"INFO"}' > "$work/ip-family-mieru.json"
  MIERU_CONFIG_JSON_FILE="$work/ip-family-mieru.json" \
    "$work/ip-family-mieru/usr/bin/mieru" run > "$work/ip-family-mieru.log" 2>&1 &
  pids+=("$!")

  cat > "$work/ip-family-caddy.Caddyfile" <<EOF
{
  admin off
  auto_https disable_redirects
  order forward_proxy first
  servers {
    protocols h1 h2
  }
}
:19103, $domain:19103 {
  tls /usr/local/share/ca-certificates/vertaflux-canary.crt $work/tls.key
  forward_proxy {
    basic_auth $name $password
    hide_ip
    hide_via
  }
}
EOF
  /usr/local/bin/caddy-naive run --config "$work/ip-family-caddy.Caddyfile" --adapter caddyfile > "$work/ip-family-caddy.log" 2>&1 &
  pids+=("$!")

  id=afd84aa6-5f29-48dd-a660-978c05e6f007
  # Test VLESS egress with the installed freedom outbound. TLS/REALITY has a separate CI test.
  jq --arg id "$id" --arg v4 "$ipv4/32" --arg v6 "$ipv6/128" --arg port "$origin_port" '
    {inbounds:[{listen:"127.0.0.1",port:19104,protocol:"vless",settings:{clients:[{$id}],decryption:"none"}}],
     outbounds:[(.outbounds[] | select(.protocol == "freedom") |
       .settings.finalRules = [{action:"allow",network:"tcp",$port,ip:[$v4,$v6]}])]}' \
    /etc/xray/config.json > "$work/ip-family-xray-server.json"
  jq -n --arg id "$id" '
    {inbounds:[{listen:"127.0.0.1",port:19105,protocol:"socks"}],
     outbounds:[{protocol:"vless",settings:{vnext:[{address:"127.0.0.1",port:19104,users:[{$id,encryption:"none"}]}]}}]}' \
    > "$work/ip-family-xray-client.json"
  for side in server client; do
    /usr/local/bin/xray run -config "$work/ip-family-xray-$side.json" > "$work/ip-family-xray-$side.log" 2>&1 &
    pids+=("$!")
  done

  openflux_pin() { sed -nE "s/^$1=\"([^\"]+)\"/\\1/p" "$root/panel/scripts/install_openflux.sh"; }
  openflux_version=$(openflux_pin OPENFLUX_VERSION)
  openflux_asset=$(openflux_pin OPENFLUX_ASSET)
  openflux_sha=$(openflux_pin OPENFLUX_SHA256)
  curl -fsSL --retry 3 "https://github.com/p1neappleXpress/OpenFlux/releases/download/$openflux_version/$openflux_asset" -o "$work/vf-openflux"
  printf '%s  %s\n' "$openflux_sha" "$work/vf-openflux" | sha256sum -c
  chmod 0755 "$work/vf-openflux"
  openssl rand -base64 48 > "$work/ip-family-openflux.key"
  node - "$panel/server/openfluxAdapter.js" "$work" <<'NODE'
const fs = require('node:fs');
const { buildOpenFluxExitConfig, buildOpenFluxClientConfig } = require(process.argv[2]);
const work = process.argv[3];
const profile = { id: 'ip-family', port: 19106, host: '127.0.0.1', socksPort: 19107 };
fs.writeFileSync(`${work}/ip-family-openflux-exit.conf`, buildOpenFluxExitConfig(profile)
  .replace('/etc/openflux/secrets/ip-family.key', `${work}/ip-family-openflux.key`));
fs.writeFileSync(`${work}/ip-family-openflux-client.conf`, buildOpenFluxClientConfig(profile)
  .replace('./openflux.key', `${work}/ip-family-openflux.key`));
NODE
  for side in exit client; do
    "$work/vf-openflux" --config="$work/ip-family-openflux-$side.conf" --negotiate > "$work/ip-family-openflux-$side.log" 2>&1 &
    pids+=("$!")
  done

  request_family() {
    local protocol=$1 url="http://$2:$origin_port/"
    local options=()
    case "$protocol" in
      Hysteria2) options=(--socks5-hostname 127.0.0.1:19018) ;;
      Mieru) options=(--socks5-hostname 127.0.0.1:19110) ;;
      VLESS) options=(--socks5-hostname 127.0.0.1:19105) ;;
      NaiveProxy) options=(--proxy "https://$domain:19103" --proxy-user "$name:$password" --proxytunnel --proxy-http2) ;;
      OpenFlux) options=(--socks5-hostname 127.0.0.1:19107) ;;
    esac
    curl -fsS --noproxy '' --max-time 5 "${options[@]}" "$url"
  }
  expect_family() {
    local protocol=$1 host=$2 expected=$3 result
    if result=$(request_family "$protocol" "$host") && [[ $result =~ ^($expected)$ ]]; then return; fi
    echo "$protocol: expected $expected from $host, got ${result:-no response}" >&2
    return 1
  }
  expect_ipv6_unavailable() {
    local protocol=$1
    if request_family "$protocol" "$v6only" >/dev/null 2>&1; then
      echo "$protocol unexpectedly reached the IPv6-only origin" >&2
      return 1
    fi
  }

  protocols=(Hysteria2 Mieru VLESS NaiveProxy OpenFlux)
  for protocol in "${protocols[@]}"; do
    for _ in {1..18}; do
      if request_family "$protocol" "$dual" >/dev/null 2>&1; then break; fi
      sleep 0.25
    done
    if [[ $protocol == OpenFlux ]]; then
      # The pinned OpenFlux L4/Direct implementation only dials IPv4.
      expect_family "$protocol" "$dual" IPv4
      expect_ipv6_unavailable "$protocol"
    else
      expect_family "$protocol" "$dual" 'IPv4|IPv6'
      expect_family "$protocol" "$v6only" IPv6
      echo "VPN dual-stack check: $protocol reached both destination types"
    fi
  done
  echo 'VPN dual-stack: Hysteria2, Mieru, VLESS and NaiveProxy reached IPv6-only origins; OpenFlux L4/Direct used IPv4'

  ip6tables -I OUTPUT "${reject_v6[@]}"
  blocked=true
  for protocol in "${protocols[@]}"; do expect_family "$protocol" "$dual" IPv4; done
  ip6tables -D OUTPUT "${reject_v6[@]}"
  blocked=false
  echo 'VPN IPv6 path rejected: all tested protocols reached the dual-stack hostname over IPv4'

  ip -6 addr del 2001:db8:707::1/64 dev "$host_link"
  ip -6 route add unreachable "$prefix"
  for protocol in "${protocols[@]}"; do
    expect_family "$protocol" "$dual" IPv4
    expect_ipv6_unavailable "$protocol"
  done
  ip -6 route del unreachable "$prefix"
  echo 'VPN IPv4-only: all tested protocols used the A record; an IPv6-only origin remained unreachable'
)
