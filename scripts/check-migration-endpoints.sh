#!/usr/bin/env bash
set -euo pipefail

if [[ $# != 2 ]]; then
  echo 'Usage: bash scripts/check-migration-endpoints.sh DESTINATION_IP VPN_HOST[:HTTPS_PORT]' >&2
  exit 2
fi
ip=$1
host_pattern='[a-zA-Z0-9][a-zA-Z0-9.-]*'
if ! python3 -c 'import ipaddress, sys; ipaddress.ip_address(sys.argv[1])' "$ip" 2>/dev/null ||
  [[ ! $2 =~ ^($host_pattern)(:([0-9]{1,5}))?$ ]]; then
  echo 'Supply an IP address and the original VPN hostname' >&2
  exit 2
fi
vpn_host=${BASH_REMATCH[1]}
vpn_port=${BASH_REMATCH[3]:-443}
if [[ $ip == *:* ]]; then ip="[$ip]"; fi
if [[ -t 0 ]]; then
  read -rsp 'Existing HTTPS subscription URL: ' subscription_url
  printf '\n' >&2
else
  read -r subscription_url
fi
if [[ ! $subscription_url =~ ^https://($host_pattern)(:([0-9]{1,5}))?/sub/[a-zA-Z0-9_-]+$ ]]; then
  echo 'Supply a complete HTTPS subscription URL from the panel' >&2
  exit 2
fi
sub_host=${BASH_REMATCH[1]}
sub_port=${BASH_REMATCH[3]:-443}
curl_args=(-q --silent --noproxy '*' --proto '=https' --connect-timeout 5 --max-time 25)

vpn_status=$(curl "${curl_args[@]}" --show-error --resolve "$vpn_host:$vpn_port:$ip" --output /dev/null \
  --write-out '%{http_code}' "https://$vpn_host:$vpn_port/")
if [[ ! $vpn_status =~ ^[234][0-9]{2}$ ]]; then
  echo "VPN HTTPS check failed (HTTP $vpn_status)" >&2
  exit 1
fi
printf 'VPN endpoint presented trusted TLS (HTTP %s)\n' "$vpn_status"

# Keep the existing URL out of the command line, terminal output and errors.
if ! printf 'url = "%s?client=karing"\n' "$subscription_url" |
  curl "${curl_args[@]}" --config - --fail --resolve "$sub_host:$sub_port:$ip" |
  jq -e 'any(.outbounds[]?; .type == "naive" or .type == "mieru" or .type == "hysteria2" or .type == "vless")' \
    >/dev/null 2>&1; then
  echo 'The destination did not return a valid VPN profile for the existing subscription' >&2
  exit 1
fi
echo 'The existing subscription returned a VPN profile over trusted TLS on the destination'
