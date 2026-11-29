#!/usr/bin/env bash
set -euo pipefail

# Read-only export from the legacy Mieru panel. It does not stop or reload mita.
[[ ${EUID:-$(id -u)} -eq 0 ]] || { echo 'Run as root.' >&2; exit 1; }
command -v mita >/dev/null || { echo 'mita is not installed or not in PATH.' >&2; exit 1; }
command -v python3 >/dev/null || { echo 'python3 is required.' >&2; exit 1; }

output=${1:-./vertaflux-mieru-export.json}
[[ ! -e "$output" ]] || { echo "Refusing to overwrite: $output" >&2; exit 1; }
umask 077
script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
raw=$(mktemp)
trap 'rm -f "$raw"' EXIT
mita describe config >"$raw" 2>/dev/null || { echo 'Could not read Mita configuration.' >&2; exit 1; }
python3 "$script_dir/migrate-legacy-mieru.py" validate "$raw"

python3 - "$raw" "$output" <<'PY'
import datetime, json, os, socket, sys

source, target = sys.argv[1:]
with open(source, encoding="utf-8") as stream:
    config = json.load(stream)

users = config.get("users")
bindings = config.get("portBindings")

payload = {
    "format": "vertaflux-legacy-mieru",
    "schema": 1,
    "exportedAt": datetime.datetime.now(datetime.timezone.utc).isoformat(),
    "sourceHost": socket.gethostname(),
    "mitaConfig": config,
}
with open(target, "x", encoding="utf-8") as stream:
    json.dump(payload, stream, ensure_ascii=False, indent=2)
    stream.write("\n")
os.chmod(target, 0o600)
print(f"Exported {len(users)} users and {len(bindings)} port bindings to {target}")
print("CONFIDENTIAL: the file contains Mieru credentials; keep it root-only.")
PY
