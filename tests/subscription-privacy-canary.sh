#!/usr/bin/env bash
# Sourced after the full update on a disposable VM.
(
  set -euo pipefail
  IFS='|' read -r user_id _ user_uuid token < "$work/after/identities"
  IFS='|' read -r rotate_id _ rotate_uuid rotate_token < <(tail -n 1 "$work/after/identities")
  link=$(cat "$work/after/fixture-a.link")
  cmp "$work/before/fixture-a.link" "$work/after/fixture-a.link"
  cert=/usr/local/share/ca-certificates/vertaflux-canary.crt
  access="$work/sub-access.log"
  port=19150
  node - "$panel/server/caddyTemplate.js" "$domain" "$port" "$access" "$cert" "$work/tls.key" > "$work/sub.Caddyfile" <<'NODE'
const [template, domain, port, logFile, cert, key] = process.argv.slice(2);
const { render } = require(template);
const email = 'admin@vertaflux.test';
const config = render({
  domain, naivePort: port, adminEmail: email, logFile,
  panelPort: 3000, subBaseUrl: 'https://sub.vertaflux.test:' + port,
  fakeSiteUrl: 'http://127.0.0.1:3000',
}, [{ username: 'canary', password: 'canary-fixture' }]);
process.stdout.write(config.replace('admin off', 'admin off\n  auto_https off')
  .replace(':80 {', ':19151 {').replace(domain + ' {', domain + ':' + port + ' {')
  .replaceAll('tls ' + email, 'tls ' + cert + ' ' + key));
NODE
  caddy=/usr/local/bin/caddy-naive
  "$caddy" run --config "$work/sub.Caddyfile" --adapter caddyfile > "$work/sub-caddy.log" 2>&1 &
  caddy_pid=$!
  trap 'kill "$caddy_pid" 2>/dev/null || true; wait "$caddy_pid" || true' EXIT
  get() {
    curl --noproxy '*' --cacert "$cert" --connect-to "::127.0.0.1:$port" "$@"
  }
  get -fsS --retry 20 --retry-connrefused --retry-delay 1 -A Karing/1 -D "$work/sub-live.hdr" \
    -o "$work/sub-live.json" "$link"
  grep -iq '^Referrer-Policy: no-referrer' "$work/sub-live.hdr"
  grep -iq '^Cache-Control: private, no-cache' "$work/sub-live.hdr"
  jq -e --arg uuid "$user_uuid" '.outbounds | any(.type == "vless" and .uuid == $uuid)' "$work/sub-live.json" >/dev/null
  for agent in TelegramBot/1.0 Bitrix24; do
    status=$(get -sS -A "$agent" -D "$work/sub-bot.hdr" -o "$work/sub-bot.body" -w '%{http_code}' "$link")
    [[ $status == 404 && $(cat "$work/sub-bot.body") == 'Not found' ]]
    grep -iq '^Cache-Control: no-store' "$work/sub-bot.hdr"
    grep -iq '^Referrer-Policy: no-referrer' "$work/sub-bot.hdr"
  done
  # Requests to the main host must not forward a subscription path or a Referer to the mirror.
  get -fsS -A Karing/1 "https://$domain/sub/$token" | cmp - "$work/sub-live.json"
  status=$(get -sS -e "$link" -H 'Host: wrong.vertaflux.test' -o /dev/null -w '%{http_code}' "https://$domain/sub/$token")
  [[ $status == 404 ]]
  status=$(get -sS -e "$link" -o /dev/null -w '%{http_code}' "https://$domain/")
  [[ $status == 200 ]]
  test -s "$access"
  if grep -Fq "$token" "$access" "$work/sub-caddy.log" /var/log/panel-naive-mieru.log; then
    # The panel may have historical entries on a real server. This fixture uses synthetic tokens only.
    echo 'Subscription token leaked into a log' >&2
    exit 1
  fi
  jq -es 'any(.[]; .status == 404) and any(.[]; .status == 200) and
    all(.[].request; (has("uri") or (.headers | has("Referer"))) | not)' "$access" >/dev/null
  echo 'Caddy served the existing HTTPS links and wrote access entries without the subscription token'
  curl -fsS -b "$work/cookies" "$api/api/users" | jq -e 'all(.[]; has("sub_token") | not)' >/dev/null
  rotate_url="$api/api/users/$rotate_id/sub-link/rotate"
  [[ $(curl -sS -X POST -o /dev/null -w '%{http_code}' "$rotate_url") == 401 ]]
  [[ $(curl -sS -X POST -b "$work/cookies" -o /dev/null -w '%{http_code}' "$rotate_url") == 403 ]]
  replacement=$(curl -fsS -X POST -b "$work/cookies" -H "X-CSRF-Token: $csrf" \
    -D "$work/sub-rotate.hdr" "$rotate_url" | jq -er '.link')
  grep -iq '^Cache-Control: no-store' "$work/sub-rotate.hdr"
  [[ $replacement != "$(cat "$work/after/fixture-b.link")" ]]
  [[ $(get -sS -o /dev/null -w '%{http_code}' "https://sub.vertaflux.test/sub/$rotate_token") == 404 ]]
  get -fsS -A Karing/1 "$replacement" | jq -e --arg uuid "$rotate_uuid" \
    '.outbounds | any(.type == "vless" and .uuid == $uuid)' >/dev/null
  get -fsS -A Karing/1 "$link" | cmp - "$work/sub-live.json"
  # Restore this fixture identity so the remaining full-update scenarios can compare it.
  sqlite3 "$db" "UPDATE users SET sub_token = '$rotate_token' WHERE id = '$rotate_id';"
  identities "$db" | cmp - "$work/after/identities"
  echo 'Subscription privacy: old HTTPS links work, preview bots are blocked and a selected token can be revoked'
)
