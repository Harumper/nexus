# Backing up and restoring Nexus

For a server installed with `install.sh` in `/opt/nexus`. Every command runs as
root: start with `sudo -i`.

## What to keep — and why

| What | Where | Lost = |
|---|---|---|
| The database | volume `nexus_postgres_data` → a `pg_dump` | machines, users, history, alerts, audit |
| `.env` | `/opt/nexus/.env` | `ECDSA_MASTER_SECRET` encrypts the agents' keys in the database: without it, the dump is useless and **every agent must be re-enrolled**. Also `JWT_SECRET`, `POSTGRES_PASSWORD`, `METRICS_TOKEN`, the URLs, `NEXUS_VERSION` |
| `certs/` | `/opt/nexus/certs` | holds the **local CA's private key** (`nexus-ca.key`). The agents **pin** this CA (`/etc/nexus/ca.crt`): a new CA means every agent refuses the server until it is given the new CA again |
| `docker-compose.release.yml` | `/opt/nexus` | nothing serious — the Release of `NEXUS_VERSION` has it (and `install.sh` downloads it again) |

A dump **and** `.env` together hold everything needed to impersonate the server
to the agents and to read the integration tokens: store them encrypted, with
restricted access — ideally not on the Nexus host alone.

The agent hosts keep their own state (`/etc/nexus`, `/var/lib/nexus`): nothing
to back up there for Nexus.

## Back up

```bash
mkdir -p /var/backups/nexus && chmod 700 /var/backups/nexus
STAMP=$(date +%Y%m%d-%H%M%S)
V=$(sed -n 's/^NEXUS_VERSION=//p' /opt/nexus/.env)
docker exec nexus-db sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc' \
  > /var/backups/nexus/nexus-db-$V-$STAMP.dump
tar -czpf /var/backups/nexus/nexus-config-$V-$STAMP.tar.gz -C /opt/nexus .env certs docker-compose.release.yml
chmod 600 /var/backups/nexus/*
docker exec -i nexus-db pg_restore -l < /var/backups/nexus/nexus-db-$V-$STAMP.dump | head -n 5
ls -l /var/backups/nexus
```

- The server keeps running: `pg_dump` takes a consistent snapshot.
- The `pg_restore -l` line must print the dump's header (`; Archive created at
  …`). An error = the dump is not usable.
- The file names carry the version: a dump is restored **with the same
  version** (or an older dump into a newer version — its migrations then run
  at start; never a newer dump into an older version).
- `.env` and `certs/` change only if you change them: one copy of
  `nexus-config-*.tar.gz` after the install and after each change is enough; the
  database, as often as you can afford to lose.
- Then copy both files off the host (`scp`, your backup tool).

Daily, with a cron job — `/etc/cron.d/nexus-backup` (keeps 14 days):

```bash
cat > /etc/cron.d/nexus-backup <<'EOF'
15 3 * * * root umask 077; docker exec nexus-db sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc' > /var/backups/nexus/nexus-db-$(sed -n 's/^NEXUS_VERSION=//p' /opt/nexus/.env)-$(date +\%Y\%m\%d-\%H\%M\%S).dump && find /var/backups/nexus -name 'nexus-db-*.dump' -mtime +14 -delete
EOF
chmod 644 /etc/cron.d/nexus-backup
```

## Restore on the same server

Replaces the current database by the dump. Everything done since the dump is
lost. Same version as the dump (`NEXUS_VERSION` in `.env`, the name of the
file); to go back to an earlier version, see "Rollback" in
[UPGRADING.md](UPGRADING.md).

```bash
DUMP=/var/backups/nexus/nexus-db-0.3.0-20261204-031500.dump   # ← the dump
cd /opt/nexus
docker compose -f docker-compose.release.yml stop frontend backend
docker exec nexus-db sh -c 'dropdb -U "$POSTGRES_USER" "$POSTGRES_DB" && createdb -U "$POSTGRES_USER" "$POSTGRES_DB"'
docker exec -i nexus-db sh -c 'pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB" --no-owner --exit-on-error' < "$DUMP"
docker compose -f docker-compose.release.yml up -d
docker compose -f docker-compose.release.yml ps
```

Wait until the three containers show `(healthy)` (up to a minute), then log in.

## Restore on a new server

The agents reach the server by the name in `AGENT_BACKEND_URL` and pin its CA:
the new host must answer **under the same name** (move the DNS record, or give
it the same IPv4), with the same `.env` and `certs/` — then the agents
reconnect by themselves.

1. On the new host: Docker Engine and Compose v2 (README, "Quick start",
   step 1), and copy the two backup files to `/root`.
2. Put back `.env` and `certs/`, and get the compose file of that version:

```bash
CONF=/root/nexus-config-0.3.0-20261204-031500.tar.gz   # ← the config archive
DUMP=/root/nexus-db-0.3.0-20261204-031500.dump         # ← the dump
mkdir -p /opt/nexus
tar -xzpf "$CONF" -C /opt/nexus
V=$(sed -n 's/^NEXUS_VERSION=//p' /opt/nexus/.env)
cd /root
mkdir -p nexus-$V && cd nexus-$V
curl -fsSLO "https://github.com/Harumper/nexus/releases/download/v$V/install.sh"
curl -fsSLO "https://github.com/Harumper/nexus/releases/download/v$V/SHA256SUMS"
sha256sum -c --ignore-missing SHA256SUMS
bash install.sh --yes --no-start
```

`sha256sum` must print `install.sh: OK`. The installer keeps the restored
`.env` (it refuses if `NEXUS_VERSION` is not its own version) and checks the
compose file against the Release.

3. Start the database alone, restore, then everything:

```bash
cd /opt/nexus
docker compose -f docker-compose.release.yml up -d postgres
until [ "$(docker inspect -f '{{.State.Health.Status}}' nexus-db)" = healthy ]; do sleep 2; done
docker exec -i nexus-db sh -c 'pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB" --no-owner --exit-on-error' < "$DUMP"
cd /root/nexus-$V
bash install.sh --yes
```

The last command pulls the images, starts the stack, waits until it is healthy
and prints the URL and the CA fingerprint — the same as before, since `certs/`
was restored. No install token: the administrators come with the database.
