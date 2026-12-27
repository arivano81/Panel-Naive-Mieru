#!/usr/bin/env bash
set -euo pipefail
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
work=$(mktemp -d)
trap 'if [[ -n "${vm_pid:-}" ]]; then kill "$vm_pid" 2>/dev/null || true; wait "$vm_pid" || true; fi; rm -rf -- "$work"' EXIT

image=debian-13-genericcloud-amd64.qcow2
url=https://cloud.debian.org/images/cloud/trixie/latest
curl -fsSL --retry 3 --max-time 180 "$url/SHA512SUMS" -o "$work/SHA512SUMS"
curl -fsSL --retry 3 --max-time 180 "$url/$image" -o "$work/$image"
(cd "$work"; awk -v file="$image" '$2 == file || $2 == "*"file' SHA512SUMS | sha512sum -c -)
qemu-img resize "$work/$image" 10G

ssh-keygen -q -t ed25519 -N '' -f "$work/id_ed25519"
printf '#cloud-config\nssh_authorized_keys:\n  - %s\n' "$(cat "$work/id_ed25519.pub")" >"$work/user-data"
printf 'instance-id: vertaflux-mieru-ci\nlocal-hostname: mieru-canary\n' >"$work/meta-data"
cloud-localds "$work/seed.img" "$work/user-data" "$work/meta-data"

accel=tcg
if [[ -r /dev/kvm && -w /dev/kvm ]]; then accel=kvm
elif [[ -c /dev/kvm ]]; then
  sudo setfacl -m "u:$(id -un):rw" /dev/kvm
  accel=kvm
fi
qemu-system-x86_64 -machine "accel=$accel" -m 3072 -smp 2 -display none \
  -serial "file:$work/serial.log" -drive "file=$work/$image,if=virtio,format=qcow2" \
  -drive "file=$work/seed.img,if=virtio,format=raw" \
  -nic user,model=virtio-net-pci,hostfwd=tcp:127.0.0.1:2222-:22 >"$work/qemu.log" 2>&1 &
vm_pid=$!
guest=(ssh -i "$work/id_ed25519" -p 2222 -o BatchMode=yes -o ConnectTimeout=3
  -o StrictHostKeyChecking=accept-new -o "UserKnownHostsFile=$work/known_hosts" debian@127.0.0.1)
for ((attempt=0; attempt<80; attempt++)); do
  if "${guest[@]}" true 2>/dev/null; then break; fi
  if ! kill -0 "$vm_pid" 2>/dev/null; then break; fi
  sleep 2
done
if ! "${guest[@]}" 'cloud-init status --wait && test "$(ps -p 1 -o comm=)" = systemd'; then
  tail -n 50 "$work"/{qemu,serial}.log
  exit 1
fi
"${guest[@]}" 'sudo apt-get update && sudo apt-get install -y --no-install-recommends ca-certificates curl jq python3'
git -C "$root" archive HEAD | "${guest[@]}" 'mkdir -p ~/vertaflux && tar -x -C ~/vertaflux'

reboot_guest() {
  local boot_id rebooted attempt
  boot_id=$("${guest[@]}" 'cat /proc/sys/kernel/random/boot_id')
  "${guest[@]}" 'sudo systemctl --no-block reboot'
  for ((attempt=0; attempt<80; attempt++)); do
    rebooted=$("${guest[@]}" 'cat /proc/sys/kernel/random/boot_id' 2>/dev/null || true)
    if [[ -n "$rebooted" && "$rebooted" != "$boot_id" ]]; then return; fi
    sleep 2
  done
  echo 'The disposable guest did not return with a new boot ID' >&2
  return 1
}

if [[ ${1:-} == --cascade-capacity ]]; then
  "${guest[@]}" 'cd ~/vertaflux && sudo env VERTAFLUX_DISPOSABLE_GUEST=1 bash tests/cascade-capacity-canary.sh'
  reboot_guest
  "${guest[@]}" 'cd ~/vertaflux && sudo env VERTAFLUX_DISPOSABLE_GUEST=1 bash tests/cascade-capacity-canary.sh verify-boot'
elif [[ ${1:-} == --warp ]]; then
  "${guest[@]}" 'cd ~/vertaflux && sudo env VERTAFLUX_DISPOSABLE_GUEST=1 bash tests/warp-systemd-canary.sh'
elif [[ ${1:-} == --openflux ]]; then
  "${guest[@]}" 'sudo apt-get install -y --no-install-recommends nodejs openssl'
  "${guest[@]}" 'sudo install -d /etc/vertaflux && echo "{\"components\":{}}" | sudo tee /etc/vertaflux/components.json >/dev/null'
  openflux_guest() {
    "${guest[@]}" "cd ~/vertaflux && sudo env VERTAFLUX_DISPOSABLE_GUEST=1 bash tests/openflux-systemd-canary.sh $*"
  }
  openflux_guest prepare 127.0.0.1 18445
  openflux_guest rollback
  reboot_guest
  openflux_guest verify
  openflux_guest cleanup
elif [[ ${1:-} == --clean ]]; then
  "${guest[@]}" 'cd ~/vertaflux && sudo env VERTAFLUX_DISPOSABLE_GUEST=1 bash tests/clean-install-canary.sh'
elif [[ ${1:-} == --update ]]; then
  git -C "$root" archive "$2" | "${guest[@]}" 'mkdir -p ~/vertaflux-before && tar -x -C ~/vertaflux-before'
  "${guest[@]}" 'cd ~/vertaflux && sudo env VERTAFLUX_DISPOSABLE_GUEST=1 bash tests/update-subscriptions-canary.sh ~/vertaflux-before'
elif [[ ${1:-} == --panel-only ]]; then
  git -C "$root" archive "$2" | "${guest[@]}" 'mkdir -p ~/vertaflux-before && tar -x -C ~/vertaflux-before'
  "${guest[@]}" 'cd ~/vertaflux && sudo env VERTAFLUX_DISPOSABLE_GUEST=1 bash tests/panel-only-traffic-canary.sh ~/vertaflux-before'
  reboot_guest
  "${guest[@]}" 'cd ~/vertaflux && sudo env VERTAFLUX_DISPOSABLE_GUEST=1 bash tests/domain-change-reboot.sh'
else
  "${guest[@]}" 'cd ~/vertaflux && sudo env VERTAFLUX_DISPOSABLE_GUEST=1 bash tests/mieru-migration-canary.sh --systemd'
fi
