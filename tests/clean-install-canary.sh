#!/usr/bin/env bash
set -euo pipefail

[[ ${VERTAFLUX_DISPOSABLE_GUEST:-} == 1 && $EUID == 0 && $(ps -p 1 -o comm=) == systemd ]]
[[ $(cat /etc/debian_version) == 13* ]]
[[ ! -e /etc/vertaflux && ! -e /opt/panel-naive-mieru && ! -e /var/lib/vertaflux ]]
if command -v mita >/dev/null; then
  echo 'Clean install requires a guest without Mita' >&2
  exit 1
fi
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
umask 077
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
trap 'echo "Clean install check failed at line $LINENO" >&2' ERR

cd "$root"
domain=clean.vertaflux.test
api=http://127.0.0.1:3000
report=/root/vertaflux-install-report.txt
db=/var/lib/vertaflux/db.sqlite
version=$(cat VERSION)
# The terminal banner contains generated credentials. Never send it to CI logs.
bash install.sh --non-interactive --lang en --domain "$domain" >"$work/install.out" 2>&1
[[ $(stat -c '%u:%a' "$report") == 0:600 ]]
grep -Eq '^Status: +installation completed$' "$report"
grep -Fxq "Panel version:       $version" "$report"
admin_password=$(sed -n 's/^Panel password: *//p' "$report")
[[ -n "$admin_password" ]]
if grep -Fq -- "$admin_password" /var/log/vertaflux-install.log; then
  echo 'Generated administrator password was written to the persistent installer log' >&2
  exit 1
fi
jq -e --arg version "$version" --arg domain "$domain" \
  '.version == $version and .domain == $domain and .exposePanel == false' /etc/vertaflux/config.json >/dev/null
[[ $(sqlite3 "$db" 'PRAGMA integrity_check;') == ok ]]
[[ $(sqlite3 "$db" 'SELECT count(*) FROM users;') == 0 ]]
systemctl is-active --quiet caddy-naive
systemctl is-active --quiet pm2-root
echo 'Clean install: exact checkout, healthy panel and Caddy, empty SQLite and completed root-only report'

csrf=$(jq -nc --arg password "$admin_password" '{username:"admin",$password}' |
  curl -fsS -c "$work/cookies" -H 'Content-Type: application/json' --data @- "$api/api/login" |
  jq -er '.csrfToken')
id=$(jq -nc --arg password "$(openssl rand -hex 16)" \
  '{username:"clean-fixture",$password,protocols:["naive","mieru"]}' |
  curl -fsS -b "$work/cookies" -H "X-CSRF-Token: $csrf" -H 'Content-Type: application/json' \
    --data @- "$api/api/users" | jq -er 'select(.ok).id')

for _ in {1..30}; do
  if systemctl is-active --quiet mita &&
     mita describe config 2>/dev/null | jq -e 'any(.users[]; .name == "clean-fixture")' >/dev/null; then
    break
  fi
  sleep 1
done
if ! systemctl is-active --quiet mita ||
   ! mita describe config | jq -e 'any(.users[]; .name == "clean-fixture")' >/dev/null ||
   ! mita status | grep -q '"RUNNING"'; then
  curl -fsS -b "$work/cookies" "$api/api/apply-status" |
    jq '{running, mitaOk, mitaError}' >&2
  journalctl -u mita -n 25 --no-pager -o cat >&2
  exit 1
fi
token=$(curl -fsS -b "$work/cookies" "$api/api/users/$id/sub-link" | jq -er '.token')
curl -fsS "$api/sub/$token?client=karing" | jq -e '
  any(.outbounds[]; .type == "naive") and any(.outbounds[]; .type == "mieru")
' >/dev/null
bash /opt/panel-naive-mieru/update.sh --doctor
echo 'Clean install: signed in with generated credentials, applied a Mieru user and served both subscription profiles'
