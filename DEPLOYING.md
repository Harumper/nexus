# Deploying the Nexus server (maintainers, GitLab CI)

The server (backend + frontend + PostgreSQL) is deployed by the manual CI job
`deploy-prod`, on `master` and on tags. The agent is NOT deployed this way: it
ships as a signed release (see [RELEASING.md](RELEASING.md)).

## How it works

- `build-backend` / `build-frontend` push `$CI_REGISTRY_IMAGE/{backend,frontend}:<full commit sha>`
  (and `:latest` as a secondary tag that nothing deploys). A push counts only
  if the registry serves the same digest as the local image.
- `deploy-prod` copies `docker-compose.yml` and `scripts/nexus-deploy.sh` to the
  server (`DEPLOY_PATH`, default `/docker_server/nexus`) and runs
  `sh nexus-deploy.sh <commit sha> <registry image>` there, which:
  1. pulls the two images of that SHA (if not already on the server);
  2. records **both** `CI_REGISTRY_IMAGE` and `IMAGE_TAG` in the server's `.env`
     (`docker-compose.yml` reads them; other lines untouched, mode/owner kept),
     reads them back, and checks that `docker compose config` resolves exactly
     these two images — before anything is stopped. Otherwise (a shell variable
     or a `docker-compose.override.yml` shadowing `.env`, which would make a
     manual `docker compose up -d` fall back to another image) it restores
     `.env` and stops with the reason;
  3. `docker compose down` + `up -d`;
  4. waits until the backend is healthy (the migrations run in its entrypoint)
     and checks that each container runs exactly that image.
- The registry login uses the job token on ssh's **stdin** (never in a remote
  command line) and is logged out at the end of the job.
- The server's SSH host key is **pinned** (no `ssh-keyscan`).

## CI/CD variables

| Variable | Type | Content |
|---|---|---|
| `PROD_SERVER_HOST`, `PROD_SERVER_USER` | Variable | SSH target (the user runs docker and can write `.env`) |
| `PROD_SSH_PRIVATE_KEY` | Variable, masked, protected | deploy key |
| `PROD_SSH_KNOWN_HOSTS` | **File**, protected | the server's host keys (below) |
| `PROD_PUBLIC_URL` | Variable | public URL of the UI, e.g. `https://nexus.example.com` (environment link) |
| `DEPLOY_PATH` | Variable (optional) | deployment directory if not `/docker_server/nexus` |

### `PROD_SSH_KNOWN_HOSTS` — get the value from a trusted channel

Run this **on the server itself** (console, or an SSH session whose host key you
already trust), with `H` set to the exact value of `PROD_SERVER_HOST`:

```sh
H=<value of PROD_SERVER_HOST>
for f in /etc/ssh/ssh_host_*_key.pub; do printf '%s %s\n' "$H" "$(cut -d' ' -f1,2 "$f")"; done
```

Paste the output as the content of the File variable. If sshd listens on another
port than 22, write the host as `[host]:port`.

Never get it with `ssh-keyscan` from another machine: that trusts whatever
answers on the network — exactly what pinning prevents. To double-check, compare
the fingerprints of the variable's content with the server's own, read on its
console:

```sh
ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub      # on the server
ssh-keygen -lf known_hosts_value.txt                   # the variable's content, on your machine
```

When the server's host keys change (reinstall), update the variable: the job
fails with `REMOTE HOST IDENTIFICATION HAS CHANGED` until then.

## Rollback = redeploy the previous SHA

The job prints the SHA it replaced (`rollback: sh nexus-deploy.sh <sha>`), and
the previous value is the `IMAGE_TAG` line you are about to overwrite.

- **From GitLab**: re-run `deploy-prod` in the pipeline of the commit to go back
  to (works for commits that include CI-HARDEN; older pipelines still deploy
  `:latest`).
- **On the server**:

  ```sh
  cd /docker_server/nexus && sh nexus-deploy.sh <previous sha>
  ```

  With one argument, the registry image is read from `.env` (written by every
  deployment); pass it as second argument if `.env` predates CI-HARDEN.

  **Images removed by a prune**: the images of an already-deployed SHA stay on
  the server until `docker image prune` (or `docker system prune`) removes them.
  Rolling back to a SHA whose images are gone needs a pull, hence a
  `docker login <registry>` first — with your own token (read_registry), the
  job token died with its job. Without it the script stops at
  `cannot pull … (registry login?)`, before touching `.env` or any container:

  ```sh
  docker login registry.example.com:5050      # token with read_registry
  cd /docker_server/nexus && sh nexus-deploy.sh <previous sha>
  docker logout registry.example.com:5050
  ```

Database migrations are not rolled back: going back across a migration is only
safe if the older backend works with the newer schema (additive migrations).

## Local / development

`docker-compose.yml` keeps `build:` next to `image:` for backend and frontend:
from a fresh clone, with no `CI_REGISTRY_IMAGE` / `IMAGE_TAG`, `docker compose up
-d --build` builds and runs `localhost/nexus/{backend,frontend}:latest` (no
public image yet). Only the secrets of `.env` are required (README, Quick start).
