# Upgrading Nexus

For a server installed with `install.sh` (README, "Quick start") in `/opt/nexus`.
The version that runs is **`NEXUS_VERSION` in `/opt/nexus/.env`**, and only that:
the images are `ghcr.io/harumper/nexus-{backend,frontend}:<NEXUS_VERSION>`, never
`latest`. Upgrading = back up, change `NEXUS_VERSION`, run the `install.sh` of the
new version.

Every command runs as root: start with `sudo -i`.

## 0. Before you start

- Read the Release notes of **every** version between yours and the new one
  (<https://github.com/Harumper/nexus/releases>, or `CHANGELOG.md`): they say
  whether the agent changed and whether something must be done by hand.
- The version you run: `grep ^NEXUS_VERSION= /opt/nexus/.env` (also at the
  bottom of the UI sidebar).
- Upgrades go **forward only**. To go back, you restore the backup taken in
  step 1 (see "Rollback" below): plan a moment where losing what changed
  since that backup is acceptable.

## 1. Back up

```bash
mkdir -p /var/backups/nexus && chmod 700 /var/backups/nexus
STAMP=$(date +%Y%m%d-%H%M%S)
OLD=$(sed -n 's/^NEXUS_VERSION=//p' /opt/nexus/.env)
docker exec nexus-db sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc' \
  > /var/backups/nexus/nexus-db-$OLD-$STAMP.dump
tar -czpf /var/backups/nexus/nexus-config-$OLD-$STAMP.tar.gz -C /opt/nexus .env certs docker-compose.release.yml
chmod 600 /var/backups/nexus/*
docker exec -i nexus-db pg_restore -l < /var/backups/nexus/nexus-db-$OLD-$STAMP.dump | head -n 5
ls -l /var/backups/nexus
```

The `pg_restore -l` line must list the dump's header (`; Archive created at …`);
an error means the dump is not usable — stop there. Details and what these files
contain: [BACKUP.md](BACKUP.md).

## 2. Get the `install.sh` of the new version, and verify it

```bash
NEW=0.5.0          # ← the version you upgrade to
cd /root
mkdir -p nexus-$NEW && cd nexus-$NEW
curl -fsSLO "https://github.com/Harumper/nexus/releases/download/v$NEW/install.sh"
curl -fsSLO "https://github.com/Harumper/nexus/releases/download/v$NEW/SHA256SUMS"
sha256sum -c --ignore-missing SHA256SUMS
```

It must print `install.sh: OK`. The same sha256 is printed in the "Install the
server" section of the Release notes, and in the README of that version's tag:
compare it with `sha256sum install.sh`.

## 3. Change `NEXUS_VERSION`, then run the installer

```bash
sed -i "s/^NEXUS_VERSION=.*/NEXUS_VERSION=$NEW/" /opt/nexus/.env
grep ^NEXUS_VERSION= /opt/nexus/.env
bash install.sh --yes
```

Nothing else in `.env` changes. The installer:

- refuses to run if `NEXUS_VERSION` in `.env` is not its own version (so the
  compose file and the images are always of one version) — nothing is changed
  then;
- replaces `docker-compose.release.yml` by the one of the new Release, verified
  against its `SHA256SUMS` (the previous one is kept as
  `docker-compose.release.yml.bak`);
- pulls the new images and recreates the containers;
- waits until everything is healthy. **The database migrations run
  automatically** when the new backend starts (`prisma migrate deploy`, before it
  answers): if one fails, the backend does not start, the installer stops on
  `not healthy` and prints the logs. Then do not retry in a loop: keep the logs
  and see "Rollback".

Check: the UI opens, the sidebar shows the new version, the machines come back
online (they reconnect by themselves within a minute).

New variables of the new version are optional unless the Release notes say
otherwise; they are documented in its `.env.example`. Add them to
`/opt/nexus/.env` by hand, then `docker compose -f /opt/nexus/docker-compose.release.yml up -d`.

## 4. The agents

The server upgrade does not touch the agents. Two badges on the machines tell
what is left to do — and both may be absent if the agent did not change.

**"↑ Update available"** — the new server serves a newer signed agent. On
the machine's page: **Update the agent**; for many machines: select them in
**Machines**, bulk action **Update the Nexus agent**. The agent downloads the binary,
verifies its signature against `/etc/nexus/release.pub`, replaces itself and
reconnects. This replaces **only the binary**.

**"⚠ Redeploy required"** (outdated sudoers; **"⚠ Redeploy + update"** when
both apply — this procedure covers both) — the new agent needs sudo rules that the
host does not have yet; some actions fail until then. The sudoers is written
only by `install-agent.sh`: re-run it on each such host, **without an enrollment
token** (the identity is kept; this is not a re-enrollment). With the binary of
the Release, one run installs both the new binary and the new sudoers. On the
host, as root, with `NEW` = the server version:

```bash
NEW=0.5.0          # ← the server version
ARCH=$(dpkg --print-architecture)         # amd64 or arm64
BASE="https://github.com/Harumper/nexus/releases/download/v$NEW"
mkdir -p /root/nexus-agent-$NEW && cd /root/nexus-agent-$NEW
for f in install-agent.sh nexus-agent-linux-$ARCH nexus-agent-linux-$ARCH.minisig SHA256SUMS; do
  curl -fsSLO "$BASE/$f"
done
sha256sum -c --ignore-missing SHA256SUMS
```

It must print `OK` for `install-agent.sh` and `nexus-agent-linux-$ARCH`. Then:

```bash
URL=$(sed -n 's/^NEXUS_SERVER_URL=//p' /etc/nexus/agent.env)
ID=$(sed -n 's/^NEXUS_MACHINE_ID=//p' /etc/nexus/agent.env)
bash install-agent.sh --server-url "$URL" --machine-id "$ID" --binary nexus-agent-linux-$ARCH
```

The script verifies the binary's signature against the project key before
changing anything, keeps the identity (`/var/lib/nexus/keys`), the pinned CA
(`/etc/nexus/ca.crt`) and `release.pub`, rewrites the sudoers and the service,
and restarts the agent: `Local identity detected: refreshing (sudoers/binary)
without re-enrollment.` The badge disappears at the next heartbeat.

Do **not** pass `--enrollment-token` here: with an identity on the host, the
script refuses it (that would be a re-enrollment — the "Re-enroll" button of
the UI).

**Remote scripts (`script.execute`).** From the agent of BUGS-R0 2d on, a
signed script runs only if the file `/etc/nexus/allow-remote-script` exists
(owned by root); the old sudoers line no longer counts. On the hosts that run
remote scripts, add `--allow-remote-script` to the `install-agent.sh` command
above — without it, the script removes the file, and scripts are refused. To
allow them on a host without re-running the script, as root:

```bash
install -m 0644 -o root -g root /dev/null /etc/nexus/allow-remote-script
```

To check: `ls -l /etc/nexus/allow-remote-script` shows `-rw-r--r-- 1 root root`.
To refuse remote scripts again: `rm /etc/nexus/allow-remote-script`.

Upgrade the agents **after** the new server version is validated: an agent
never goes back to an older version by itself (anti-rollback), so a server
rollback would leave newer agents behind.

## Rollback

A migration is **not undone**: there is no "down" migration, and an older
backend does not run on a database migrated by a newer one. Going back is
therefore **restoring the backup of step 1**, with the previous version:
everything done since that backup (machines added, history, audit) is lost.

```bash
OLD=0.3.0                  # ← the version before the upgrade
DUMP=/var/backups/nexus/nexus-db-0.3.0-20261204-101500.dump   # ← its dump (step 1)
cd /opt/nexus
docker compose -f docker-compose.release.yml stop frontend backend
docker exec nexus-db sh -c 'dropdb -U "$POSTGRES_USER" "$POSTGRES_DB" && createdb -U "$POSTGRES_USER" "$POSTGRES_DB"'
docker exec -i nexus-db sh -c 'pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB" --no-owner --exit-on-error' < "$DUMP"
sed -i "s/^NEXUS_VERSION=.*/NEXUS_VERSION=$OLD/" /opt/nexus/.env
cd /root
mkdir -p nexus-$OLD && cd nexus-$OLD
curl -fsSLO "https://github.com/Harumper/nexus/releases/download/v$OLD/install.sh"
curl -fsSLO "https://github.com/Harumper/nexus/releases/download/v$OLD/SHA256SUMS"
sha256sum -c --ignore-missing SHA256SUMS
bash install.sh --yes
```

Limits:

- agents already upgraded to the newer agent stay on it (anti-rollback); an
  older server with a newer agent is not guaranteed to work — hence "agents
  last" above;
- a machine added after the backup is unknown to the restored database: add
  it again (**Machines → Add a machine**) and, on its host, append `--reenroll`
  to the install step of the command (its old identity is wiped first);
- the `.env` and `certs/` are not changed by an upgrade, so they need no
  rollback.
