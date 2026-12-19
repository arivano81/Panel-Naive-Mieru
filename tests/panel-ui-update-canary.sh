#!/usr/bin/env bash
# Sourced by the disposable guest traffic canary after its SSH updater check.
[[ ${VERTAFLUX_DISPOSABLE_GUEST:-} == 1 && $EUID == 0 ]]
curl -fsS -D "$work/panel-index-headers" "$api/" > "$work/panel-index"
grep -qi '^Cache-Control: no-store' "$work/panel-index-headers"
app_asset=$(sed -n 's/.*src="\(app\.js?v=[0-9a-f]\{16\}\)".*/\1/p' "$work/panel-index")
[[ -n "$app_asset" ]]
curl -fsS "$api/$app_asset" | cmp - /opt/panel-naive-mieru/public/app.js

candidate="$work/panel-candidate"
mkdir "$candidate"
cp -a "$root/panel" "$root/update.sh" "$root/install.sh" "$root/uninstall.sh" "$root/CHANGELOG.md" "$candidate/"
IFS=. read -r major minor patch <<< "$version"
target_version="$major.$minor.$((patch + 1))"
printf '%s\n' "$target_version" > "$candidate/VERSION"
node - "$candidate" "$target_version" <<'NODE'
const fs = require('node:fs');
const [dir, version] = process.argv.slice(2);
for (const file of ['package.json', 'package-lock.json']) {
  const name = `${dir}/panel/${file}`;
  const value = JSON.parse(fs.readFileSync(name, 'utf8'));
  value.version = version;
  if (value.packages) value.packages[''].version = version;
  fs.writeFileSync(name, JSON.stringify(value, null, 2) + '\n');
}
NODE
git -C "$candidate" init -q
git -C "$candidate" config user.name Fixture
git -C "$candidate" config user.email fixture@vertaflux.test
git -C "$candidate" add .
git -C "$candidate" commit -qm "Healthy candidate"
good_commit=$(git -C "$candidate" rev-parse HEAD)
# A valid JS file that fails during startup, after the genuine update has stopped PM2.
printf '\nthrow new Error("Intentional fixture startup failure");\n' >> "$candidate/panel/server/index.js"
git -C "$candidate" add panel/server/index.js
git -C "$candidate" commit -qm "Unhealthy candidate"
bad_commit=$(git -C "$candidate" rev-parse HEAD)
git config --system "url.file://$candidate.insteadOf" https://github.com/arivano81/Panel-Naive-Mieru.git

# Only the disposable panel sees the synthetic GitHub ref. The real updater
# still downloads and checks out the selected immutable commit via Git.
cat > "$work/catalog-hook.cjs" <<'NODE'
const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');
const { Readable } = require('node:stream');
const { EventEmitter } = require('node:events');
const request = https.get;
const file = name => fs.readFileSync(path.join(__dirname, name), 'utf8').trim();
https.get = (url, options, callback) => {
  const prefix = 'https://api.github.com/repos/arivano81/Panel-Naive-Mieru/';
  if (!String(url).startsWith(prefix)) return request(url, options, callback);
  const commit = file('confirmed-commit');
  const route = String(url).slice(prefix.length);
  const data = route === 'git/ref/heads/main' ? { object: { sha: commit } } :
    route.startsWith('contents/VERSION?') || route === `contents/supply-chain/components.json?ref=${commit}` ?
      { encoding: 'base64', content: Buffer.from(route.startsWith('contents/VERSION?') ?
        file('confirmed-version') : '{"schema":1,"components":[]}').toString('base64') } : null;
  const req = new EventEmitter();
  queueMicrotask(() => {
    const response = Readable.from([JSON.stringify(data)]);
    response.statusCode = data ? 200 : 404;
    callback(response);
  });
  return req;
};
NODE
printf '%s\n' "$bad_commit" > "$work/confirmed-commit"
printf '%s\n' "$target_version" > "$work/confirmed-version"
NODE_OPTIONS="--require=$work/catalog-hook.cjs" pm2 restart panel-naive-mieru --update-env >/dev/null
login

rm -f "$work/send-during" "$work/send-after"
stream_pids=()
for route in "${routes[@]}"; do
  proxy_curl "$route" --no-buffer --max-time 240 "http://$origin_ip:$origin_port/hold/web-$route" \
    > "$work/stream-$route" 2> "$work/transfer-$route.log" &
  stream_pids+=("$!"); pids+=("$!")
done
await_phase before
services > "$work/web-services"
identities | sha256sum > "$work/web-identities"
link > "$work/web-link"

update_request() {
  jq -nc --arg password "$admin_password" --arg commit "$1" '{$password,$commit}'
}
status_path=/var/lib/vertaflux/panel-update/status.json
wait_for_job() {
  local expected=$1 status
  for _ in {1..120}; do
    status=$(jq -r '.status' "$status_path" 2>/dev/null || true)
    case "$status" in
      starting|running|'') sleep 1 ;;
      *) [[ "$status" == "$expected" ]] || { echo "Panel update ended with $status instead of $expected" >&2; return 1; }; return ;;
    esac
  done
  echo 'Panel update did not report a terminal result' >&2
  return 1
}
code=$(update_request "$bad_commit" | curl -sS -b "$work/cookies" -H 'Content-Type: application/json' \
  --data @- -o /dev/null -w '%{http_code}' "$api/api/updates/panel")
[[ $code == 403 && ! -e "$status_path" ]]
update_request "$bad_commit" | write_api --data @- "$api/api/updates/panel" |
  jq -e --arg version "$target_version" '.job.version == $version' >/dev/null
for _ in {1..450}; do
  if ! curl -fsS --max-time 0.5 "$api/" >/dev/null 2>&1; then touch "$work/send-during"; break; fi
  sleep 0.2
done
[[ -e "$work/send-during" ]]
await_phase during
wait_for_job rolledBack
login
curl -fsS -b "$work/cookies" "$api/api/updates/panel" | jq -e '.job.status == "rolledBack"' >/dev/null
[[ $(sed -n 's/^panel_version=//p' /etc/vertaflux/version) == "$version" ]]
services | cmp - "$work/web-services"
identities | sha256sum | cmp - "$work/web-identities"
link | cmp - "$work/web-link"
echo 'Web update restored the previous panel after a failed startup with unchanged live VPN processes and user identities'

printf '%s\n' "$good_commit" > "$work/confirmed-commit"
update_request "$good_commit" | write_api --data @- "$api/api/updates/panel" |
  jq -e --arg version "$target_version" '.job.version == $version' >/dev/null
wait_for_job succeeded
login
curl -fsS -b "$work/cookies" "$api/api/updates/panel" | jq -e '.job.status == "succeeded"' >/dev/null
[[ $(sed -n 's/^panel_version=//p' /etc/vertaflux/version) == "$target_version" ]]
backup=$(sed -n 's/^Backup: //p' /root/vertaflux-update-report.txt)
[[ $(stat -c '%a' "$backup") == 700 ]]
[[ $(sqlite3 -readonly "$backup/db.sqlite" 'PRAGMA quick_check;') == ok ]]
services | cmp - "$work/web-services"
identities | sha256sum | cmp - "$work/web-identities"
link | cmp - "$work/web-link"
sha256sum --quiet -c "$work/vpn.sha256"
touch "$work/send-after"
for i in "${!routes[@]}"; do
  wait "${stream_pids[i]}"
  grep -v '^tick$' "$work/stream-${routes[i]}" | cmp - <(printf 'before\nduring\nafter\n')
  echo "Live ${routes[i]} stream survived web update rollback and successful activation"
done
git config --system --unset "url.file://$candidate.insteadOf"
# The following reboot must start PM2 without the disposable catalog hook.
NODE_OPTIONS='' pm2 restart panel-naive-mieru --update-env >/dev/null
pm2 save >/dev/null
login
