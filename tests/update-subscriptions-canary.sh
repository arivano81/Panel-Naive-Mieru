#!/usr/bin/env bash
set -euo pipefail

[[ ${VERTAFLUX_DISPOSABLE_GUEST:-} == 1 && $EUID == 0 && $(ps -p 1 -o comm=) == systemd ]]
[[ ! -e /etc/vertaflux && ! -e /opt/panel-naive-mieru ]]
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
baseline=$(realpath "$1")
work=$(mktemp -d)
trap 'status=$?; if ((status)); then journalctl -u caddy-naive -u xray -n 25 --no-pager; pm2 logs panel-naive-mieru --lines 25 --nostream || true; fi; rm -rf "$work"' EXIT
db=/var/lib/vertaflux/db.sqlite
config=/etc/vertaflux/config.json
panel=/opt/panel-naive-mieru
api=http://127.0.0.1:3000
domain=vpn.vertaflux.test
admin_password=$(openssl rand -hex 16)

bash "$baseline/install.sh" -y --lang en --domain "$domain" --admin-pass "$admin_password"

# The guest has no public DNS. Give Xray's installer a trusted local TLS endpoint.
openssl req -x509 -newkey rsa:2048 -nodes -days 3 -subj "/CN=$domain" \
  -addext "subjectAltName=DNS:$domain" -keyout "$work/tls.key" \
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

cd "$root"
# Force the updater's local-source fallback so the installed files come from this SHA.
env -u PANEL_GITHUB_TOKEN -u GITHUB_TOKEN -u GH_TOKEN \
  GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0="url.file://$work/no-remote.insteadOf" \
  GIT_CONFIG_VALUE_0=https://github.com/arivano81/Panel-Naive-Mieru.git \
  bash update.sh -y

cmp "$panel/server/xrayConfig.js" "$root/panel/server/xrayConfig.js"
[[ $(node -p "require('$panel/node_modules/ws/package.json').version") == 8.23.0 ]]
for unit in caddy-naive mita xray pm2-root; do systemctl is-active --quiet "$unit"; done
login
curl -fsS -b "$work/cookies" -H "X-CSRF-Token: $csrf" -X POST "$api/api/settings/vless/rebuild" |
  jq -e '.ok and .active' >/dev/null
capture "$work/after"
diff -qr "$work/before" "$work/after"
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
echo 'Full update.sh: SQLite identity and backup, UUIDs, subscription URLs and both HTTP profile formats preserved'
