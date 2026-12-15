#!/usr/bin/env python3
"""Validate Mieru migration data and compare snapshots without printing secrets."""

import argparse
import hashlib
import hmac
import json
import re
import sys


def read_config(path):
    with open(path, encoding="utf-8") as stream:
        config = json.load(stream, object_pairs_hook=unique_keys)
    if isinstance(config, dict) and config.get("format") == "vertaflux-legacy-mieru":
        if config.get("schema") != 1:
            raise ValueError("Unsupported export schema")
        config = config.get("mitaConfig")
    return config


def unique_keys(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("Duplicate JSON field")
        result[key] = value
    return result


def validate(config):
    if not isinstance(config, dict) or not isinstance(config.get("users"), list) or not config["users"]:
        raise ValueError("Expected a non-empty Mieru users list")
    bindings = config.get("portBindings")
    if not isinstance(bindings, list) or not bindings:
        raise ValueError("Expected a non-empty Mieru portBindings list")
    names = set()
    for user in config["users"]:
        if not isinstance(user, dict):
            raise ValueError("Invalid Mieru user record")
        name = user.get("name")
        if not isinstance(name, str) or not name or name in names:
            raise ValueError("Invalid or duplicate Mieru username")
        names.add(name)
        password = user.get("password", "")
        hashed = user.get("hashedPassword", "")
        if (not isinstance(password, str) or not isinstance(hashed, str)
                or (hashed and not re.fullmatch(r"[0-9a-fA-F]{64}", hashed))
                or not (password or hashed)):
            raise ValueError("User is missing a usable Mieru credential")
        if password and hashed:
            expected = hashlib.sha256(password.encode() + b"\x00" + name.encode()).hexdigest()
            if not hmac.compare_digest(expected, hashed.lower()):
                raise ValueError("Mieru password and hash disagree")
        if any(type(user[key]) is not bool for key in ("allowPrivateIP", "allowLoopbackIP") if key in user):
            raise ValueError("Invalid Mieru network permission")
    intervals = {"TCP": [], "UDP": []}
    for binding in bindings:
        if not isinstance(binding, dict) or binding.get("protocol") not in ("TCP", "UDP"):
            raise ValueError("Invalid Mieru binding protocol")
        if ("port" in binding) == ("portRange" in binding):
            raise ValueError("Expected exactly one of port or portRange")
        if "port" in binding:
            port = binding["port"]
            if type(port) is not int or not 1 <= port <= 65535:
                raise ValueError("Mieru port is outside 1–65535")
            start = end = port
        else:
            value = binding["portRange"]
            if not isinstance(value, str) or not re.fullmatch(r"[0-9]{1,5}-[0-9]{1,5}", value):
                raise ValueError("Invalid Mieru port range")
            start, end = map(int, value.split("-"))
            if not 1 <= start <= end <= 65535:
                raise ValueError("Invalid Mieru port range bounds")
        intervals[binding["protocol"]].append((start, end))
    for protocol, ranges in intervals.items():
        last_end = 0
        for start, end in sorted(ranges):
            if start <= last_end:
                raise ValueError(f"Overlapping Mieru {protocol} bindings at port {start}")
            last_end = end
    return config


def plan(config, domain):
    label = r"[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?"
    if len(domain) > 253 or not re.fullmatch(rf"{label}(?:\.{label})+", domain):
        raise ValueError("Invalid organization email domain")
    emails = set()
    for user in config["users"]:
        name = user["name"]
        if not re.fullmatch(r"[a-zA-Z0-9_.-]{1,64}", name) or name.startswith(".") or name.endswith(".") or ".." in name:
            raise ValueError("A source username needs an explicit VertaFlux/email mapping")
        email = f"{name}@{domain}".lower()
        if email in emails or len(email) > 254:
            raise ValueError("Generated email collision or length limit")
        emails.add(email)
    known = sum(bool(user.get("password")) for user in config["users"])
    return {
        "users": len(emails),
        "usersWithPlaintext": known,
        "usersNeedingNewNaiveHy2Credentials": len(emails) - known,
        "portBindings": len(config["portBindings"]),
        "requestedProtocols": ["mieru", "naive", "hy2", "vless"],
    }


def verify(source, candidate):
    def normalized(config):
        return {**config, "users": sorted(config["users"], key=lambda user: user["name"])}

    def canonical(config):
        return json.dumps(normalized(config), sort_keys=True, separators=(",", ":")).encode()

    if not hmac.compare_digest(canonical(source), canonical(candidate)):
        raise ValueError("Mieru snapshots differ")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    for command in ("validate", "plan", "verify"):
        sub = commands.add_parser(command)
        sub.add_argument("source")
        if command == "plan":
            sub.add_argument("--email-domain", required=True)
        if command == "verify":
            sub.add_argument("candidate")
    args = parser.parse_args()
    try:
        source = validate(read_config(args.source))
        if args.command == "plan":
            print(json.dumps(plan(source, args.email_domain), indent=2))
        elif args.command == "verify":
            verify(source, validate(read_config(args.candidate)))
            print(f"Mieru snapshots match. Users: {len(source['users'])}")
    except (OSError, UnicodeError, json.JSONDecodeError):
        parser.exit(1, "Could not read Mieru snapshot JSON.\n")
    except ValueError as error:
        parser.exit(1, f"{error}\n")


if __name__ == "__main__":
    sys.exit(main())
