# Releasing the Nexus agent

The backend serves **signed** agent binaries, one per architecture (`amd64`,
`arm64`), for install and for the signed self-upgrade. It takes them from the
first configured source (RELEASE-R2):

1. **Override folder** — `NEXUS_AGENT_RELEASE_DIR`, a folder you mount (see
   "Serving your own signed builds" below), for people who build and sign their
   own releases. When it is set, it is the **only** source (no mixing with the
   embedded binaries).
2. **Embedded** — `/app/agent/` in the backend image. The released images
   (`ghcr.io/harumper/nexus-backend:<version>`) carry the project's signed
   binaries there (RELEASE-R4); an image you build from source does not.
3. **Neither** — `/api/agents/download` answers `503` with the reason and does not
   consume the download token: you can neither install nor upgrade an agent until
   a signed release is in place. This is fail-closed by design.

Agents tell the backend their architecture (enrollment and every heartbeat);
agents built before RELEASE-R2 do not report it on heartbeat and are served
`amd64`, the only architecture built before.

This guide is the **CI-agnostic** way to build, sign, and publish a release.
(`scripts/nexus-release.sh` automates the same thing but is tied to the
maintainer's GitLab CI — see the note at the end.)

The trust model: releases are signed with an **offline minisign key** you hold.
The backend only relays the signature; a compromised backend cannot push a
trojaned binary. See [OPERATOR-KEYS.md](OPERATOR-KEYS.md) and the "Supply chain &
agent integrity" section of the [README](README.md).

## Prerequisites

- [minisign](https://jedisct1.github.io/minisign/) installed (`apt install minisign` / `brew install minisign`).
- On the signing machine, for `scripts/nexus-release.sh`: `curl`, `jq` (`apt install jq` / `brew install jq`), `tar`, `gzip`.
- Either Go 1.26.12 **or** Docker (to build the binary).
- A running backend with a strong `ECDSA_MASTER_SECRET` set (it refuses to start otherwise).

## One-time setup — the release key

1. Generate an offline release keypair (once):

   ```sh
   minisign -G -p nexus-release.pub -s nexus-release.key
   # choose a strong password; it encrypts nexus-release.key
   ```

   - `nexus-release.key` (private) → your secrets vault. **Never** commit it, put
     it in an image, or copy it onto an agent.
   - `nexus-release.pub` (public) → safe to share.

2. Give the **public** key to the backend so it auto-deploys `release.pub` to
   agents at install/re-enroll. By default the backend uses the **project key**
   committed in [`keys/nexus-release.pub`](keys/nexus-release.pub) (keyid
   `D722D5094AB7F868`), which signs the project's releases. If you sign your own
   builds, replace it: in the backend `.env`, set the single base64 line (`RW…`)
   of your `nexus-release.pub`:

   ```sh
   NEXUS_RELEASE_PUBKEY=RW....
   ```

See [OPERATOR-KEYS.md](OPERATOR-KEYS.md) for key custody, rotation, and the
optional script-signing key.

## Per release — build → sign → publish

Pick a version (semver), e.g. `0.1.0`. The **same** string must be baked into the
binary and written to `VERSION` (the self-upgrade check requires
`nexus-agent --version` to equal the published version).

### 1. Build the agent — both architectures (reproducible, static)

Use the release build script — the CI's (`release-build`) and the maintainer's:
`-trimpath` and `-buildvcs=false` keep paths and git state out of the binary, so
two builds of the same source give the same `sha256`. With Go 1.26.12 (install:
"Installing Go 1.26.12" below):

```sh
AGENT_VERSION=0.1.0 sh scripts/build-agent-release.sh dist
# dist/amd64/nexus-agent, dist/arm64/nexus-agent (+ .sha256), dist/VERSION
```

Or with Docker (no Go needed, pinned toolchain — same bytes as CI):

```sh
docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp -e GOTOOLCHAIN=local \
  -e AGENT_VERSION=0.1.0 -v "$PWD:/src" -w /src \
  golang:1.26.12-alpine@sha256:e48d0fb2a2d1aa6959b08cc4424ac6ec0f166af3812b6beec13b56dfc401c674 \
  sh scripts/build-agent-release.sh /src/dist
```

### 2. Sign them (offline)

```sh
for arch in amd64 arm64; do minisign -S -s nexus-release.key -m "dist/$arch/nexus-agent"; done
# produces dist/<arch>/nexus-agent.minisig
```

### 3. Serving your own signed builds — the override folder

The build script already wrote `dist/VERSION` (one for both architectures). The
backend reads, in the folder `NEXUS_AGENT_RELEASE_DIR` points to:

```
release/
  VERSION
  amd64/nexus-agent   amd64/nexus-agent.minisig
  arm64/nexus-agent   arm64/nexus-agent.minisig
```

```sh
mkdir -p release
cp -r dist/VERSION dist/amd64 dist/arm64 release/
```

`docker-compose.yml` does not mount it (the released image embeds the project's
binaries); add it next to it in a `docker-compose.override.yml`, which compose
merges automatically:

```yaml
services:
  backend:
    environment:
      NEXUS_AGENT_RELEASE_DIR: /release
    volumes:
      - ./release:/release:ro
```

and set `NEXUS_RELEASE_PUBKEY` to your public key (step 2 of the one-time setup).

An architecture missing from the folder is refused for that architecture only
(`503` at install, explicit error at upgrade). The older single-architecture
layout (`release/nexus-agent` + `.minisig` at the top) is still read, as `amd64`.
No backend restart is needed — it reads these on demand. Do **not** commit the
`release/` contents; they are deployment artifacts.

## Verify

- `GET /api/agents/download?arch=amd64` (and `arm64`) no longer returns `503`.
- In the UI, **Machines → Add a machine** now produces a full install command.
- Install the first agent on a target host (run the generated command as root).
  The agent verifies the minisign signature against the `release.pub` it received,
  fail-closed.

Anyone can independently rebuild the binary and confirm it matches the signed
`sha256` — see "Reproducible build verification" in [OPERATOR-KEYS.md](OPERATOR-KEYS.md).

## Rollout to existing agents (upgrades)

Once a newer signed release is served (new image, or new files in the override
folder), the backend reports the new version
in each agent's status and serves each agent the binary of its architecture; trigger the self-upgrade from the UI (or
`POST /api/machines/:id/agent/upgrade`). The agent downloads only from its pinned
backend over https, re-checks the signature and an anti-rollback version floor,
and reverts via a dead-man's switch if the new binary fails to reconnect.

## Optional — distribute the binary via GitHub Releases

The override folder above is what your **backend** serves to agents. If you also
want to distribute the signed binary **publicly** (manual installs, third-party
verification), attach it to a GitHub Release. Publish the **same** already-signed
bytes — never re-sign (a second signature diverges and re-prompts for the offline
key). A GitHub Release is a distinct object: if you mirror the repo to GitHub, the
mirror carries tags/commits but **not** Releases, so this is an explicit step.

1. Re-verify locally before publishing (never upload unverified bytes), and build
   the checksums:

   ```sh
   minisign -Vm nexus-agent -p nexus-release.pub
   sha256sum nexus-agent nexus-agent.minisig nexus-release.pub > SHA256SUMS
   ```

2. Ensure the tag already exists on GitHub. If you mirror the repo, wait for the
   tag to propagate first — the Release must attach to the existing (mirrored)
   tag, not create a competing one.

3. Create the Release and upload the assets with the
   [`gh`](https://cli.github.com/) CLI (authenticated, scope `contents:write`):

   ```sh
   gh release create v0.1.0 \
     nexus-agent nexus-agent.minisig nexus-release.pub SHA256SUMS \
     -R owner/repo --verify-tag --title v0.1.0 \
     --notes 'Verify: minisign -Vm nexus-agent -p nexus-release.pub && sha256sum -c SHA256SUMS'
   ```

Consumers verify with the published `nexus-release.pub` (pin it out-of-band) — the
same trust model as the in-product signed auto-upgrade.

## Maintainer automation (GitLab)

Before a release, commit the version: `backend/package.json` and
`frontend/package.json` at `X.Y.Z`, `NEXUS_INSTALL_VERSION="X.Y.Z"` in
`scripts/install.sh` (the server installer's default — INSTALL-5c), and a
`## [X.Y.Z]` section in `CHANGELOG.md`.
The tag pipeline refuses a `vX.Y.Z` tag that disagrees with them
(`release-version-check`), and `nexus-release.sh` proposes exactly that version
and checks it before creating the tag.

`scripts/nexus-release.sh` and the tag pipeline do all of the above **for a GitLab
CI setup** (RELEASE-R3/R4). They are specific to the maintainer's GitLab, GitHub
mirror and production; use this manual guide otherwise.

1. **Tag** — it proposes the code's version, you confirm, it creates `vX.Y.Z`.
2. **CI `release-build`** — builds amd64 + arm64 with
   `scripts/build-agent-release.sh` (the one release build) and publishes them to
   the project's **generic Package Registry**, `nexus-agent/<agent version>/`:
   `nexus-agent-linux-amd64`, `nexus-agent-linux-arm64`, `VERSION`, `SHA256SUMS`.
   The package is keyed by the **agent** version: a release whose agent did not
   change finds it already there (same sha256) and reuses it; different bytes for
   a published version are refused.
3. **Signing machine** — downloads the package and checks `SHA256SUMS`, then
   **rebuilds locally by default**: the tag's sources, built by the tag's own
   `build-agent-release.sh` in the tag's digest-pinned Go image (Docker required),
   must give the same sha256 as the CI for both architectures, or nothing is
   signed. Only `--no-rebuild`, explicit, skips it (shown on the approval screen
   and written in the audit log). The rebuild runs **with Docker or without**
   (`--rebuild-with docker|go`, or `REBUILD_WITH` in the config; default: Docker if
   installed, else Go): without Docker, a local Go toolchain at **exactly** the
   version of the tag's `release-build` image — checked with `go version` before
   compiling, refused otherwise — runs the same script in a clean environment
   (no `GOFLAGS`, `GOAMD64`… from your shell). Both give the same bytes.
4. **Approval** (both sha256, rebuild result), then **one** `minisign` call signs
   both binaries (minisign ≥ 0.10, one password). Each signature must verify with
   the **project key** at the tag (`keys/nexus-release.pub`), or nothing is sent.
5. **Signatures** `nexus-agent-linux-<arch>.minisig` are uploaded to the same
   package and read back. Signatures already there and valid are reused: a
   server-only release signs nothing.
6. **`assemble-backend`** (tag pipeline, manual — **the script starts it** once
   the signatures are uploaded and verified, through the API, and prints the
   pipeline link; if it cannot — job already started, pipeline or job not found,
   token not allowed to run jobs on the protected tag — it says so and ends
   normally: start it by hand) builds `backend-signed:vX.Y.Z` = `FROM` the **tested**
   `backend:vX.Y.Z` (not rebuilt) + the signed agent in `/app/agent/<arch>/`. The
   agent is embedded only if each binary matches `SHA256SUMS` and its `.minisig`
   verifies with `keys/nexus-release.pub`; the backend inside the image must then
   resolve both architectures from it. This is the image production runs **and**
   the one published. Images are keyed by **tag** in a tag pipeline
   (`backend:vX.Y.Z`, labelled `X.Y.Z`) and by **commit** in a branch pipeline
   (`backend:<sha>`, labelled `X.Y.Z-dev+<sha7>`): the master and tag pipelines of
   one commit never overwrite each other. On `master`, `assemble-backend` runs
   automatically with the agent of the last release (what production served).
   **ASSEMBLE-PENDING**: the `master` pipeline of the version commit already
   targets the NEW agent once the tag exists, but that agent is published and
   signed only later (tag pipeline's `release-build`, then this script). When
   **neither** `.minisig` of `nexus-agent/X.Y.Z/` is in the Package Registry
   (binaries already published by `release-build` or not: the normal state until
   this script signs), the job exits **3** — orange
   (`allow_failure: exit_codes: [3]`), pipeline green — with "agent X.Y.Z is not
   signed yet … the assembly will be done through nexus-release.sh".
   Every other case stays red: a tag pipeline, one `.minisig` only, a bad
   signature, `SHA256SUMS` missing next to the signatures, a refused or
   unreachable registry. That
   pipeline then has no `backend-signed:<sha>`: deploy the TAG pipeline.
7. **`deploy-prod`** (tag pipeline) first refuses, before touching the server,
   when `backend-signed:<key>` is not in the registry (`check_deploy_image`,
   with the job's registry credentials); it then deploys `backend-signed:vX.Y.Z` and checks the
   running backend embeds the expected agent for both architectures, with no
   `/release` override.
8. **Publication — two manual buttons on `master`**, one way to publish each
   thing (below). The tag pipeline publishes nothing: its only manual jobs are
   `assemble-backend` and `deploy-prod`.

### Publication — two buttons on master

| What | Button |
|---|---|
| Code + tags → `github.com/Harumper/nexus` | **`publish-github`** |
| Images → `ghcr.io/harumper/nexus-{backend,frontend}` **and** the GitHub Release (binaries, `.minisig`, `SHA256SUMS`, notes) | **`publish-ghcr`** |

Nothing else publishes: no automatic mirror, nothing from a tag pipeline. For a
release `vX.Y.Z` (or `vX.Y.Z-rc.N`), after `assemble-backend` (and `deploy-prod`) in
the tag pipeline, in the `master` pipeline **of the release commit**:

1. **`publish-github`** — pushes that commit as GitHub `master` and every tag it
   contains (it also works from any later pipeline). Fast-forward only, **never
   `--force`**: if GitHub `master` has commits GitLab does not, the job fails and
   lists them — merge them into GitLab `master`, then use the new pipeline. A tag
   already on GitHub on another object is refused (a published tag never moves).
   GitHub already ahead (published from a newer pipeline) is fine. The token
   reaches git through `GIT_ASKPASS` — never in a URL, a command line or the log.
   The log lists the tracked files that look sensitive (`CLAUDE.md`, `.claude/`,
   `pentest/`, `.env`, keys, dumps…) — informative, not blocking yet: review it
   before the first publication.
2. **`publish-ghcr`** — one click, images **and** GitHub Release:
   - the version is both `package.json` (they must agree, with a `## [X.Y.Z]`
     CHANGELOG section; a `-dev` version is refused);
   - the release tag on this commit: `vX.Y.Z`, else the highest `vX.Y.Z-rc.N`
     (a release candidate); none → refused (retry once tagged);
   - the images are the **tag pipeline's** `backend-signed:<tag>` and
     `frontend:<tag>`, labelled with the release version and built from this
     commit (a `-dev` build is refused); the backend's agent is verified again
     (Package Registry, `SHA256SUMS`, signature, served by the backend in the
     image) — `assemble-backend` not run yet → refused, retry later;
   - the tag must already be on GitHub at this commit (`publish-github`) —
     checked **before** anything is pushed;
   - **ghcr.io**: the version tag is never rewritten; `X.Y` if it is the highest
     `X.Y.*` final (a backport moves its `X.Y`), `latest` if it is the highest final
     version; an rc gets `X.Y.Z-rc.N` only. Every push is verified by digest.
     `docker-compose.release.yml` must pull exactly these two images by default
     (checked before any push);
   - **anonymous pull check** (GHCR-CHECK): after the pushes and before the
     Release, each release image of `docker-compose.release.yml` must answer
     `200` to `GET /v2/<image>/manifests/<version>` **without credentials**
     (OCI manifest / OCI index / Docker v2). A private package answers 401 →
     the job fails ("private or missing image: make the package public on
     GitHub"); make it public, re-run: the images are kept, the Release follows;
   - **GitHub Release**: created as a draft, assets uploaded or checked identical,
     then published — `latest` per the same rule, an rc is a **prerelease**.
     Assets: `nexus-agent-linux-{amd64,arm64}`, their `.minisig`, `SHA256SUMS`,
     `nexus-release.pub`; notes = the CHANGELOG section + the ghcr.io digests +
     how to verify;
   - already published (images **and** Release) → **refused**; images there (the
     very same) but the Release not published (a failure in between) → the click
     completes it.

Between releases, `publish-github` alone publishes `master` (the code moves on,
`latest` images stay those of the last release).

A release candidate `vX.Y.Z-rc.N` (package.json and CHANGELOG at `X.Y.Z`) ships
the agent of the last **final** release: `nexus-release.sh` only handles final
tags (tag an rc by hand: `git tag vX.Y.Z-rc.N <commit>`), and an agent change has
to go through a final release to be signed. `publish-ghcr` publishes it like a
final version, as `X.Y.Z-rc.N` images and a GitHub prerelease.

Requirements on the GitLab side: the token needs the **`api`** scope (tag
creation, signature upload — checked at start: `read_api` is refused), Developer
role (Maintainer if `v*` tags are protected). Recommended project settings:
protect `v*` tags; **Packages and registries → Duplicate packages: generic → do
not allow duplicates**, so a published file can never be replaced (the scripts
already upload each file at most once and check what the registry serves).

### Installing Go 1.26.12 for a rebuild without Docker

Use the official archive and check it against the checksum published by the Go
project (<https://go.dev/dl/>, or `curl -s 'https://go.dev/dl/?mode=json&include=all'`):

| Archive | SHA256 |
|---|---|
| `go1.26.12.linux-amd64.tar.gz` | `625e6b3f7170876645a980a9c5813c1bba8b3182ba2d06f002b8dcbb599b9f1f` |
| `go1.26.12.linux-arm64.tar.gz` | `f9d17b1a3568a74cf5ff519f43de64dd6b90460fb0fc875324b3df8aba991428` |

```sh
curl -fsSLO https://go.dev/dl/go1.26.12.linux-amd64.tar.gz
echo "625e6b3f7170876645a980a9c5813c1bba8b3182ba2d06f002b8dcbb599b9f1f  go1.26.12.linux-amd64.tar.gz" | sha256sum -c
# → go1.26.12.linux-amd64.tar.gz: OK   (anything else: delete it, do not install)
sudo mkdir -p /usr/local/go1.26.12
sudo tar -C /usr/local/go1.26.12 --strip-components=1 -xzf go1.26.12.linux-amd64.tar.gz
/usr/local/go1.26.12/bin/go version   # → go version go1.26.12 linux/amd64
```

A dedicated directory leaves any other Go on the machine untouched. Point the
script at it in `~/.config/nexus-release.env`: `NEXUS_GO=/usr/local/go1.26.12/bin/go`
(and `REBUILD_WITH=go` to prefer it even when Docker is installed). When a release
moves to a newer Go (the `release-build` image changes), install that version the
same way — the script names the version it expects.

Its configuration lives in `~/.config/nexus-release.env` (template:
`scripts/nexus-release.env.example`). **Required** — the script refuses to start,
naming the variable, if one is empty or still holds a template value
(`example.com`, `your-group`):

| Variable | Content |
|---|---|
| `GITLAB_URL` | GitLab instance, e.g. `https://gitlab.mycompany.net` |
| `PROJECT_ID` | project path URL-encoded (`group%2Fnexus`) or numeric ID |
| `GITLAB_PROJECT_PATH` | project path, plain (`group/nexus`) — UI links |
| `GITLAB_TOKEN` | project access token, **`api`** scope, on this project only |

Optional, with defaults: `REBUILD_WITH` (`auto`), `NEXUS_GO` (`go`), `RELEASE_KEY`,
`DEFAULT_REF`, `RELEASE_JOB`, `POLL_TIMEOUT`, `POLL_INTERVAL`, `LOG_DIR`. The
former `PROD_HOST`, `PROD_RELEASE_USER`, `NEXUS_RELEASE_SSH_KEY` and `SSH_STRICT`
are no longer read (no more rsync to production): remove them.

### Tokens and CI/CD variables (publication)

| Name | Where | What exactly |
|---|---|---|
| `GHCR_TOKEN` | GitLab CI/CD variable — **masked and hidden, protected** | GitHub **classic** personal access token, scope **`write:packages`** only (it implies `read:packages`; nothing else — no `repo`, no `delete:packages`), with an expiration date. ghcr.io does not accept fine-grained tokens for pushing. |
| `GHCR_USER` | GitLab CI/CD variable — protected | the GitHub login owning `GHCR_TOKEN` (`Harumper`) |
| `GITHUB_RELEASE_TOKEN` | GitLab CI/CD variable — **masked and hidden, protected** | GitHub **fine-grained** personal access token: resource owner `Harumper`, repository access **only `Harumper/nexus`**, repository permissions **Contents: Read and write** (Metadata: read-only is added automatically), nothing else, with an expiration date. Used by `publish-ghcr` (Releases API) **and** `publish-github` (git push over HTTPS — Contents: write is what a push needs). If a `.github/workflows/` file is ever committed, GitHub refuses the push unless the token also has **Workflows: Read and write**. |
| `GITLAB_TOKEN` (signing machine) | `~/.config/nexus-release.env` | unchanged: project access token, `api` scope, Developer (Maintainer if `v*` tags are protected) |
| `CI_JOB_TOKEN` | built in | reads the Package Registry and the project registry — nothing to create |

GitLab settings: **protect `v*` tags** (Settings → Repository → Protected tags)
**and keep `master` protected** — protected variables are only given to protected
refs: without it the master buttons (`publish-github`, `publish-ghcr`) cannot
publish; keep **generic duplicate
packages disallowed**.

**The GitLab push mirror to GitHub goes away** (Settings → Repository → Mirroring
repositories): `publish-github` replaces it — one way to publish the code. A push
mirror also overwrites GitHub with GitLab's refs, while `publish-github` refuses a
divergence. Delete it once `publish-github` is available on `master` — see the
switch below — then revoke, on GitHub, the token the mirror used.
Defaults in `.gitlab-ci.yml`, overridable as CI/CD variables: `GHCR_NAMESPACE`
(`harumper`), `GITHUB_REPO` (`Harumper/nexus`), `PUBLIC_SOURCE_URL`.
GitHub, once, after the first publication: ghcr.io creates the two packages
**private**; make them public (Package settings → Change visibility) —
`publish-ghcr` refuses to publish the Release until both answer an anonymous
pull (GHCR-CHECK). The images
carry `org.opencontainers.image.source`, which links them to the repository.

### Switching production to the embedded binaries (once)

Production used the `/release` folder filled by the old `nexus-release.sh` rsync.
From this version on, the compose file no longer mounts it, and `deploy-prod`
refuses a backend that still has the override.

1. **Before the first deploy with this version**: on `master`, `assemble-backend`
   needs a signed agent in the Package Registry. The last release (`v0.1.0`)
   predates it (its agent only exists in `/release`), so **master cannot be
   deployed until the next release**: release first.
2. **Release** `vX.Y.Z` with `scripts/nexus-release.sh` (it signs; it no longer
   touches the server). In the tag pipeline: **`assemble-backend`**, then
   **`deploy-prod`** (the compose file without `/release` is copied; the job checks
   the embedded agent), then publish with the buttons above (`v0.2.0` stays
   internal — never published; `v0.3.0` is the first public release).
3. **Check production**: the sidebar shows `X.Y.Z`; `docker exec nexus-backend cat
   /app/agent/VERSION`; on ONE machine, upgrade the agent from the UI (or install a
   test host), then the rest of the fleet.
4. **Remove by hand on the server** (the CI never touches them):
   - the release folder: `ls -la /docker_server/nexus/release` (expect the last
     `nexus-agent*` + `VERSION`), then `rm -rf /docker_server/nexus/release`;
   - the confined publication user and its access — look first, then remove what
     you set up:
     ```sh
     getent passwd nexus-release
     grep -rn nexus-release /etc/ssh/sshd_config /etc/ssh/sshd_config.d/ /etc/sudoers.d/ 2>/dev/null
     sudo userdel -r nexus-release            # its home holds the authorized_keys entry
     # delete any "Match User nexus-release" block found above, then:
     sudo sshd -t && sudo systemctl reload ssh
     ```
   - in the server `.env`: the line `NEXUS_RELEASE_PUBKEY=…` if it is the project
     key (`RWRo+LdK…`, keyid `D722D5094AB7F868`) — the backend now uses the
     committed key by default, and a stale copy would win after a key rotation;
     any `NEXUS_AGENT_*` line (no longer read by the compose file);
   - a `docker-compose.override.yml` that mounts `/release`, if you made one.
5. **On the signing machine**: delete `PROD_HOST`, `PROD_RELEASE_USER`,
   `NEXUS_RELEASE_SSH_KEY`, `SSH_STRICT` from `~/.config/nexus-release.env`, and
   the SSH key pair `~/.ssh/nexus-release{,.pub}` (it only opened the rsync).

Rollback across the switch: `deploy-prod` of a pipeline older than this version
expects `/release`, which step 4 removed — roll back to a version from this one on.
