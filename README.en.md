# VertaFlux

[Русский](README.md) · [Version 1.23.25](VERSION) · [Changelog](CHANGELOG.md)

![VertaFlux](docs/assets/vertaflux-cover.jpg)

VertaFlux manages a personal or team proxy server. An administrator creates a user, enables
their protocols and shares a subscription URL or QR code. The panel manages NaiveProxy,
Mieru, Hysteria2, and VLESS REALITY / XHTTP. OpenFlux is enabled separately.

[Install](#install) · [Update](#update) · [Cascade monitoring](#cascade-monitoring) · [Troubleshooting](docs/troubleshooting.md#english)

## How it works

```mermaid
flowchart LR
    panel["VertaFlux panel"] -->|Subscription or QR| client["Client"]
    panel -.->|Configuration| entry["Proxy services on VPS"]
    client ==>|Connection| entry
    entry ==>|Direct egress| internet["Internet"]
    entry -.->|Cascade| exit["Exit VPS"]
    exit ==> internet
```

## Install

Use an **amd64** VPS with Debian 11–13 or Ubuntu 20.04, 22.04, or 24.04. Point the main
domain's A record to the server's public IPv4 address. A separate panel or subscription
hostname is optional. SSH-only access works without a panel hostname.

```bash
git clone --branch main https://github.com/arivano81/Panel-Naive-Mieru.git
cd Panel-Naive-Mieru
sudo bash install.sh
```

The installer asks for the domain, TLS email address, and access settings. It saves the panel
address, credentials, and check results in `/root/vertaflux-install-report.txt`. For SSH-only
access, run `ssh -L 3000:127.0.0.1:3000 root@vpn.example.com` and open `http://localhost:3000/`.

## Update

Under **Updates**, select **Update** on the component card. The button appears when the
VertaFlux catalog offers a newer compatible build. The confirmation shows which service is
affected. The panel verifies SHA-256 and updates one component at a time. Stop active
OpenFlux profiles before updating OpenFlux.

![VertaFlux Updates page in Russian showing available versions, update buttons, and restart warnings](docs/assets/vertaflux-updates.jpg)
*The Updates page showing example updates for Mita and Hysteria2.*

| Command | Use |
| --- | --- |
| `sudo bash update.sh` | Interactive update. Services may restart. |
| `sudo bash update.sh --panel-only -y` | Back up and update the web panel without restarting VPN services or changing their configuration. |
| `sudo bash update.sh --dry-run` | Preview planned changes. |
| `sudo bash update.sh --status` / `--doctor` | Inspect the installation and run diagnostics. |
| `sudo bash update.sh --rollback [ID]` | Restore a backup and restart services. Use `--status` to find the ID. |
| `sudo bash update.sh --repair` | Repair service configuration. |
| `sudo bash update.sh --expose <domain>` / `--ssh-only` | Change the panel access mode. |
| `bash update.sh --help` | See all operations, including `--force`. |

For Caddy, see [connection-preserving updates](docs/caddy-handover.md).

The updater saves its result and the backup path in `/root/vertaflux-update-report.txt`.
A panel-only update installs the new pages and features. Update the running cascade watchdog separately.

## Cascade monitoring

**Monitoring → Mieru cascade** shows checks for MITA, Redsocks, the local SOCKS5 listener, and the Exit server. It also shows descriptor usage, errors, and up to seven days of resource history. **Unverified** means the panel lacks enough data to assess a check. Additional firewall rules, for example, can prevent it from confirming that the probe followed the MITA redirect.

Use **Settings → Cascade → Redsocks resources** to import manual limits. Saving a profile leaves the service running. Applying changed limits restarts only Redsocks and may interrupt active TCP connections through the cascade. [Configure limits and diagnostics](docs/admin-guide.en.md#redsocks-limits)

## Documentation

- [Administration guide](docs/admin-guide.en.md)
- [Troubleshooting and access recovery with recover_access.sh](docs/troubleshooting.md#english) · [Karing REALITY error](docs/troubleshooting.md#karing-and-vless-reality)
- [Feature review and test coverage in Russian](docs/feature-review.md)
- [Security policy](SECURITY.md) · [Roadmap](ROADMAP.md) · [MIT license](LICENSE)

[Parent project](https://github.com/cwash797-cmd/Panel-Naive-Mieru-by-RIXXX)
