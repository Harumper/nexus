# Deploying the Nexus server (maintainers, GitLab CI)

The server (backend + frontend + PostgreSQL) is deployed by the manual CI job
`deploy-prod`, on `master` and on tags. The agent is NOT deployed this way: it
ships as a signed release (see [RELEASING.md](RELEASING.md)).

## How it works

- `build-backend` / `build-frontend` push `$CI_REGISTRY_IMAGE/{backend,frontend}:<key>`
  — `<key>` = the full commit sha in a branch pipeline, the tag (`vX.Y.Z`) in a
  tag pipeline (PUBLISH-BUTTONS: the two pipelines of one commit never overwrite
  each other) — and `:latest` as a secondary tag that nothing deploys. A push counts only
  if the registry serves the same digest as the local image.
- `assemble-backend` (RELEASE-R4) pushes `$CI_REGISTRY_IMAGE/backend-signed:<key>`:
  the tested `backend:<key>`, not rebuilt, plus the **signed agent binaries** in
  `/app/agent/<arch>/` (verified against `SHA256SUMS` and the project key). On
  `master` it runs by itself with the agent of the last release; on a tag, run it
  by hand once `nexus-release.sh` has signed. No signed agent yet (before the
  first release with R4) = no `backend-signed` = no deployment: release first
  ([RELEASING.md](RELEASING.md), "Switching production to the embedded binaries").
  ASSEMBLE-PENDING: on a branch, when neither signature (`.minisig`) of that agent
  version is in the Package Registry yet (the version commit, before `nexus-release.sh` signs), the
  job exits 3 — allowed (orange), no `backend-signed:<sha>`; any other failure is red.
- `deploy-prod` first checks that `backend-signed:<key>` exists in the registry
  (`check_deploy_image`) and refuses, without touching the server, when it does not.
- `deploy-prod` copies `docker-compose.yml` to the server (`DEPLOY_PATH`,
  default `/docker_server/nexus`), then — as before CI-HARDEN, but with the
  images of **this commit**, never `:latest`:
  1. `docker pull $CI_REGISTRY_IMAGE/backend-signed:<commit sha>` and
     `$CI_REGISTRY_IMAGE/frontend:<commit sha>`;
  2. `docker tag` them as `nexus-backend:latest` / `nexus-frontend:latest`, the
     names `docker-compose.yml` runs (so a manual `docker compose up -d` runs
     the same images);
  3. `docker compose down` + `up -d`;
  4. waits until the backend is healthy (the migrations run in its entrypoint)
     and checks that each container runs the image of that commit;
  5. checks the backend serves the **embedded** agent: the expected version in
     `/app/agent/VERSION`, a binary and its signature for amd64 and arm64, and no
     `NEXUS_AGENT_RELEASE_DIR` override left on the server.
- **Permanent rule: the CI NEVER writes the production `.env`, nor any server
  configuration file other than `docker-compose.yml`.** Deployment state lives in
  Docker images and tags only; `.env` and any other server config are managed by
  hand by the operator. Do not add a deploy step that writes them.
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

- **From GitLab**: re-run `deploy-prod` in the pipeline of the commit to go back
  to (works for commits that include CI-HARDEN; older pipelines deploy
  `:latest`).
- **On the server** (`<sha>` = full commit SHA of a master pipeline, or the tag
  `vX.Y.Z` of a tag pipeline; `<registry image>` = the project's
  `$CI_REGISTRY_IMAGE`):

  ```sh
  docker tag <registry image>/backend-signed:<sha> nexus-backend:latest
  docker tag <registry image>/frontend:<sha> nexus-frontend:latest
  cd /docker_server/nexus && docker compose down && docker compose up -d
  ```

  The images of an already-deployed SHA stay on the server until a
  `docker image prune -a` / `docker system prune -a` removes them; then
  `docker pull` them first, after a `docker login <registry>` with your own
  token (read_registry) — the job token died with its job.

Only to a commit that has a `backend-signed:<sha>` (RELEASE-R4 or later): older
pipelines deployed a backend without binaries that expects the `/release` folder,
removed at the switch.

Database migrations are not rolled back: going back across a migration is only
safe if the older backend works with the newer schema (additive migrations).

## Local / development

`docker-compose.yml` has only `build:` for backend and frontend: `docker
compose up -d --build` builds `nexus-backend:latest` / `nexus-frontend:latest`
(the same names the deployment retags). Only the secrets of `.env` are required
(README, Quick start). A backend built from source embeds no agent binary
(install/upgrade answer `503`): use the released image
`ghcr.io/harumper/nexus-backend:<version>`, or an override folder of your own
signed builds ([RELEASING.md](RELEASING.md)).
