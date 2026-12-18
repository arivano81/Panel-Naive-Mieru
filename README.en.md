[🇷🇺 Русский](README.md) | [🇬🇧 English](README.en.md)

---

<div align="center">

# VertaFlux

**v1.23.13** — Proxy server control panel for Debian or Ubuntu with NaiveProxy, Mieru, Hysteria2, and VLESS/Xray. Administrators can enable OpenFlux separately.

![VertaFlux server with green and blue network lines](docs/assets/vertaflux-cover.jpg)

[![GitHub](https://img.shields.io/badge/GitHub-arivano81-181717?logo=github)](https://github.com/arivano81/Panel-Naive-Mieru)
[![CI](https://github.com/arivano81/Panel-Naive-Mieru/actions/workflows/ci.yml/badge.svg)](https://github.com/arivano81/Panel-Naive-Mieru/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/License-MIT-blue?color=248cff)](LICENSE)

VertaFlux brings NaiveProxy, Mieru, Hysteria2, VLESS, and OpenFlux
into one approachable interface: one gateway, multiple access technologies, and
one user lifecycle.

</div>

---

## 🌿 About the project

VertaFlux is maintained independently. Changes are released and tested in this repository.
Use [`arivano81/Panel-Naive-Mieru`](https://github.com/arivano81/Panel-Naive-Mieru) for installation
and updates.

See the [Russian guide](README.md) for the architecture diagrams, DNS setup, and step-by-step
administration instructions. This guide describes version 1.23.13 in `main`.

Project additions include:

- a first-run wizard after the initial login that explains protocol boundaries,
  shows the main, panel and subscription addresses, and highlights TOTP plus encrypted backups;
- **Debian 13** installation support;
- a protected post-installation report containing the panel address and administrator details;
- an access recovery utility for lost panel credentials;
- safe updates with `--doctor`, validated backups, `--rollback`, and automatic
  recovery when a new configuration fails its health check;
- clear documentation for the main, panel, and subscription DNS names;
- ongoing protocol and reliability improvements.

Read the changelog and make a backup before updating a production server.

---

## ✨ Features

| No. | Feature |
|-----|---------|
| 1 | Auto-installer: arch detection (**amd64 only**), caddy-forwardproxy-naive, Mieru .deb, systemd, NTP, UFW, config.json |
| 2 | User CRUD: SQLite, atomic Caddyfile + Mieru config rebuild on every change, expiry cron |
| 3 | Server settings: port changes, traffic-pattern presets, MTU, UFW auto-update |
| 4 | Client configs: Naive link, Mieru sing-box JSON, universal auto-fallback config, QR codes |
| 5 | Monitoring dashboard: WebSocket live metrics, traffic snapshots, quota alerts |
| 6 | `update.sh`: `--dry-run`, `--force`, `--panel-only`, `--expose`, `--ssh-only`, `--status`, `--doctor`, `--rollback`, `--repair`, `--help` |
| 7 | **Cascade / Relay**: `client → Entry → Exit → internet` for Naive, Mieru, and Hysteria2 |
| 8 | **Optional Hysteria2**: per-user traffic and quotas, account changes without a service restart in live authorization mode, and cascade |
| 9 | **One smart Sub-link**: `/sub/:token` selects base64 URIs for Shadowrocket or sing-box JSON for Karing |
| 10 | **VLESS REALITY and XHTTP**: pinned Xray, per-user UUIDs, client links, statistics, and transactional configuration |
| 11 | **OpenFlux**: isolated L4/Direct profiles with their own key, TCP port, systemd unit, UFW rule, and client bundle |

---

## 🖥 Supported OS

| Distro | Versions |
|--------|----------|
| Ubuntu | 20.04, 22.04, 24.04 |
| Debian | 11, 12, 13 |

**Architecture:** `x86_64` (amd64) — **only** *(caddy-forwardproxy-naive supports amd64 only)*  
> ⚠️ ARM64 and ARMv7 are not currently supported; the installer exits before changing the system.

---

## 🚀 Quick Start

```bash
# 1. Clone the repository
git clone --branch main https://github.com/arivano81/Panel-Naive-Mieru.git
cd Panel-Naive-Mieru

# 2. Run the installer as root
sudo bash install.sh
```

The wizard will prompt you for:
- Language (Russian / English) — **first question**
- Domain / hostname
- Subscription domain (optional, defaults to the VPN domain)
- TLS email (Caddy manages certificates automatically via TLS-ALPN-01)
- NaiveProxy port (default: `443`)
- Mieru port range (default: `2012-2022`)
- Fake site URL (default: `https://www.example.com`)
- Probe secret (default: auto-generated)
- Panel admin credentials
- UFW firewall setup (optional)
- Panel expose mode (SSH-only vs public)

Use `sudo bash install.sh --domain vpn.example.com --sub-domain sub.example.com` to set both hostnames explicitly. The installer stores both settings, renders the Caddy subscription route and includes the subscription base URL in its report. After restoring a panel, verify the saved hostnames and an existing subscription URL. Editing only the Caddyfile does not change the hostname advertised in client profiles.

---

## 🔒 Accessing the Panel

### SSH-only (default, most secure)
```bash
# From your local machine:
ssh -L 3000:127.0.0.1:3000 root@<your-server-ip>
# Then open: http://localhost:3000/
```

### Public mode
```bash
sudo bash update.sh --expose panel.example.com
# Panel available at: https://panel.example.com/<secret-webBasePath>/
# TLS and HTTP Basic Auth are handled by caddy-naive.
```

Return to SSH-only access with `sudo bash update.sh --ssh-only`. Public mode keeps the
panel process on loopback. Caddy serves the secret path over HTTPS and a neutral page
at the domain root.

To turn off the browser password prompt, clear **Require browser HTTP Basic Auth**
under **External access** and click **Apply**. Reopen the panel URL to verify that
the VertaFlux sign-in form appears. Select the checkbox again to restore the
browser prompt. Caddy applies the change with a configuration reload.

---

## 🧭 Panel Operations Guide

### First login and administrator security

Read `/root/vertaflux-install-report.txt` for the generated address and credentials. The first-run
wizard shows the VPN, panel, and subscription domains and reminds you to configure TOTP and an
encrypted backup. **Settings → Two-factor authentication** accepts any standard TOTP app. A secret
is activated only after the first valid code; disabling it requires the current password and code.

Every authenticated mutation is recorded in **Logs → Audit** without request bodies, passwords,
tokens, or query strings. Login, subscriptions, federation, backup secrets, and OpenFlux secret
exports have separate rate limits. Sessions rotate after login and password changes, and all
browser mutations carry a session-bound CSRF token.

**Logs** shows panel and systemd timestamps in ISO 8601 UTC. Any original timestamp embedded by
a service keeps its offset. Configuration failures retain the failed stage and diagnostic output.
The panel redacts secrets when it writes or displays logs. The system `logrotate` policy covers
panel, PM2, installer, and cascade watchdog files, keeping up to 14 archives. Caddy rolls its
access log independently.

The standard updater checks pinned Caddy and Mita releases. Xray, Hysteria2, and OpenFlux
have separate installation or update actions. `--panel-only` checks VPN processes, executables,
and configurations before and after the PM2 update. The installed inventory is recorded
in `/etc/vertaflux/components.json`. [Versions and test matrix](docs/supply-chain.md#версии-и-совместимость)

### Server settings and adaptive tuning

Check the primary VPN domain, Naive port, Mieru range, panel domain, subscription URL, and server
label in **Settings**. Prepare DNS and TLS before changing the domains. After a VPN domain change,
subscriptions return the updated profiles, including XHTTP profiles that used the shared VPN domain.
When changing the subscription domain, give clients the new URL. Their tokens, credentials and UUIDs
are preserved.
Caddy reloads its configuration when the domains change. NaiveProxy and VLESS XHTTP clients
may need to reconnect.

Select **Check certificates** in the domain settings to see whether the saved certificate and key
match and whether Caddy is serving that certificate. For a saved domain without a pair, choose
**Issue TLS** to retry Caddy's automatic ACME process. This can be used after fixing DNS.
The panel reports issuance after checking the certificate on disk and over TLS.

Choose **Reissue TLS** for an existing pair. This operation uses HTTP-01, which requires the
certificate authority to reach Caddy on TCP port 80. If ACME refuses reissuance, the previous
pair stays in use.

NaiveProxy/Caddy, Mieru, Hysteria2, and Xray use one safe tuning workflow:

`measure → recommend → preview diff → confirm → validate → apply one service → health check → rollback`

Recommendations are editable and stored in a bounded, secret-free history. Applying one protocol
does not restart unrelated VPN services. Hysteria2 remains opt-in and is installed from Settings;
existing users receive it when the administrator enables the protocol for them.

When Hysteria2 uses Caddy TLS files, VertaFlux restores read access after rotation at the same paths. When the public VPN domain changes, the panel checks the certificate SAN, validity period, and private key. If the current pair matches, Hysteria2 keeps running. For Caddy-managed certificates, the panel can select an existing trusted pair in Caddy storage. A path change restarts Hysteria2. If verification or startup fails, the panel restores the previous settings. Hysteria2's standalone ACME setup requires a separate domain-change procedure.

In the Hysteria2 card, choose **Enable user updates without restarting Hysteria2** to switch existing installations to live authorization. The switch restarts Hysteria2 once. Subsequent user changes apply while other sessions remain connected, and existing client profiles remain valid. Live authorization requires a running panel for new connections.

VertaFlux stores per-user Hysteria2 upload and download totals in SQLite and includes them in the shared quota. It samples when the statistics page is viewed and every minute in the background. During a normal stop, systemd takes a final sample even if the panel is offline. After a crash, data from the most recent successful sample survives. Traffic lost to a restart before the upgrade cannot be recovered.

### VLESS REALITY and XHTTP

VLESS is an optional Xray component on its own port. Install it from **Settings → VLESS / Xray**,
then enable VLESS per user. Each user receives an independent UUID; the REALITY private key never
leaves the server. The production REALITY target must be the server's own primary domain, whose
local certificate is checked before activation—popular third-party camouflage targets are rejected.

Xray 26.11.9 issues its target warning based on the configured `serverNames` and its port
warning when the REALITY listener is configured with anything other than a single port 443.
Both warnings can appear during successful configuration validation. Check TLS reachability
separately using the configured `target` and the certificate name.
[Xray name check](https://github.com/XTLS/Xray-core/blob/v26.11.9/infra/conf/transport_security.go#L163-L169) ·
[Xray port check](https://github.com/XTLS/Xray-core/blob/v26.11.9/infra/conf/xray.go#L185-L188)

XHTTP is a separate opt-in profile: Caddy terminates public TLS on a secret path and forwards h2c
to a loopback-only Xray inbound. REALITY and XHTTP links are generated separately. Configuration
changes validate candidates and roll both Caddy and Xray back together on failure.

For an emergency REALITY target correction without touching NaiveProxy, run:

```bash
bash panel/scripts/reconfigure_xray_reality.sh --check <primary-domain>
bash panel/scripts/reconfigure_xray_reality.sh <primary-domain>
```

The script preserves keys and UUIDs, restarts only Xray, and verifies that the Caddy/Naive PID did
not change.

### OpenFlux

OpenFlux is a working optional `L4/Direct` transport. It is deliberately isolated from shared users,
subscriptions, Caddy, Mieru, Hysteria2, and Xray, so its lifecycle never rewrites or restarts the
main VPN stack. Each profile has its own key, TCP port, hardened systemd unit, UFW rule, and client
bundle and supports one concurrently active client session.

To enable it from the panel:

1. Open **OpenFlux** and select **Install OpenFlux**. The panel verifies the pinned binary and
   installs it without opening a port or starting a profile.
2. Enter a profile name, a free TCP port from `1024–65535`, and the server's public domain or IP.
3. Create the profile, then download its client bundle after confirming the administrator password.
4. Start the profile. The panel opens only its assigned port, enables its unit, and verifies the
   listener; a failed health check rolls activation and the firewall rule back.
5. Confirm the profile is active and listening. Filtered per-profile logs are available in the same row.

The bundle contains `client.conf` and `openflux.key`; transfer both through a secure channel. It is
never added to a smart subscription. Rotating the key immediately invalidates the old bundle.

The equivalent SSH workflow is:

```bash
sudo bash /opt/panel-naive-mieru/scripts/install_openflux.sh
sudo bash /opt/panel-naive-mieru/scripts/openflux_profile.sh create phone 18445 vpn.example.com
sudo bash /opt/panel-naive-mieru/scripts/openflux_profile.sh start phone
sudo bash /opt/panel-naive-mieru/scripts/openflux_profile.sh status phone
sudo bash /opt/panel-naive-mieru/scripts/openflux_profile.sh stop phone
```

Client files are stored in `/root/openflux-phone-client/`. The `rotate`, `reset`, and `remove`
actions affect only the selected profile. Complete removal creates a root-only recovery archive:

```bash
sudo bash /opt/panel-naive-mieru/scripts/uninstall_openflux.sh --purge
```

The pinned binary and lifecycle pass a real encrypted-tunnel, wrong-key, reboot, rollback, and
primary-service isolation canary on Debian 13 CI.

### Users and client delivery

Select **Export users** to download an XLSX file with account status, protocols,
quotas, usage, and clickable subscription links. The export requires administrator
access. It omits passwords and keys. Keep the file private because its subscription
links provide access to client profiles.

Create a user, choose only the protocols installed on the server, then use **Config** to export a
Naive link, Mieru JSON/link, Hysteria2 URI, VLESS REALITY/XHTTP URI, universal sing-box JSON, QR,
or one smart subscription URL. Expiry and quota suspension apply to all managed protocols without
deleting the user. The **Clients** page distinguishes real E2E tunnel evidence from format-only and
isolated compatibility.

### Monitoring, diagnostics, and federation

The dashboard and Monitoring page report service state, ports, traffic, and quotas. A dash
marks an unavailable traffic reading. A measured zero appears as `0.0`, and saved quota
usage stays visible. A panel restart may require signing in again. **Diagnostics**
is read-only and includes service/config health, time synchronization, public A/AAAA records,
server-IP matching, and TLS certificate identity/lifetime for the VPN, panel, and subscription
domains. The downloadable report uses a strict allowlist and contains no credentials or raw logs.

The **Client connection check** selects one user and classifies expiry/quota, identity presence,
DNS/TLS, listener, and service readiness for each enabled protocol without returning a password or
UUID. REALITY and XHTTP are reported independently. A green result proves server-side readiness;
the final connection test still belongs on the target client device.

Federation can provision or revoke the same email across explicitly configured nodes. Every node
has its own bearer token and local passwords; one node never receives another node's password.
Peer failures are isolated and reported per node instead of breaking the local subscription.

### Maintenance, backup, restore, and access recovery

Enable **Settings → Maintenance mode** before risky work. It locks configuration and federation
mutations after password confirmation but leaves VPN traffic, status, diagnostics, encrypted backup
export, logout, and the recovery toggle available.

Before domain, port, or VPN identity changes, the panel writes a validated portable snapshot to
`/etc/vertaflux/backups/operations/` (`0700` directory, `0600` files, last 20 retained). If the
snapshot cannot be written, the mutation does not start. Manual exports use AES-256-GCM with scrypt
and require both the administrator password and a separate backup passphrase. To move to a new IP,
open the destination panel through an SSH tunnel and select **Backup domains, destination IP**.
The restore keeps the destination IP and disables public panel access. Prepare the original
REALITY key on the destination when VLESS is enabled. Hysteria2 requires a certificate for the
original VPN domain and the same UDP port. Check DNS, TLS, and connections before moving clients.
Subscription URLs stay the same when the subscription domain stays the same. Update Mieru profiles
that contain the old IP directly.

If panel credentials or TOTP are lost, run:

```bash
sudo bash /opt/panel-naive-mieru/scripts/recover_access.sh
```

The root-only recovery flow resets the panel password and disables the lost TOTP factor without
changing VPN user credentials.

---

## 📁 Important Paths

| Path | Purpose |
|------|---------|
| `/etc/vertaflux/config.json` | Panel configuration |
| `/etc/vertaflux/version` | Installed version |
| `/etc/vertaflux/backups/` | Timestamped backups (last 10 kept) |
| `/etc/vertaflux/backups/operations/` | Automatic pre-change portable snapshots (last 20) |
| `/etc/caddy-naive/Caddyfile` | Caddy forwardproxy config (`basic_auth` users + probe resistance) |
| `/etc/caddy-naive/probe_secret` | Probe resistance secret token |
| `/var/www/fake-site/` | Fake site (shown to unrecognised clients) |
| `/var/log/caddy-naive/access.log` | caddy-naive access log |
| `/var/lib/vertaflux/mita-state.json` | Mieru JSON state (applied via `mita apply config`) |
| `/var/lib/vertaflux/db.sqlite` | SQLite user database |
| `/opt/panel-naive-mieru/` | Panel application files |
| `/usr/local/bin/caddy-naive` | caddy-forwardproxy-naive binary |
| `/etc/xray/config.json` | Managed Xray/VLESS configuration (when installed) |
| `/etc/openflux/` | Isolated OpenFlux state (when installed) |

Servers upgraded from older releases retain compatibility symlinks for rollback. A clean
installation creates only the canonical VertaFlux paths.

> ⚠️ **Note:** `/etc/mita/` is Mieru's internal protobuf store — **never edit manually**.  
> The panel uses `/var/lib/vertaflux/mita-state.json` and applies it via `mita apply config <file>`.

> 🔐 **Security Warning (Bug 45):** The panel stores **plaintext passwords** for NaiveProxy users  
> in SQLite (`/var/lib/vertaflux/db.sqlite`). This is required because `caddy-forwardproxy-naive`
> hashes passwords internally at startup and needs the original plaintext. **Protect the database  
> file:** it is already mode `600 root:root`, but ensure your VPS is not compromised. Do **not**  
> reuse VPN passwords on other services.

---

## 🔧 Key Commands

```bash
# Service management
systemctl status caddy-naive mita
systemctl restart caddy-naive
systemctl restart mita

# Panel (PM2)
pm2 logs panel-naive-mieru
pm2 restart panel-naive-mieru
pm2 status

# Mieru
mita status
mita describe users
mita describe config
mita apply config /var/lib/vertaflux/mita-state.json
mita reload

# Caddy
caddy-naive validate --config /etc/caddy-naive/Caddyfile --adapter caddyfile
caddy-naive reload  --config /etc/caddy-naive/Caddyfile --adapter caddyfile

# Panel management
bash update.sh --status    # Health check
bash update.sh --repair    # Fix broken install
sudo bash uninstall.sh     # Full removal
```

---

## 📱 Client Applications

The panel now has a dedicated **Clients** page with an evidence-based compatibility matrix.
**E2E** means a real tunnel test, **FORMAT** means subscription routing and configuration shape
were checked without guaranteeing a connection in every app release, and **EXPERIMENTAL** is a
separate profile outside the shared subscription. Karing, NekoBox, Exclave, and Throne receive
sing-box JSON; Shadowrocket receives base64 URIs. OpenFlux remains a separate root-only bundle.

### NaiveProxy
Link format: `naive+https://username:password@domain:443`

| Client | Platform |
|--------|----------|
| [ShadowRocket](https://apps.apple.com/app/shadowrocket/id932747118) | iOS |
| [Karing](https://github.com/KaringX/karing/releases) | iOS / Android / Windows / macOS / Linux |
| [NekoBox](https://github.com/MatsuriDayo/NekoBoxForAndroid) | Android |
| [naiveproxy](https://github.com/klzgrad/naiveproxy/releases) | CLI |

### Mieru (sing-box)

Use **Settings → Mieru ports** for a simple range or separate TCP and UDP bindings.
Enter one port or range per line. TCP and UDP can share the same port number.
The panel previews the resulting bindings and checks for conflicts before applying them.

For a clean installation, pass `--mieru-bindings /path/to/bindings.json` with the
other `install.sh` arguments. For example, use
`[{"protocol":"TCP","port":2012},{"protocol":"UDP","portRange":"2024-2025"}]`.
Removing a port can interrupt Mieru connections. Update profiles that used it.
Download the **Mieru JSON** or **Universal Config** from the Users page.
Choose **Mieru JSON (all ports)** for the official Mieru client and load it with `mieru apply config <file>`. The download includes every configured TCP and UDP binding. In **Diagnostics**, check the configured bindings and see which ports have no Mita listener.

| Client | Platform |
|--------|----------|
| [Karing](https://github.com/KaringX/karing/releases) | iOS / Android / Windows / macOS / Linux |
| [Sing-box](https://apps.apple.com/app/sing-box/id6451272673) | iOS |
| [Sing-box](https://github.com/SagerNet/sing-box/releases) | Android / Windows / Linux / macOS |

### Hysteria2
Installed explicitly by the administrator from **Settings** and then enabled for selected users as
a third shared-pool protocol. Link format: `hysteria2://username:password@domain:443?sni=domain&insecure=0#username`.

The installer pins Hysteria2 `2.14.0` and verifies SHA-256. The Debian 13 VM checks an
upgrade from 2.12.3 and a return to the previous binary with the same configuration,
subscription and quota. [Compatibility matrix](docs/supply-chain.md#версии-и-совместимость)

| Client | Platform |
|--------|----------|
| [ShadowRocket](https://apps.apple.com/app/shadowrocket/id932747118) | iOS |
| [Karing](https://github.com/KaringX/karing/releases) | iOS / Android / Windows / macOS / Linux |
| [Hysteria](https://github.com/apernet/hysteria/releases) | CLI |

> ℹ️ The server uses `auth: userpass`, so the on-the-wire password is the pair `username:password`. For sing-box clients (Karing) the panel injects it into the `password` field automatically — sing-box has no separate username field.

**Settings → VLESS REALITY** lets you set the Xray log level. The default is warnings and errors.
Information and debug levels record more connection details. A changed level restarts Xray after
validation and rolls back if startup fails. Saving the current level skips the restart.

In **Settings → VLESS REALITY**, the two profiles share one Xray service. You can pause REALITY while XHTTP is available. The port and profile keys are retained for resuming REALITY. Resume REALITY before switching off XHTTP. An empty XHTTP path uses the saved value or generates one on first enable. Refresh your client using the same subscription URL after changing profiles.

In **Users → Edit**, choose REALITY, XHTTP, or both for a VLESS account. The server and the account must both allow the profile. Existing accounts keep access to all enabled profiles by default. After changing the selection, refresh the subscription at its existing URL. Applying a changed access list can restart Xray.

Use **Settings → VLESS REALITY → Named VLESS profiles** to add connection endpoints.

1. Select **New profile**, then enter a name, transport, and free TCP port. For REALITY,
   allow incoming connections on that TCP port in your firewall. For XHTTP, the port is
   internal and clients connect over HTTPS on port 443 of the primary domain. Leave the
   XHTTP path blank to generate one automatically.
2. Save the profile, select it, check **Enable profile**, and save again. New profiles start disabled.
3. Refresh your existing subscription. Accounts with access to the whole transport
   or to this specific profile receive the endpoint with their existing UUID.
4. Select a profile to rename, disable, or delete it. Refresh the subscription after
   editing a port or path. Applying an active profile may restart Xray. If applying the
   change fails, the panel restores the previous settings and service configuration.

To limit an account to specific endpoints, open **Users → Edit → VLESS profiles**
and check **Choose specific profiles**. Select the built-in and named profiles,
save, and refresh the existing subscription URL. With the checkbox cleared, access
follows the selected transports and includes future profiles for those transports.
When using specific profiles, disabling a profile suspends its access and deleting
it removes it from the subscription. Select any new profile manually.

### 🔗 Sub-link — one smart subscription
Open **Client Config** on the user card. Choose **Subscription QR code**, then **Add Profile → Scan QR Code** in Karing.
The browser encodes the existing URL locally. Choose **Copy subscription link** for manual entry, for example
`https://sub.<domain>/sub/<token>`. It **auto-detects the client** by User-Agent and serves the right format:

| Client | Format | Protocols |
|--------|--------|-----------|
| **Shadowrocket** | base64 URI list | Naive, Mieru, Hysteria2, and VLESS, including XHTTP when enabled and supported by the client |
| **Karing** | sing-box JSON | Naive, Mieru, Hysteria2, and VLESS, including enabled XHTTP, in `urltest` |
| **Happ** | Plain-text URI list | VLESS, Hysteria2, and compatible additional links |

- The panel reports **quota, traffic usage, and expiry** via `Subscription-Userinfo`. When these values change, the client gets an updated response at the same URL. When the profile and its metadata are unchanged, the client can reuse its local copy.
- To select a format manually, append `?client=shadowrocket`, `?client=karing`, or `?client=happ`. The sing-box format is also available with `?format=singbox`.
- Treat the URL like a password. Use HTTPS and share it privately with link previews disabled. Hide everything after `/sub/` in reports. Telegram and Bitrix previews receive no profile. Anyone who obtains the URL can use it to fetch the profile.
- If a URL leaks, click **Replace subscription link** and share the new URL with the user. The previous URL stops working immediately. If someone already fetched the profile, rotate any exposed connection credentials as well. Restoring an older backup can restore the old URL.
- A dedicated `sub.<domain>` subdomain is set in Settings — Caddy provisions the TLS certificate automatically.
- Test the required protocols on the user's device after importing the subscription. Transport support depends on the client version.

### Universal Config (urltest auto-fallback)
Contains all enabled protocols (NaiveProxy + Mieru + Hysteria2) with `urltest` selector — automatically uses the faster connection.

---

## 🏗 Architecture

```
Client connections                              VPS

NaiveProxy ── TCP/TLS ────────────────────────▶ caddy-naive ───────▶ Internet
Mieru      ── TCP/UDP, ports 2012–2022 ───────▶ mita ──────────────▶ Internet
Hysteria2  ── UDP/QUIC, usually port 443 ─────▶ hysteria-server ──▶ Internet

Administration

panel.example.com/secret-path ── TLS + Basic Auth ──▶ caddy-naive
                                                               │
                                                               ▼
                                                  Node.js + Express + PM2
                                                  127.0.0.1:3000
                                                  REST API + WebSocket
                                                               │
                                                               ▼
                                                  SQLite + service configs

Subscriptions

sub.example.com/sub/TOKEN ── TLS ──▶ caddy-naive ──▶ panel ──▶ client config
```

---

## 🌐 Cascade / Relay

Configure a two-hop chain directly from the panel (**Settings → Cascade**):

```
Naive client
    │
    ▼
Entry: caddy-naive ── HTTPS upstream ──▶ Exit: caddy-naive ──▶ Internet

Mieru client
    │
    ▼
Entry: mita ── iptables ──▶ redsocks ──▶ mieru-client ── Mieru ──▶ Exit: mita ──▶ Internet

Hysteria2 client
    │
    ▼
Entry: hysteria-server ── iptables ──▶ redsocks ──▶ mieru-client ── Mieru ──▶ Exit: mita ──▶ Internet
```

### What happens under the hood

- **NaiveProxy** — the `Caddyfile` gets an `upstream https://user:pass@exit-host:443` directive inside the `forward_proxy` block. Client traffic is forwarded to the Exit node before reaching the internet.
- **Mieru and Hysteria2** — `iptables` selects traffic owned by the `mita` and `hysteria` service users. `redsocks` redirects it to a local SOCKS5 listener, and `mieru-client` carries it to the Exit node's `mita` service. The Exit address is excluded from redirection to prevent a loop.

### UI controls

1. Open **Settings → Cascade**.
2. Tick **«Enable cascade»**.
3. Fill in:
   - **Naive upstream URL** — `https://user:password@exit.example.com:443`
   - **Mieru Exit host** — IP or domain of the Exit node
   - **Mieru Exit port range** — the Exit node's Mieru range (usually `2012–2022`)
   - **Mieru Exit user / password** — credentials of a user created on the Exit panel
4. Press **Apply cascade**. The panel updates the Naive upstream and starts or stops the transparent Mieru relay.

The panel configures redsocks for **2,048 concurrent TCP connections** and gives the service
**16,384 file descriptors**. **Check status** shows the configured connection cap and the running
process's descriptor limit. On an existing Entry, after a `--panel-only` update, schedule
**Apply cascade** for a maintenance window. It restarts the relay and can interrupt connections.
5. Use **Check status** to verify the relay units, iptables chain, and current egress IP.

> 💡 You can toggle cascade on/off without erasing settings — just untick the checkbox and press **Apply**.

---

## 🔄 update.sh Reference

Open **Updates** from the sidebar or **Settings → About**. The page lists installed versions and
the versions pinned in `main`, OS and architecture compatibility, upstream sources, and the
expected restart impact. Local inventory remains visible if GitHub is unavailable. Successful
catalog checks are cached for six hours. Select **Update panel** when a newer compatible
version is available and confirm it with the administrator password. A systemd job runs
`--panel-only`, validates a snapshot, and records the result across the restart. If startup
or verification fails, the updater restores the previous panel. Open **Updates** after signing in
again to see the result. The SSH commands below remain available for manual recovery and updates.

In the **Caddy / NaiveProxy** card, select **Update Caddy** when the catalog offers a newer
official build. The panel identifies builds by executable SHA-256. Confirm with the administrator
password at a suitable time. Restarting `caddy-naive.service` interrupts active NaiveProxy and
VLESS XHTTP connections routed through Caddy. Public panel and subscription HTTPS endpoints
served by Caddy may be briefly unavailable. The updater checks the archive and executable hashes
and validates the existing Caddyfile. If startup fails, it restores the previous build and checks
that the service listens on the configured port. The update page shows the result once HTTPS recovers.

In the **Xray / VLESS** card, select **Update Xray** when the catalog offers a newer compatible
build for your installed Xray. Confirm with the administrator password. The dialog identifies
`xray.service` and the need for REALITY and XHTTP clients to reconnect. The updater verifies
SHA-256 and tests the existing configuration before replacing the binary. On failure it restores
the previous binary and metadata and checks that Xray starts.

```bash
bash update.sh                   # Interactive update
bash update.sh --dry-run         # Preview changes (no writes)
bash update.sh --force -y        # Force update, non-interactive
bash update.sh --panel-only -y   # Update UI/API and PM2; do not restart VPN services
bash update.sh --status          # Full health report
bash update.sh --doctor          # Read-only diagnostics with monitoring exit status
bash update.sh --rollback        # Restore the latest validated update snapshot
bash update.sh --rollback <ID>   # Restore a snapshot selected from --status
bash update.sh --repair          # Restore broken configs from backup
bash update.sh --expose <domain> # Switch to public panel mode
bash update.sh --ssh-only        # Revert to SSH-only mode
bash update.sh --help            # Show help
```

Public repository updates require no GitHub token. For a private mirror, pass a fine-grained
read-only `PANEL_GITHUB_TOKEN` with **Contents: Read**. `--panel-only` verifies that VPN service
processes, executables, and configuration files remain unchanged. Schedule an appropriate
maintenance window before upgrading a VPN component.

The panel's **Settings → About** update indicator is read-only: it compares `VERSION` with `main`,
caches the result for six hours, and never installs anything automatically. Release archives,
checksums, SPDX SBOM, and Sigstore bundles are documented in [docs/supply-chain.md](docs/supply-chain.md).

The **Diagnostics → DNS and TLS** section checks the public A/AAAA records for the VPN,
panel, and subscription domains, verifies that they include the configured server IP,
and validates the certificate name and remaining lifetime. The check is read-only and
is included in the downloadable safe diagnostics report.

The **TLS certificates** dashboard card refreshes every five minutes while the dashboard is open.
It warns when a certificate has 14 days or less remaining, the DNS and loopback certificates
differ, or Caddy reports an issuance error. Use **Settings → Public domains and TLS** to
check saved domains and see which names a certificate covers. Caddy handles issuance and renewal.

---

## 🗑 Uninstall

```bash
# Full removal (including configs and database)
sudo bash uninstall.sh
```

---

## 🛡 Security Notes

- Panel runs on `127.0.0.1:3000` — not exposed to the internet by default
- Admin password is bcrypt-hashed in `config.json` (chmod 600)
- SQLite DB in `/var/lib/vertaflux/` (root access only)
- **Probe resistance**: unrecognised clients see the fake site instead of a proxy error
- **No certbot**: Caddy manages TLS automatically via TLS-ALPN-01 (port 80 not needed)
- Temporary config files deleted with `shred -u`
- Login rate limiting: 20 req / 15 min
- Session cookies are `httpOnly`
- Optional TOTP, session rotation, CSRF protection, and bounded administrator audit log
- Encrypted backup export uses AES-256-GCM with scrypt and password re-authentication
- Maintenance mode fails closed for configuration mutations without stopping VPN traffic
- Sensitive runtime/install logs redact passwords, tokens, UUIDs, private keys, and subscription URLs

---

## 🔧 Troubleshooting

### NaiveProxy and HTTP/2 stream closure

`http2: stream closed` and `ResponseWriter flush error` can occur when a client closes its CONNECT stream while Caddy is still writing data. Compare the timestamp with the client log. An isolated `500` log entry is insufficient evidence of a service failure while other streams continue carrying traffic. For recurring interruptions, inspect `journalctl -u caddy-naive --since "10 minutes ago"`. An upstream dial error indicates a separate problem reaching the destination. [forwardproxy CONNECT handling](https://github.com/klzgrad/forwardproxy/blob/v2.11.7-naive2/forwardproxy.go#L283-L334)

During a full update, VertaFlux keeps the running Caddy process when its binary matches the pinned build. It skips reloading an unchanged Caddyfile and requests a reload when the configuration changes. NaiveProxy's overall traffic comes from systemd counters. These counters do not attribute individual CONNECT tunnels to users.

### IPv6 is unavailable through the VPN

Run `ip -6 route show default` and `sudo bash update.sh --doctor` on the server. A default route shows where the system will send packets. Test actual connectivity with `curl -6 --connect-timeout 5 https://example.com/`. Windows uses `ipv6.msftconnecttest.com` and `ipv6.msftncsi.com` as IPv6 probes. An AAAA-only destination needs working IPv6 connectivity. [NCSI troubleshooting](https://learn.microsoft.com/en-us/troubleshoot/windows-server/networking/troubleshoot-ncsi-guidance)

The VertaFlux installer and updater leave system IPv6 settings and `/etc/gai.conf` under the administrator's control. `--doctor` reports `/etc/sysctl.d/99-vertaflux-disable-ipv6.conf` if a previous installer left it behind. Review that file against the VPS network settings before enabling IPv6.

Mita 3.40.0 selects one address before dialing. The VertaFlux default prefers IPv4 when both A and AAAA records exist, and uses IPv6 for AAAA-only hosts. An explicit DNS policy takes precedence. On an existing installation, the new policy takes effect after applying the configuration and restarting Mita during a maintenance window. [Mieru DNS policies](https://github.com/enfein/mieru/blob/v3.40.0/docs/server-install.md#dns-policy)

OpenFlux `v0.17.1` in L4/Direct mode connects to destination hosts over IPv4. For an AAAA-only destination, choose a protocol with IPv6 support, such as Hysteria2 or VLESS. [OpenFlux implementation](https://github.com/p1neappleXpress/OpenFlux/blob/v0.17.1/tunnel/tunnel.go)

### Hysteria2 logs a close code of `0x0`

sing-box 1.14.2 sends the close code `0x0` during normal shutdown, including when a transfer is open. On the test VM, Hysteria2 2.12.3 logged it as `Application error 0x0 (remote)` and 2.14.0 logged it as `H3 error (0x0)`. Check the timestamp in the client log and confirm whether other connections stayed healthy. [sing-box source](https://github.com/SagerNet/sing-quic/blob/6a3a24d65b99/hysteria2/client.go#L692-L704)

For unexpected interruptions, check `journalctl -u hysteria-server --since "10 minutes ago"`. A `timeout: no recent network activity` entry indicates that QUIC packet exchange stopped. The systemd stop and start entries show when the service process changed. If interruptions recur, correlate timestamps from both devices, the client core version, and what happened immediately before the interruption.

### Hysteria2 logs `reqAddr: ":0"`

`reqAddr` is the destination requested by the client inside an established tunnel. `:0` means the request contained an empty host and port zero. Hysteria2 reads this value from the TCP stream request, and the lookup error occurs when it attempts to resolve the empty host. [Hysteria2 TCP request handling](https://github.com/apernet/hysteria/blob/app/v2.12.3/core/server/server.go#L250-L299)

If the error recurs, compare timestamps with the Karing log. Test regular browsing, latency checks, and TUN mode separately to see which action produces the empty address. Include the app and core versions, the active mode, and the timestamp in a report. A subscription URL contains an access token.

### Top 5 Common Issues

**1. Time sync error (Mieru won't connect)**
```bash
timedatectl status
timedatectl set-ntp true
# Mieru requires accuracy ±30 seconds between client and server
```

**2. Port conflict**
```bash
ss -tlnup | grep -E '443|2012'
# Check if port is occupied by another process
```

**3. mita fails to start**
```bash
journalctl -u mita -n 50
mita status
# Check /var/lib/vertaflux/mita-state.json for valid JSON
mita apply config /var/lib/vertaflux/mita-state.json
```

**4. Caddy TLS certificate issues**
```bash
journalctl -u caddy-naive -n 50
caddy-naive validate --config /etc/caddy-naive/Caddyfile --adapter caddyfile
# Ensure domain points to server IP and port 443 is open
```

**5. Client connectivity checklist**
```bash
# 1. Can you ping the domain from the client device?
# 2. Is time synchronized on both devices?
# 3. Are ports open in UFW?
ufw status
# 4. Did you download new config after any port change?
# 5. Using correct client? (ShadowRocket / Karing / Sing-box)
```

---

## 📋 Tech Stack

- **Installer:** Bash (Ubuntu 20.04–24.04, Debian 11–13)
- **Panel:** Node.js 20 LTS + Express + better-sqlite3 + WebSocket
- **Process manager:** PM2
- **NaiveProxy:** caddy-naive (Caddy + forward_proxy plugin)
- **Mieru:** mita (managed via `mita apply config`)
- **Firewall:** UFW
- **Database:** SQLite (WAL mode)

---

## 📝 Credits

- **Project:** VertaFlux (`arivano81/Panel-Naive-Mieru`)
- **NaiveProxy:** [klzgrad/naiveproxy](https://github.com/klzgrad/naiveproxy)
- **Mieru:** [enfein/mieru](https://github.com/enfein/mieru)
- **Caddy:** [caddyserver.com](https://caddyserver.com)
- **Karing:** [KaringX/karing](https://github.com/KaringX/karing)

Development guide: [CONTRIBUTING.en.md](CONTRIBUTING.en.md). Security policy:
[SECURITY.en.md](SECURITY.en.md).
