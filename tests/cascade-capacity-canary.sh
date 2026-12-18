#!/usr/bin/env bash
set -Eeuo pipefail

[[ ${VERTAFLUX_DISPOSABLE_GUEST:-} == 1 && $EUID == 0 && $(ps -p 1 -o comm=) == systemd ]]
[[ ! -e /etc/systemd/system/mieru.service && ! -e /var/lib/vertaflux/cascade-mieru.state ]]
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
cascade="$root/panel/scripts/cascade_mieru.sh"
work=$(mktemp -d)
dropin=/etc/systemd/system/redsocks.service.d/cascade.conf
exit_ns=vf-cascade-exit
origin_ns=vf-cascade-origin
cert="$work/origin.crt"
mark="https://198.51.100.2:19443"
processes=()
cleanup() {
  local status=$?
  if (( status )); then
    journalctl -b -u redsocks -u mieru -n 55 --no-pager || true
    tail -n 25 "$work/"*.log 2>/dev/null || true
  fi
  if (( ${#processes[@]} )); then kill "${processes[@]}" 2>/dev/null || true; fi
  rm -f /etc/cron.d/mieru-cascade-watchdog
  systemctl stop mieru redsocks 2>/dev/null || true
  ip netns del "$origin_ns" 2>/dev/null || true
  ip netns del "$exit_ns" 2>/dev/null || true
  wait || true
  rm -rf -- "$work"
}
trap cleanup EXIT
trap 'printf "Cascade capacity canary failed at line %s\n" "$LINENO" >&2' ERR

apt-get install -y --no-install-recommends redsocks iptables openssl wget
id mita >/dev/null 2>&1 || useradd --system --user-group mita
install -d -o mita -g mita /var/lib/mita "$work/entry" "$work/exit"
chmod 0755 "$work"

# Entry and Exit are real Mieru peers. A separate origin namespace records
# the source address of every request; Entry has no direct route to it.
ip netns add "$exit_ns"
ip netns add "$origin_ns"
ip link add vf-entry type veth peer name vf-exit-in netns "$exit_ns"
ip addr add 192.0.2.1/30 dev vf-entry
ip link set vf-entry up
ip -n "$exit_ns" addr add 192.0.2.2/30 dev vf-exit-in
ip -n "$exit_ns" link set vf-exit-in up
ip -n "$exit_ns" link set lo up
ip -n "$exit_ns" link add vf-exit-out type veth peer name vf-origin netns "$origin_ns"
ip -n "$exit_ns" addr add 198.51.100.1/30 dev vf-exit-out
ip -n "$exit_ns" link set vf-exit-out up
ip -n "$origin_ns" addr add 198.51.100.2/30 dev vf-origin
ip -n "$origin_ns" link set vf-origin up
ip -n "$origin_ns" link set lo up
ip route replace 198.51.100.2/32 via 192.0.2.2 dev vf-entry
# Exit forwards only through Mita. Its kernel must not route Entry packets.
ip netns exec "$exit_ns" sysctl -qw net.ipv4.ip_forward=0

openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj '/CN=198.51.100.2' \
  -addext 'subjectAltName=IP:198.51.100.2' -keyout "$work/origin.key" -out "$cert" 2>/dev/null
install -m 0644 "$cert" /usr/local/share/ca-certificates/vertaflux-cascade-capacity.crt
update-ca-certificates >/dev/null
ip netns exec "$origin_ns" python3 "$root/tests/cascade-https-load.py" serve "$cert" "$work/origin.key" > "$work/origin.log" 2>&1 &
processes+=("$!")

asset=$(jq -er '.components[] | select(.name == "mita").artifacts[] | select(.arch == "linux-amd64")' "$root/supply-chain/components.json")
curl -fsSL --retry 3 --max-time 90 "$(jq -er .url <<< "$asset")" -o "$work/mita.deb"
printf '%s  %s\n' "$(jq -er .sha256 <<< "$asset")" "$work/mita.deb" | sha256sum --check
dpkg-deb -x "$work/mita.deb" "$work/mita"
mita="$work/mita/usr/bin/mita"
pass=vertaflux-cascade-fixture
run_mita() {
  local label="$1"
  shift
  local -a command=()
  if [[ "$label" == exit ]]; then command=(ip netns exec "$exit_ns"); fi
  "${command[@]}" runuser -u mita -- env MITA_CONFIG_FILE="$work/$label/config.pb" \
    MITA_UDS_PATH="$work/$label/mita.sock" "$mita" "$@"
}
start_mita() {
  local label="$1" port="$2" ready=false
  jq -nc --arg user "$label" --arg password "$pass" --argjson port "$port" \
    '{portBindings:[{protocol:"TCP",$port}],users:[{name:$user,$password,allowPrivateIP:true}],mtu:1400}' > "$work/$label/server.json"
  run_mita "$label" run > "$work/$label.log" 2>&1 &
  processes+=("$!")
  for _ in {1..30}; do
    if run_mita "$label" status >/dev/null 2>&1; then ready=true; break; fi
    sleep 0.3
  done
  "$ready"
  run_mita "$label" apply config "$work/$label/server.json"
  run_mita "$label" start
}
start_mita exit 19161
start_mita entry 19160
apply_cascade() (
  # Exercise the API's setup implementation without its public IP probe.
  source <(sed '/^case "\$ACTION" in/,$d' "$cascade") setup \
    --exit-host 192.0.2.2 --exit-port-start 19161 --exit-port-end 19161 --exit-user exit --exit-pass-stdin <<< "$pass"
  do_status() { :; }
  do_setup
)
apply_cascade
rm -f /etc/cron.d/mieru-cascade-watchdog
sha256sum /etc/redsocks.conf "$dropin" > "$work/expected-config"
sed -i '/redsocks_conn_max[[:space:]]*=/d' /etc/redsocks.conf
sed -i 's/^LimitNOFILE=.*/LimitNOFILE=1024/' "$dropin"
systemctl daemon-reload
systemctl restart redsocks
assert_redsocks_startup() {
  local capacity="$1" descriptors="$2" pid
  pid=$(systemctl show redsocks -p MainPID --value)
  [[ $(awk '/^Max open files / { print $4 }' "/proc/$pid/limits") == "$descriptors" ]]
  for _ in {1..20}; do
    if journalctl -b -u redsocks "_PID=$pid" --no-pager -o cat | grep -Fx "redsocks started, conn_max=$capacity" >/dev/null; then
      echo "Verified running redsocks startup with conn_max=$capacity and soft nofile=$descriptors"
      return
    fi
    sleep 0.25
  done
  return 1
}
assert_redsocks_startup 128 1024
apply_cascade
rm -f /etc/cron.d/mieru-cascade-watchdog
sha256sum --check "$work/expected-config"
assert_redsocks_startup 2048 16384

# Test the generated watchdog against the fixture, using its real probes and
# recovery logic. The scheduled job is disabled only inside this disposable VM.
sed -e "s|https://api.ipify.org|$mark|" \
    -e "s|/var/log/cascade-watchdog.log|$work/watchdog.log|" \
    /usr/local/bin/mieru-watchdog.sh > "$work/watchdog"
touch "$work/watchdog.log"
unit_ids() { systemctl show redsocks mieru -p MainPID -p InvocationID; }
unit_ids > "$work/units-before"

jq -nc --arg password "$pass" '{profiles:[{profileName:"test",user:{name:"entry",$password},
  servers:[{ipAddress:"127.0.0.1",portBindings:[{port:19160,protocol:"TCP"}]}],mtu:1400,
  multiplexing:{level:"MULTIPLEXING_LOW"}}],activeProfile:"test",rpcPort:18965,socks5Port:19080}' > "$work/client.json"
MIERU_CONFIG_FILE="$work/client.pb" mieru apply config "$work/client.json"
MIERU_CONFIG_FILE="$work/client.pb" mieru run > "$work/load-client.log" 2>&1 &
processes+=("$!")
for _ in {1..30}; do
  if [[ -n $(ss -H -ltn 'sport = :19080') ]]; then break; fi
  kill -0 "${processes[-1]}"
  sleep 0.25
done
python3 "$root/tests/cascade-https-load.py" load "$cert" 1
observation_start=$(date -u '+%F %T UTC')
python3 "$root/tests/cascade-https-load.py" load "$cert" 256 "$work" > "$work/https-load.log" 2>&1 &
load_pid=$!
processes+=("$load_pid")
for _ in {1..120}; do
  [[ -f "$work/load-ready" ]] && break
  kill -0 "$load_pid"
  sleep 0.5
done
[[ -f "$work/load-ready" ]]
for _ in {1..3}; do
  established=$(ss -H -tn state established 'sport = :12345' | wc -l)
  [[ "$established" -ge 256 ]]
  bash "$work/watchdog"
  sleep 10
done
touch "$work/load-release"
wait "$load_pid"
cat "$work/https-load.log"
unit_ids | cmp - "$work/units-before"
[[ ! -s "$work/watchdog.log" ]]
journalctl -b -u redsocks --since "$observation_start" --no-pager -o cat > "$work/redsocks-load.log"
if grep -Ei 'reached redsocks_conn_max|too many open files|accept.*backoff' "$work/redsocks-load.log"; then
  echo 'redsocks reported connection or descriptor exhaustion during load' >&2
  exit 1
fi
echo "Observation: $observation_start to $(date -u '+%F %T UTC'); 256 verified HTTPS sessions, three watchdog probes, zero saturation events or restarts"
