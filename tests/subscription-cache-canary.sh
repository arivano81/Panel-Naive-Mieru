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
  set_quota 0
  echo 'Subscription quota metadata changed while the body remained identical, and the old ETag returned HTTP 200'
)
