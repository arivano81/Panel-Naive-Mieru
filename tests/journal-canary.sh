#!/usr/bin/env bash
# Sourced after the full update on a disposable VM.
(
  set -euo pipefail
  iso='^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z'
  tz_before=$(readlink /etc/localtime)
  curl -fsS -b "$work/cookies" "$api/api/logs/panel?lines=100" | jq -er '.logs' > "$work/logs-after-panel"
  curl -fsS -b "$work/cookies" "$api/api/logs/xray?lines=30" | jq -er '.logs' > "$work/logs-after-xray"
  grep -qE "$iso \[HTTP\] GET " "$work/logs-after-panel"
  grep -qE "$iso \[(INFO|WARN|ERROR)\] " "$work/logs-after-panel"
  grep -qE "$iso .*xray" "$work/logs-after-xray"

  # Carry a source timestamp like Hysteria's and exercise an actual unit exit.
  unit=vertaflux-log-canary
  if systemd-run --quiet --wait --unit="$unit" bash -c '
    echo "2026-07-01T10:00:00+02:00 INFO client disconnected"
    echo "WARN apply failed: unknown directive password=fixture-journal-secret" >&2
    exit 23
  '; then
    echo 'Expected the disposable journal fixture to fail' >&2
    exit 1
  fi
  journalctl --sync
  TZ=Pacific/Honolulu node - "$panel/server/serviceLogs.js" "$unit" > "$work/journal-canary" <<'NODE'
const { readUnitLog } = require(process.argv[2]);
console.log(readUnitLog(process.argv[3], 30));
NODE
  grep -qE "$iso .*2026-07-01T10:00:00\+02:00 INFO client disconnected" "$work/journal-canary"
  grep -qE "$iso .*WARN apply failed: unknown directive password=\[REDACTED\]" "$work/journal-canary"
  grep -qE "$iso .*status=23" "$work/journal-canary"
  if grep -Fq 'fixture-journal-secret' "$work/journal-canary"; then
    echo 'Journal output contained the fixture secret' >&2
    exit 1
  fi
  [[ $(readlink /etc/localtime) == "$tz_before" ]]
  echo 'Journal diagnostics correlate UTC HTTP, runtime and systemd records and preserve disconnect, validation and process-exit details'

  policy=/etc/logrotate.d/vertaflux
  grep -Fq '/root/.pm2/logs/panel-naive-mieru-out.log' "$policy"
  grep -Fq '/root/.pm2/logs/panel-naive-mieru-error.log' "$policy"
  log="$work/rotation.log"
  { printf '%s {\n' "$log"; tail -n +2 "$policy"; } > "$work/rotation.conf"
  truncate -s 11M "$log"
  chmod 0640 "$log"
  printf 'fixture-rotation\n' >> "$log"
  logrotate -s "$work/rotation.state" "$work/rotation.conf"
  [[ ! -s $log && $(stat -c '%a' "$log") == 640 ]]
  tail -n 1 "$log.1" | grep -Fxq 'fixture-rotation'
  printf 'fixture-followup\n' >> "$log"
  logrotate -f -s "$work/rotation.state" "$work/rotation.conf"
  grep -Fxq 'fixture-followup' "$log.1"
  gzip -t "$log.2.gz"
  echo 'Installed logrotate policy rotates above 10 MiB on invocation, preserves permissions and compresses the previous generation'
)
