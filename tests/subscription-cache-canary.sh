#!/usr/bin/env bash
# Sourced in the disposable upgrade fixture after comparing old links and profiles.
(
  set -euo pipefail
  IFS='|' read -r user_id _ user_uuid token < "$work/after/identities"
  sub="$api/sub/$token"
  ua='Karing/1.2.26.2934'
  curl -fsS -A "$ua" -D "$work/sub-cold.hdr" -o "$work/sub-cold.json" "$sub"
  header() { awk -v name="$2" 'tolower($1)==tolower(name)":" { $1=""; sub(/^ /, ""); sub(/\r$/, ""); print; exit }' "$1"; }
  tag=$(header "$work/sub-cold.hdr" ETag)
  [[ -n $tag ]]
  [[ $(header "$work/sub-cold.hdr" Cache-Control) == 'private, no-cache' ]]
  [[ $(header "$work/sub-cold.hdr" Vary) == *User-Agent* ]]
  jq -e --arg uuid "$user_uuid" '.outbounds | any(.type == "vless" and .uuid == $uuid)' "$work/sub-cold.json" >/dev/null
  request() {
    local name=$1 agent=$2 url=$3 validator=$4
    > "$work/sub-$name.body"
    curl -sS -A "$agent" -H "If-None-Match: $validator" \
      -D "$work/sub-$name.hdr" -o "$work/sub-$name.body" -w '%{http_code}' "$url"
  }
  [[ $(request unchanged "$ua" "$sub" "\"different\", $tag") == 304 ]]
  [[ ! -s "$work/sub-unchanged.body" ]]
  [[ $(header "$work/sub-unchanged.hdr" ETag) == "$tag" ]]
  [[ $(request legacy 'Shadowrocket/2.2' "$sub" "$tag") == 200 ]]
  base64 -d "$work/sub-legacy.body" > "$work/sub-legacy.txt"
  grep -q "^vless://$user_uuid@" "$work/sub-legacy.txt"
  [[ $(request happ 'Happ/3.0' "$sub" "$tag") == 200 ]]
  grep -q "^vless://$user_uuid@" "$work/sub-happ.body"
  if grep -qE '^(mierus?|https)://' "$work/sub-happ.body"; then
    echo 'Happ profile includes an incompatible URI' >&2
    exit 1
  fi
  happ_tag=$(header "$work/sub-happ.hdr" ETag)
  [[ $(request force-happ "$ua" "$sub?client=happ" "$happ_tag") == 304 ]]
  [[ $(request force-karing 'Happ/3.0' "$sub?client=karing" "$tag") == 304 ]]
  [[ $(request force-json 'Happ/3.0' "$sub?format=singbox" "$tag") == 200 ]]
  jq -e 'any(.outbounds[]; .type == "mieru" and has("server_port") and (has("server_ports") | not))' \
    "$work/sub-force-json.body" >/dev/null
  single_tag=$(header "$work/sub-force-json.hdr" ETag)
  [[ -n $single_tag && "$single_tag" != "$tag" ]]
  [[ $(request ranged-after-refresh "$ua" "$sub" "$single_tag") == 200 ]]
  cmp "$work/sub-cold.json" "$work/sub-ranged-after-refresh.body"
  [[ $(request missing "$ua" "$api/sub/invalid-canary-token" "$tag") == 404 ]]
  [[ $(header "$work/sub-missing.hdr" Cache-Control) == 'no-store' ]]
  set_quota() {
    curl -fsS -X PUT -b "$work/cookies" -H "X-CSRF-Token: $csrf" -H 'Content-Type: application/json' \
      --data "{\"quotaMB\":$1}" "$api/api/users/$user_id" | jq -e '.ok' >/dev/null
  }
  set_quota 7
  status=$(curl -fsS -A "$ua" -H "If-None-Match: $tag" -D "$work/sub-quota.hdr" -o "$work/sub-quota.json" -w '%{http_code}' "$sub")
  if [[ $status != 200 ]]; then
    echo "Subscription returned HTTP $status with an old ETag after quota changed" >&2
    exit 1
  fi
  [[ $(header "$work/sub-quota.hdr" Subscription-Userinfo) == *'total=7340032'* ]]
  cmp "$work/sub-cold.json" "$work/sub-quota.json"
  quota_tag=$(header "$work/sub-quota.hdr" ETag)
  [[ -n $quota_tag && $quota_tag != "$tag" ]]
  [[ $(request quota-unchanged "$ua" "$sub" "$quota_tag") == 304 ]]
  set_quota 0
  [[ $(request quota-restored "$ua" "$sub" "$tag") == 304 ]]
  echo 'Subscription quota metadata changed while the body remained identical, and the old ETag returned HTTP 200'

  bonus='hysteria2://example%40alias%3Ap%40ss%3Aword@bonus.vertaflux.test:1443?sni=bonus.vertaflux.test&insecure=0#beta'
  set_bonus() {
    curl -fsS -X PUT -b "$work/cookies" -H "X-CSRF-Token: $csrf" -H 'Content-Type: application/json' \
      --data "$1" "$api/api/users/$user_id/bonus-links" | jq -e '.links | type == "array"' >/dev/null
  }
  set_bonus "$(jq -nc --arg link "$bonus" '{links: [$link]}')"
  [[ $(request bonus-json "$ua" "$sub" "$tag") == 200 ]]
  jq -e --arg uuid "$user_uuid" '
    .outbounds as $outbounds
    | ($outbounds | any(.type == "vless" and .uuid == $uuid))
      and ($outbounds | any(.type == "hysteria2" and .server == "bonus.vertaflux.test"
        and .server_port == 1443 and .password == "example@alias:p@ss:word"))
  ' "$work/sub-bonus-json.body" >/dev/null
  [[ $(request bonus-happ 'Happ/3.0' "$sub" "$happ_tag") == 200 ]]
  grep -Fxq "$bonus" "$work/sub-bonus-happ.body"
  set_bonus '{"links":[]}'
  identities "$db" | cmp - "$work/after/identities"
  echo 'Subscription validators isolate formats, preserve encoded URI credentials and retain existing identities'
)
