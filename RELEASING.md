# Releasing the Nexus agent

The backend serves **signed** agent binaries, one per architecture (`amd64`,
`arm64`), for install and for the signed self-upgrade. It takes them from the
first configured source (RELEASE-R2):

1. **Override folder** — `NEXUS_AGENT_RELEASE_DIR` (e.g. the `release/` volume of
   `docker-compose.yml`), for people who build and sign their own releases. When
   it is set, it is the **only** source (no mixing with the embedded binaries).
2. **Embedded** — `/app/agent/` in the backend image. The public image will carry
   the project's signed binaries there (publish-release, R4); images built from
   this repository do not.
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
- Either Go 1.26.11 **or** Docker (to build the binary).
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

The flags are the CI's (`release-build`): `-trimpath` and `-buildvcs=false` keep
paths and git state out of the binary, so two builds of the same source give the
same `sha256`. With Go:

```sh
for arch in amd64 arm64; do
  mkdir -p "dist/$arch"
  (cd agent && CGO_ENABLED=0 GOOS=linux GOARCH="$arch" go build -trimpath -buildvcs=false \
    -ldflags "-w -s -X main.Version=0.1.0" -o "../dist/$arch/nexus-agent" ./cmd/nexus-agent)
done
```

Or with Docker (no Go needed, pinned toolchain — same bytes as CI):

```sh
docker run --rm -v "$PWD/agent:/src:ro" -v "$PWD/dist:/out" \
  golang:1.26.11-alpine@sha256:ecb67f987aa1a57794c91d19ade7ae0209f2f0f5496aaef9e6ae85ddf92d02ab \
  sh -c 'cd /src && for arch in amd64 arm64; do mkdir -p /out/$arch && \
    CGO_ENABLED=0 GOOS=linux GOARCH=$arch go build -trimpath -buildvcs=false \
    -ldflags "-w -s -X main.Version=0.1.0" -o /out/$arch/nexus-agent ./cmd/nexus-agent; done'
```

### 2. Sign them (offline)

```sh
for arch in amd64 arm64; do minisign -S -s nexus-release.key -m "dist/$arch/nexus-agent"; done
# produces dist/<arch>/nexus-agent.minisig
```

### 3. Write the VERSION file (one for both architectures)

```sh
printf '0.1.0\n' > dist/VERSION
```

### 4. Publish into the override folder

The backend reads, in the folder `NEXUS_AGENT_RELEASE_DIR` points to (`/release`
in the container, `./release` on the host — see `docker-compose.yml`):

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

An architecture missing from the folder is refused for that architecture only
(`503` at install, explicit error at upgrade). The older single-architecture
layout (`release/nexus-agent` + `.minisig` at the top) is still read, as `amd64`.
No backend restart is needed — it reads these on demand. Do **not** commit the
`release/` contents; they are deployment artifacts.

### Planned switch to the embedded binaries (R4)

The maintainer's production still uses the override folder (`/release`, filled
by `nexus-release.sh`). Once the public image embeds the signed binaries
(publish-release, R4), `NEXUS_AGENT_RELEASE_DIR` and the `release/` volume leave
`docker-compose.yml` and the backend serves `/app/agent/`. Until then nothing
changes for it.

## Verify

- `GET /api/agents/download?arch=amd64` (and `arm64`) no longer returns `503`.
- In the UI, **Machines → Add a machine** now produces a full install command.
- Install the first agent on a target host (run the generated command as root).
  The agent verifies the minisign signature against the `release.pub` it received,
  fail-closed.

Anyone can independently rebuild the binary and confirm it matches the signed
`sha256` — see "Reproducible build verification" in [OPERATOR-KEYS.md](OPERATOR-KEYS.md).

## Rollout to existing agents (upgrades)

Once a newer signed release is in `release/`, the backend reports the new version
in each agent's status and serves each agent the binary of its architecture; trigger the self-upgrade from the UI (or
`POST /api/machines/:id/agent/upgrade`). The agent downloads only from its pinned
backend over https, re-checks the signature and an anti-rollback version floor,
and reverts via a dead-man's switch if the new binary fails to reconnect.

## Optional — distribute the binary via GitHub Releases

The `release/` volume above is what your **backend** serves to agents. If you also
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
`frontend/package.json` at `X.Y.Z`, and a `## [X.Y.Z]` section in `CHANGELOG.md`.
The tag pipeline refuses a `vX.Y.Z` tag that disagrees with them
(`release-version-check`), and `nexus-release.sh` proposes exactly that version
and checks it before creating the tag.

`scripts/nexus-release.sh` does all of the above **for a GitLab CI setup**: it
creates the tag, waits for the `release-build` job artifact, shows the `sha256`
for approval, signs offline, and rsyncs the trio to a prod host. It is specific to
the maintainer's GitLab + prod host; use this manual guide otherwise. Until R3 it
signs and publishes the **amd64** binary only (flat `release/` layout); the
`release-build` job already builds both architectures (`dist/<arch>/`).

Its configuration lives in `~/.config/nexus-release.env` (template:
`scripts/nexus-release.env.example`). **Required** — the script refuses to start,
naming the variable, if one is empty or still holds a template value
(`example.com`, `your-group`):

| Variable | Content |
|---|---|
| `GITLAB_URL` | GitLab instance, e.g. `https://gitlab.mycompany.net` |
| `PROJECT_ID` | project path URL-encoded (`group%2Fnexus`) or numeric ID |
| `GITLAB_PROJECT_PATH` | project path, plain (`group/nexus`) — UI links |
| `GITLAB_TOKEN` | project access token, `write_api` on this project only |
| `PROD_HOST` | release host serving `/release` |
| `PROD_RELEASE_USER` | its confined rsync user (default `nexus-release`) |

Optional, with defaults: `RELEASE_KEY`, `NEXUS_RELEASE_SSH_KEY`, `DEFAULT_REF`,
`RELEASE_JOB`, `SSH_STRICT`, `POLL_TIMEOUT`, `POLL_INTERVAL`, `LOG_DIR`.
