#!/usr/bin/env bash
# Uses only the disposable systemd VM and the verified Mieru client from the IP-family check.
(
  set -euo pipefail
  login
  user=user-vf014
  old_password='fixture@old:%password'
  new_password='fixture@new:%password'
  private=10.221.76.14
  origin_port=19164
  client="$work/ip-family-mieru/usr/bin/mieru"
  port=$(jq -er '.mieruPortStart' "$config")
  children=()
  cleanup() {
    for pid in "${children[@]}"; do kill "$pid" 2>/dev/null || true; done
    ip addr del "$private/32" dev lo 2>/dev/null || true
  }
  trap cleanup EXIT
  ip addr add "$private/32" dev lo
  node -e 'require("http").createServer((q,r)=>r.end(Buffer.alloc(1024*1024,"x"))).listen(Number(process.argv[1]),"0.0.0.0")' \
    "$origin_port" > "$work/mieru-vf014-origin.log" 2>&1 &
  children+=("$!")
  ready_apply() {
    for _ in {1..100}; do
      if curl -fsS -b "$work/cookies" "$api/api/apply-status" |
        jq -e '(.running == false) and .mitaOk' >/dev/null; then return; fi
      sleep 0.25
    done
    echo 'Mita failed to apply the regression fixture' >&2
    curl -fsS -b "$work/cookies" "$api/api/apply-status" |
      jq '{running,mitaOk,mitaError}' >&2
    return 1
  }
  change_user() {
    api_write -X PUT --data "$1" "$api/api/users/$id" | jq -e '.ok' >/dev/null
    ready_apply
  }
  start_client() {
    local socks=$1 pass=$2
    jq -n --arg name "$user" --arg password "$pass" --argjson port "$port" --argjson socks "$socks" '
      {profiles:[{profileName:"fixture",user:{$name,$password},servers:[{ipAddress:"127.0.0.1",
        portBindings:[{$port,protocol:"TCP"}]}]}],activeProfile:"fixture",rpcPort:($socks+1),
        socks5Port:$socks,loggingLevel:"INFO"}' > "$work/mieru-vf014-$socks.json"
    MIERU_CONFIG_JSON_FILE="$work/mieru-vf014-$socks.json" "$client" run > "$work/mieru-vf014-$socks.log" 2>&1 &
    children+=("$!")
    for _ in {1..60}; do
      if ss -H -ltn "sport = :$socks" | grep -q .; then return; fi
      sleep 0.1
    done
    return 1
  }
  request() {
    curl -fsS --noproxy '' --max-time 4 --socks5-hostname "127.0.0.1:$1" \
      -o /dev/null "http://$2:$origin_port/"
  }
  rejected() {
    if request "$@" 2>/dev/null; then echo 'Mita accepted a request expected to be blocked' >&2; return 1; fi
  }
  id=$(jq -nc --arg username "$user" --arg password "$old_password" '{$username,$password,protocols:["mieru"]}' |
    api_write --data-binary @- "$api/api/users" | jq -er 'select(.ok).id')
  ready_apply
  link=$(curl -fsS -b "$work/cookies" "$api/api/users/$id/sub-link" | jq -er '.link')
  token=${link##*/}
  start_client 19166 "$old_password"
  rejected 19166 "$private"
  rejected 19166 127.0.0.1
  mita_pid=$(systemctl show mita -p MainPID --value)
  change_user '{"mieruAllowPrivateIP":true}'
  if [[ $(systemctl show mita -p MainPID --value) == "$mita_pid" ]]; then
    sqlite3 "$db" "SELECT username, mieruAllowPrivateIP FROM users WHERE id='$id';" >&2
    mita describe config | jq --arg user "$user" '.users[] | select(.name == $user) | {name,allowPrivateIP}' >&2
    echo 'Mita did not restart after a private address permission change' >&2
    exit 1
  fi
  start_client 19168 "$old_password"
  request 19168 "$private"
  rejected 19168 127.0.0.1
  change_user '{"mieruAllowLoopbackIP":true}'
  start_client 19170 "$old_password"
  request 19170 127.0.0.1
  mita get users > "$work/mieru-vf014-metrics"
  awk -v user="$user" '$1 == user { found=1 } END { exit !found }' "$work/mieru-vf014-metrics"
  node - "$baseline/panel/server/index.js" "$work/mieru-vf014-metrics" "$user" <<'NODE'
const fs = require('node:fs');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const source = fs.readFileSync(process.argv[2], 'utf8');
const extract = name => source.match(new RegExp(`^function ${name}\\([^]*?^}`, 'm'))[0];
const raw = fs.readFileSync(process.argv[3], 'utf8');
const old = vm.runInNewContext(`${extract('toMB')}\n${extract('parseMitaUsers')}\nparseMitaUsers(raw)`, { raw });
assert(!old.some(row => row.username === process.argv[4]));
NODE
  curl -fsS -b "$work/cookies" "$api/api/stats/users" |
    jq -e --arg user "$user" '.users | any(.username == $user and .mieruMB > 0 and .lastSeen != null)' >/dev/null
  echo 'Mieru CRUD, separate private/loopback permissions and real traffic for user-* passed'

  # Put the row in the same hash-only shape as a previously adopted key.
  hash=$(node -e 'console.log(require("crypto").createHash("sha256").update(process.argv[1]).update("\0").update(process.argv[2]).digest("hex"))' "$old_password" "$user")
  sqlite3 "$db" "UPDATE users SET password='', mieruHashedPassword='$hash' WHERE id='$id';"
  change_user '{"expiry":"2099-01-01T00:00:00Z"}'
  start_client 19172 "$old_password"
  request 19172 "$private"
  change_user "$(jq -nc --arg password "$new_password" '{$password}')"
  [[ $(sqlite3 "$db" "SELECT mieruHashedPassword IS NULL FROM users WHERE id='$id';") == 1 ]]
  start_client 19174 "$new_password"
  request 19174 "$private"
  start_client 19176 "$old_password"
  rejected 19176 "$private"
  [[ $(curl -fsS -b "$work/cookies" "$api/api/users/$id/sub-link" | jq -er '.link') == "$link" ]]
  curl -fsS -A Karing/1 "$api/sub/$token" |
    jq -e --arg user "$user" --arg password "$new_password" \
      '.outbounds | any(.type == "mieru" and .username == $user and .password == $password)' >/dev/null
  curl -fsS -A Shadowrocket/1 "$api/sub/$token" | base64 -d |
    node -e 'const u = new URL(require("fs").readFileSync(0,"utf8").trim());
      if (u.protocol !== "mierus:" || decodeURIComponent(u.password) !== process.argv[1]) process.exit(1)' "$new_password"
  echo 'Mieru password reset replaced an imported hash, retained the URL and issued working credentials'

  sqlite3 "$db" "UPDATE users SET usedMB=6 WHERE id='$id';"
  change_user '{"quotaMB":5}'
  start_client 19186 "$new_password"
  rejected 19186 "$private"
  change_user '{"quotaMB":0}'
  start_client 19188 "$new_password"
  request 19188 "$private"
  echo 'Mieru applied and lifted the quota restriction using persisted consumption'

  change_user '{"expiry":"2000-01-01T00:00:00Z"}'
  start_client 19178 "$new_password"
  rejected 19178 "$private"
  (
    export VERTAFLUX_UPDATE_LIBRARY_ONLY=1
    source "$baseline/update.sh"
    MITA_STATE_FILE="$work/vf014-old-repair.json"
    systemctl() { return 0; }
    mita() { if [[ $1 == describe ]]; then printf '{}\n'; fi; }
    rebuild_mita_state_direct
  ) > "$work/vf014-old-repair.log"
  jq -e --arg user "$user" '.users | any(.name == $user and (has("allowPrivateIP") | not))' \
    "$work/vf014-old-repair.json" >/dev/null
  echo 'Baseline repair included an expired Mieru user and omitted per-user access flags'
  (
    export VERTAFLUX_UPDATE_LIBRARY_ONLY=1
    source "$root/update.sh"
    rebuild_mita_state_direct
  )
  start_client 19180 "$new_password"
  rejected 19180 "$private"
  change_user '{"expiry":null}'
  start_client 19182 "$new_password"
  request 19182 "$private"
  request 19182 127.0.0.1
  api_write -X DELETE "$api/api/users/$id" | jq -e '.ok' >/dev/null
  ready_apply
  start_client 19184 "$new_password"
  rejected 19184 "$private"
  [[ $(curl -sS -o /dev/null -w '%{http_code}' "$api/sub/$token") == 404 ]]
  echo 'Mieru repair kept the expired user blocked and preserved permissions after reactivation; deletion revoked the link'
)
