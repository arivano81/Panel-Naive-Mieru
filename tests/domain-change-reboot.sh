#!/usr/bin/env bash
set -euo pipefail

[[ ${VERTAFLUX_DISPOSABLE_GUEST:-} == 1 && $EUID == 0 && $(ps -p 1 -o comm=) == systemd ]]
checkpoint=/var/tmp/vertaflux-domain-canary
[[ -d $checkpoint ]]
trap 'rm -rf -- "$checkpoint"' EXIT

url=$(cat "$checkpoint/subscription")
vpn=$(cat "$checkpoint/vpn-host")
sub_base=${url%/sub/*}
for _ in {1..30}; do
  if systemctl is-active --quiet caddy-naive && systemctl is-active --quiet mita &&
     systemctl is-active --quiet hysteria-server && systemctl is-active --quiet xray &&
     curl --noproxy '*' -fsS --max-time 2 http://127.0.0.1:3000/ >/dev/null 2>&1; then break; fi
  sleep 1
done
for unit in caddy-naive mita hysteria-server xray; do systemctl is-active --quiet "$unit"; done

jq -e --arg vpn "$vpn" --arg sub "$sub_base" '
  .domain == $vpn and .subBaseUrl == $sub and .vlessXhttp.host == $vpn and .exposePanel == false
' /etc/vertaflux/config.json >/dev/null
sqlite3 -readonly /var/lib/vertaflux/db.sqlite \
  'SELECT id, username, password, passHash, sub_token, vless_uuid, protocols FROM users ORDER BY id;' |
  sha256sum | cmp - "$checkpoint/users.sha256"
sha256sum --quiet -c "$checkpoint/caddy.sha256"
curl --noproxy '*' -fsS --retry 4 --retry-all-errors --retry-delay 1 --max-time 5 "$url?client=karing" |
  jq -e --arg vpn "$vpn" '
    any(.outbounds[]; .type == "naive" and .server == $vpn and .tls.server_name == $vpn) and
    any(.outbounds[]; .type == "hysteria2" and .server == $vpn and .tls.server_name == $vpn) and
    any(.outbounds[]; .type == "vless" and .server == $vpn and .transport.type == "xhttp")
  ' >/dev/null
[[ $(curl --noproxy '*' -sS -o /dev/null -w '%{http_code}' --max-time 5 "$sub_base/api/config") == 404 ]]
echo 'After a real Debian reboot the new domains, trusted subscription, identities and private panel access persisted'
