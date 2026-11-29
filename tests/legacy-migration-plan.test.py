import json
import subprocess
import sys
from pathlib import Path
from tempfile import TemporaryDirectory


script = Path(__file__).resolve().parents[1] / "scripts" / "migrate-legacy-mieru.py"
secret = "ab" * 32
config = {
    "users": [
        {"name": f"Staff{i}", "password": "", "hashedPassword": secret,
         "allowPrivateIP": True, "allowLoopbackIP": True}
        for i in range(28)
    ],
    "portBindings": [{"protocol": "TCP", "portRange": "10000-10060"}],
    "mtu": 1400,
    "loggingLevel": "INFO",
}


def run(*args, expect=0):
    result = subprocess.run([sys.executable, str(script), *map(str, args)],
                            text=True, capture_output=True)
    assert secret not in result.stdout + result.stderr
    assert result.returncode == expect, result.stderr
    return result.stdout


with TemporaryDirectory() as temp:
    source = Path(temp) / "source.json"
    actual = Path(temp) / "actual.json"
    source.write_text(json.dumps({"format": "vertaflux-legacy-mieru", "schema": 1,
                                  "mitaConfig": config}), encoding="utf-8")
    result = json.loads(run("plan", source, "--email-domain", "organization.example"))
    assert result["users"] == result["usersNeedingNewNaiveHy2Credentials"] == 28
    actual.write_text(json.dumps({**config, "users": config["users"][::-1]}), encoding="utf-8")
    run("verify", source, actual)
    config["users"][0]["hashedPassword"] = "cd" * 32
    actual.write_text(json.dumps(config), encoding="utf-8")
    run("verify", source, actual, expect=1)
    config["users"][0]["hashedPassword"] = ""
    actual.write_text(json.dumps(config), encoding="utf-8")
    run("validate", actual, expect=1)
    config["users"][0]["hashedPassword"] = secret
    config["users"][0]["password"] = "different-password"
    actual.write_text(json.dumps(config), encoding="utf-8")
    run("validate", actual, expect=1)
    config["users"][0]["password"] = ""
    config["users"][1]["name"] = "staff0"
    actual.write_text(json.dumps(config), encoding="utf-8")
    run("plan", actual, "--email-domain", "organization.example", expect=1)
    run("plan", source, "--email-domain", "https://organization.example", expect=1)

print("Migration validation and comparison passed")
