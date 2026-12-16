# Nexus

Self-hosted infrastructure management platform. Agent-based, multi-machine, with real-time monitoring, alerting, and safe remote administration (firewall/netplan with watchdog-revert).

## Stack

- **Backend**: Fastify + Prisma + PostgreSQL + WebSocket
- **Agent**: Go (static binary, systemd service)
- **Frontend**: React + Vite + TypeScript
- **Auth**: local (JWT) or Keycloak OIDC
- **Agent ↔ server**: WebSocket over TLS (`wss://`); enrollment sealed to the pinned server key, then an ECDHE X25519 handshake per connection and signed messages (protocol v2) — see [THREAT-MODEL.md](THREAT-MODEL.md)

## Features

### Monitoring
- Metrics (CPU, RAM, disk, load, network) with historical charts
- Process list, top processes
- Storage (LVM: PV/VG/LV, block devices, filesystems)
- Systemd services status + failed units
- Systemd timers + cron jobs
- SSL certificates (scan Let's Encrypt, nginx, apache, haproxy)

### Administration
- System updates (apt) with progress WebSocket streaming
- Package install/remove/hold (apt-mark pinning)
- Package search in the machine's own apt (its distribution, repositories and dpkg state), apt's plan before install / remove
- Service start/stop/restart
- Journalctl log viewer
- User management + SSH keys
- **Firewall ufw with watchdog-revert (60s)** — revert auto if not confirmed
- **Netplan editor with watchdog-revert (120s)** — revert auto if network lost
- Reboot + agent self-upgrade
- Protection: `nexus-agent` service cannot be stopped by itself

### Fleet operations
- **Bulk actions**: multi-select machines, dispatch in parallel (up to 100)
- Tags + groups (static/dynamic with filters)
- Profiles (UPGRADE/REBOOT/SCRIPT/PACKAGE scheduled execution)

### Alerting
11 conditions across 4 categories:
- **Metrics** (per-heartbeat): `CPU_ABOVE`, `MEMORY_ABOVE`, `DISK_ABOVE`, `LOAD_ABOVE`
- **Connectivity** (every 60s): `MACHINE_OFFLINE`
- **Health** (every 5 min): `SERVICE_FAILED`, `TIMER_FAILED`, `CRON_FAILED`
- **Updates** (after each list check, and every 5 min): `UPDATES_AVAILABLE` — the updates apt would install now, from the last list check (deferred ones excluded); a targeted machine's list is re-checked when older than 24 h
- **Security** (every 6h): `CERT_EXPIRING`

Notifications: HMAC-signed webhooks + SMTP email + WebSocket real-time broadcast.

### Safety
- **Role-based access** (`ADMIN`/`OPERATOR`/`READONLY`): one fully-capable agent type — reads vs mutations are gated centrally by role (no separate read-only "probe" machine type)
- **Critical flag** (`isCritical`): blocks `reboot`, `service_stop/restart` on critical services (docker/nginx/ssh/postgres), `package.remove` on critical packages
- **Watchdog-revert**: snapshot before mutation + 60s/120s timer + dead-man's switch at agent boot
- Sudoers whitelist (fixed paths, exact args, compiled privhelper for the risky ops). `NOEXEC` is a **targeted backstop on the package-manager `install`/`remove` wildcard only** (blocks `Pre-Invoke`-style shell-outs) — not a blanket confinement; the other lines rely on fixed paths / exact args / privhelper
- Systemd hardening: `StateDirectory`, `Protect*`, no ambient capabilities

### Authorization model — no tenant isolation (one instance = one trust domain)
Nexus has **no per-user / per-tenant isolation**. Authorization is a single global
RBAC ladder (`ADMIN` > `OPERATOR` > `READONLY`); there is **no `ownerId`/`projectId`
on machines**, so **every authenticated account sees and (per its role) acts on the
entire fleet**. There is no per-user object boundary to break out of — and so no
"IDOR on machines" — *by design*.

> ⚠️ **One Nexus instance = one trust domain.** Do **not** put machines belonging to
> different teams/customers behind a single instance expecting them to be isolated:
> any OPERATOR can act on any host, any READONLY can read every host. For separate
> trust domains, run **separate Nexus instances**. If you self-host for multiple
> tenants, this is the security model you are accepting.

### Agent key at rest — what it protects (and what it does NOT)
The agent's identity key (`agent.key`) is **encrypted at rest** with a software
machine-bound key (HKDF over `/etc/machine-id` + a per-install salt in
`/etc/nexus/agent-keysalt`, AES-256-GCM). This protects against a **stray copy of
the key file alone** (without the machine context) and against **reuse on another
machine**.

> ⚠️ **It does NOT protect a full disk image / VM snapshot / whole-filesystem backup
> (e.g. Proxmox snapshots, PBS backups).** The `machine-id` and the salt travel
> *with* the disk, so an attacker holding a complete image can re-derive the
> wrapping key and decrypt `agent.key`. Treat full snapshots/backups of an agent
> host as containing its identity. Closing this case requires **TPM 2.0 sealing**
> (planned, opt-in for hosts that have a usable TPM) — it is **not** provided by the
> software path. A live root (or `nexus-agent`-user) compromise can likewise
> re-derive the key; the blanket-file-read capability that would bypass file
> permissions has been dropped from the agent unit.

## Quick start

Installs a **released** version of the server (images from `ghcr.io`, nothing is
built) on one Linux host, in `/opt/nexus`. Every command below runs as is, on a
fresh Debian 12/13 or Ubuntu 22.04/24.04 host, as a user with `sudo`.

You need:

- a **name** (DNS) or an **IPv4 address** of this host that browsers **and** the
  machines you will manage can reach — it ends up in the certificate and in the
  agents' configuration;
- TCP **26033** (https) and **26032** (http, redirects to https) reachable from
  them. The backend port 26031 is bound to 127.0.0.1 only.

### 1. Docker Engine and Compose v2

Skip if `docker compose version` already prints v2 or later. Otherwise, from
Docker's own apt repository (Debian and Ubuntu):

```bash
sudo apt-get update
sudo apt-get install -y ca-certificates curl openssl
sudo install -m 0755 -d /etc/apt/keyrings
. /etc/os-release
sudo curl -fsSL "https://download.docker.com/linux/$ID/gpg" -o /etc/apt/keyrings/docker.asc
sudo chmod a+r /etc/apt/keyrings/docker.asc
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/$ID $VERSION_CODENAME stable" \
  | sudo tee /etc/apt/sources.list.d/docker.list > /dev/null
sudo apt-get update
sudo apt-get install -y docker-ce docker-ce-cli containerd.io docker-compose-plugin
sudo docker compose version
```

### 2. Download `install.sh`, verify it, run it

Never pipe it into a shell: download it, check its sha256 against the value
below, then run it.

<!-- install-sh: kept equal to scripts/install.sh (version and sha256) by backend/tests/e2e/install-5d.test.ts -->
```bash
V=0.6.0
curl -fsSLO "https://github.com/Harumper/nexus/releases/download/v$V/install.sh"
echo "c8c6fbc42bf065087cc0f4ace607d43a99ea3654a986ab5f54411c37db856be0  install.sh" | sha256sum -c -
```

It must print `install.sh: OK`. Anything else (`FAILED`, `No such file`): stop,
do not run it. These values are those of **v0.6.0**, the version of this
README; for another version, take the README of that version's tag, or the
"Install the server" section of its
[Release notes](https://github.com/Harumper/nexus/releases), which print the
same sha256.

```bash
HOST=nexus.mycompany.lan        # ← this host's DNS name or IPv4 address
sudo bash install.sh --host "$HOST"
```

`install.sh` checks Docker, Compose, the host name and the ports **before**
changing anything; downloads `docker-compose.release.yml` of the same Release and
verifies it against the Release's `SHA256SUMS`; writes `/opt/nexus/.env`
(`chmod 600`, random secrets); pulls and starts the stack, and waits until it is
healthy (the database migrations run at the first start). `sudo bash install.sh
--help` lists the options (other ports, another directory). Re-running it is
safe: an existing `.env` is never rewritten.

It ends with three things:

- the **URL**: `https://<host>:26033`;
- the **SHA-256 fingerprint of the local CA**: the certificate is self-signed by
  a CA created on this host (`/opt/nexus/certs`), so your browser warns once.
  Compare the fingerprint it shows for the issuer with this one, or import
  `/opt/nexus/certs/public/nexus-ca.crt` into the browser. Agents pin this CA
  automatically;
- an **install token**, valid once.

### 3. First administrator

Open the URL, enter the install token, and create the administrator account.
Lost the token before using it?
`sudo docker compose -f /opt/nexus/docker-compose.release.yml restart backend`,
then re-run `sudo bash install.sh` (no `--host` needed): it prints the new one.

Then: add machines (below), and keep a backup ([BACKUP.md](BACKUP.md)) —
`/opt/nexus/.env` and `/opt/nexus/certs` cannot be recreated.

| | |
|---|---|
| Upgrade to a new version | [UPGRADING.md](UPGRADING.md) |
| Backup and restore | [BACKUP.md](BACKUP.md) |
| Uninstall (server, agents) | [UNINSTALL.md](UNINSTALL.md) |
| Every setting | `.env.example` of the version |

### Build from source (development)

`docker-compose.yml` builds the images from this repository:

```bash
cp .env.example .env
# Edit .env: set JWT_SECRET, ECDSA_MASTER_SECRET, Postgres creds
docker compose up -d
```

> ⚠️ **Agent binaries.** The released backend image
> (`ghcr.io/harumper/nexus-backend:<version>`) embeds the project's **signed** agent
> binaries (amd64, arm64). An image you build from this repository does **not**: until
> you serve a signed release (the released image, or your own signed builds in an
> override folder — see [RELEASING.md](RELEASING.md) and [OPERATOR-KEYS.md](OPERATOR-KEYS.md)),
> `/api/agents/download` returns `503 "Agent binary not available on server"` — so you can
> **neither install a new agent nor upgrade one**. Already-enrolled agents are unaffected
> (each runs its own locally-installed binary).

### Enroll an agent

1. Go to **Machines → Add a machine**
2. Copy the install command provided (three steps)
3. Run it on the target host (Debian or Ubuntu, x86_64 or aarch64, systemd)

What the command trusts — and what it does not:

- **`install-agent.sh` does not come from your Nexus server.** Step 2 downloads it
  from the GitHub Release of the server's version
  (`https://github.com/Harumper/nexus/releases/download/vX.Y.Z/install-agent.sh`)
  and runs it only if its sha256 is the one below — the same value the UI shows.
  If GitHub is unreachable (or the version has no Release, e.g. a `-dev` build),
  it falls back to the server's copy **with a warning**, and checks the same sha256.
- **The binary comes from your Nexus server, and is verified by the script** before
  anything is changed on the host: its minisign signature must be valid for the
  project release key written in `install-agent.sh` (`minisign` if installed, else
  OpenSSL ≥ 3.0). A tampered binary or a wrong signature stops the install.
  Operator-signed builds: `--pubkey-file <your .pub>` (the command adds it when the
  server sets `NEXUS_RELEASE_PUBKEY`).
- **The auto-upgrade key is the key that verified the binary.**
  `/etc/nexus/release.pub` gets the project key (or `--pubkey-file`); a
  `--release-pubkey-file` holding anything else is refused, so the server cannot
  plant its own upgrade key.
- Forks: `NEXUS_GITHUB_REPO=owner/name` on the server points the command at your
  own Releases.

**What this does not protect:** the command itself comes from your Nexus server.
A server **already compromised when it generates the command** can show a
different one (another URL, sha256 or key) — that case is not covered. The
independent anchor is the sha256 below, in this README **on GitHub, for the version
you run**: open it yourself and compare it with the one in step 2 before running
the command. See [THREAT-MODEL.md](THREAT-MODEL.md) §5.1 and §6.7.

<!-- install-agent-sha256: kept equal to scripts/install-agent.sh by backend/tests/e2e/install-4b.test.ts -->
```
install-agent.sh sha256  a21dfb0899ff7524d5dee528286d4f1895ae2d560890204a599043be64c2b89f
```

Manual install, with the binary and its `.minisig` from the same release:

```bash
sudo bash install-agent.sh \
  --server-url wss://nexus.example.com/ws/agent \
  --machine-id <id> \
  --enrollment-token <token> \
  --server-public-key-file server-public-key.pem \
  --binary nexus-agent-linux-amd64 --binary-signature nexus-agent-linux-amd64.minisig
```

The agent enrolls (sealed request + signature pinned to the server key) and starts
sending heartbeats.

### Self-monitoring

Install the agent on the Nexus server itself to monitor the host. **Mark the machine as `isCritical`** to prevent accidental self-destruction (reboot, docker stop, etc.).

See in-app docs: `/docs?section=self`

### Supervision — health check URL

Point your uptime monitor at **`https://<your Nexus>/health`** — the same
address as the web interface (`FRONTEND_URL`). It needs no authentication and
returns the backend's health check as JSON, with no version or other detail:

| HTTP status | Body | Meaning |
|---|---|---|
| `200` | `{"status":"ok","db":"ok",…}` | backend up, database reachable |
| `503` | `{"status":"error","db":"unreachable",…}` | backend up, database unreachable (checked with a 2 s limit) |
| `502` / `504` | nginx error page | backend down or not answering (answer within a few seconds) |

Alert on anything other than `200` with `Content-Type: application/json`:

```bash
curl -fsS -o /dev/null -w '%{http_code} %{content_type}\n' https://nexus.example.com/health
```

Only this exact path is the health check: any other `/health…` path (`/health/`,
`/healthz`, `/HEALTH`…) answers `404`, never the web interface's page.
`/nginx-health` is the frontend container's own Docker healthcheck (nginx only,
port 80 inside the container), not a check of Nexus: over https it answers `404`. Metrics for Prometheus:
`/metrics` on the backend, behind `METRICS_TOKEN` (see "Prometheus /metrics" at
the top of `docker-compose.release.yml`).

## Project structure

```
nexus/
├── backend/           # Fastify API + WebSocket server
│   ├── src/
│   │   ├── routes/    # 18 route files (machines, alerts, bulk, firewall, ...)
│   │   ├── services/  # alert-engine, action-dispatcher, crypto, ...
│   │   └── websocket/ # agent + dashboard channels
│   └── prisma/        # Schema + migrations
├── agent/             # Go agent
│   └── internal/
│       ├── actions/   # 30 action files (services, firewall, netplan, ssl, ...)
│       ├── security/  # keystore, sandbox, crypto
│       └── transport/ # WebSocket client
├── frontend/          # React SPA
│   └── src/
│       ├── pages/     # 12 pages (Dashboard, Machines, Alerts, Docs, ...)
│       └── components/# 20+ components (per-tab, dialogs, cards)
├── scripts/
│   ├── install.sh        # Server installer (released version, docker-compose.release.yml)
│   └── install-agent.sh  # Agent installer (user + systemd + sudoers)
├── docker-compose.release.yml  # runs a released version (install.sh)
└── docker-compose.yml          # builds from source
```

## Development

```bash
# Backend
cd backend && npm install && npx prisma migrate dev && npm run dev

# Frontend
cd frontend && npm install && npm run dev

# Agent
cd agent && go build ./cmd/nexus-agent && ./nexus-agent --config ./config.yml

# Tests
cd backend && npm run test   # vitest
cd agent && go vet ./...
cd frontend && npx tsc --noEmit
```

## Documentation

In-app documentation at `/docs` covers:
- Getting started
- Agent installation
- Self-monitoring (agent on Nexus server)
- Machines management
- Tags & groups
- Profiles
- Alerts & notifications
- System updates + package pinning
- SSH configuration (macOS/Linux/Windows WSL)
- Security
- API reference

Maintainers: server deployment by commit SHA, pinned SSH host key and rollback — [DEPLOYING.md](DEPLOYING.md); signed agent releases — [RELEASING.md](RELEASING.md).

## Validation

Manually validated on real VMs (Ubuntu 22.04/24.04, Debian 12).

## Security

Nexus administers servers as root; its trust model is documented explicitly:

- **[THREAT-MODEL.md](THREAT-MODEL.md)** — what is protected (trust root, agent
  confinement, web boundary) and, just as important, the **assumed limits**
  (full-disk snapshot, no tenant isolation, SSRF blocking private ranges by
  default). Read it before changing anything security-related.
- **[SECURITY.md](SECURITY.md)** — how to report a vulnerability (private
  channel — **never a public issue**), scope, supported versions, and
  coordinated disclosure.

See also the "Authorization model" and "Agent key at rest" notes above.

## Supply chain & agent integrity

Nexus upgrades its own agents in place, so the integrity of the agent binary is
part of the trust model. The trust root for upgrades is an **offline signing key
held by the operator — not the backend**.

1. **Reproducible build** — the agent is a static Go binary (`CGO_ENABLED=0`,
   `-trimpath`, `-buildvcs=false`, Go toolchain pinned by digest, one build script
   for amd64 and arm64), so it rebuilds **byte-for-byte**: anyone can recompile
   from source and get the same `sha256` that was signed — and the release
   process does exactly that before signing.
2. **Offline signing (human approval)** — each release is signed with a
   [minisign](https://jedisct1.github.io/minisign/) (Ed25519) key that never
   leaves an offline machine; a human reviews the version and `sha256` before
   signing. The signature is a detached `.minisig` published next to the binary.
3. **Backend only relays** — the backend serves the binary and its signature but
   never holds the private key, so **a compromised backend cannot push a trojaned
   binary**.
4. **Agent verifies, fail-closed** — before replacing itself the agent verifies the
   minisign signature against a local accept-list (`/etc/nexus/release.pub`), and
   enforces the sha256, an anti-rollback version floor, download-origin pinning and
   anti-TOCTOU re-checks. No local release key ⇒ every upgrade is refused.

Two trust models are supported: **trust the project's signed release** (like a
signed apt package — verifiable via the reproducible build) or **bring your own
release key** so the upgrade trust root is yours alone (recommended for isolated
deployments). Key management — and how to reproduce and verify a release build —
is documented in [OPERATOR-KEYS.md](OPERATOR-KEYS.md).

## Development & AI assistance

Nexus was built with the assistance of AI tools (Anthropic's Claude). The
architecture, security model, threat model, code review, testing and
real-VM validation were directed by — and remain the responsibility of —
the maintainer, Jean-Sébastien Loiseau. AI accelerated the work; it did
not replace the engineering judgment, review, and hands-on validation
behind it.

The full, granular development trail is in the git history.

## License

Nexus is distributed under the **GNU Affero General Public License v3.0
(AGPL-3.0)** — see [LICENSE](LICENSE).

The AGPL is a strong **network copyleft** license: if you run a modified version
of Nexus and make it available to others over a network (as a service), you must
offer those users the corresponding modified source under the same license.

Contributions are accepted under a Contributor License Agreement — see
[CLA.md](CLA.md) and [CONTRIBUTING.md](CONTRIBUTING.md). Opening a pull request
implies acceptance of the CLA.
