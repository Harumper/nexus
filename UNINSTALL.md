# Uninstalling Nexus

Every command runs as root: start with `sudo -i`. Uninstall the **agents
first**: while the server still runs, you can see which machines are left.

## An agent

On the agent host, with `V` = the server version (bottom of the UI sidebar):

```bash
V=0.2.0            # ← the server version
mkdir -p /root/nexus-uninstall && cd /root/nexus-uninstall
curl -fsSLO "https://github.com/Harumper/nexus/releases/download/v$V/install-agent.sh"
curl -fsSLO "https://github.com/Harumper/nexus/releases/download/v$V/SHA256SUMS"
sha256sum -c --ignore-missing SHA256SUMS
bash install-agent.sh --uninstall
```

`sha256sum` must print `install-agent.sh: OK`. `--uninstall` needs nothing else
(no server, no token) and removes: the service, the binary, the keys and the
enrollment state, `/etc/nexus` (configuration, `release.pub`, pinned CA), the
watchdog snapshots, the sudoers file, the `nexus-agent` user and group, the
logs. It leaves the `/etc/sudoers.bak.*` copies made at install (remove them by
hand if you want).

Check:

```bash
systemctl status nexus-agent --no-pager; id nexus-agent; ls /etc/nexus /var/lib/nexus /etc/sudoers.d/nexus-agent
```

All four must answer "could not be found" / "no such user" / "No such file or
directory".

Then, in the UI: open the machine, **Delete** (this deletes its metrics and
audit history in Nexus). Deleting the machine in the UI first also works: the
agent then just fails to connect until it is uninstalled.

Changes the agent made **on purpose** stay — they belong to the host now:
packages installed, firewall rules, users and SSH keys created through Nexus,
the sshd hardening drop-in (`/etc/ssh/sshd_config.d/99-nexus-hardening.conf`).

## The server

This deletes the database (machines, users, history) and the local CA: a later
install starts from zero, and every agent must be re-enrolled. Take a backup
first if there is any chance you need it ([BACKUP.md](BACKUP.md)).

```bash
cd /opt/nexus
docker compose -f docker-compose.release.yml down --volumes --rmi all
cd /
rm -rf /opt/nexus
```

- `down --volumes` removes the containers, the `nexus` network and the database
  volume (`nexus_postgres_data`);
- `--rmi all` removes the images (`nexus-backend`, `nexus-frontend`,
  `postgres:16-alpine` — Docker keeps an image another container still uses);
- `rm -rf /opt/nexus` removes `.env` (secrets), `certs/` (the CA and its private
  key) and the compose file.

Check:

```bash
docker ps -a --filter name=nexus-; docker volume ls --filter name=nexus_; ls /opt/nexus
```

Nothing listed under the two headers, and `No such file or directory`.

Also remove, if you made them: the backups (`/var/backups/nexus`, and their
copies elsewhere), the cron job `/etc/cron.d/nexus-backup`, the CA imported into
your browsers ("Nexus local CA"), the DNS record. Docker itself stays.
