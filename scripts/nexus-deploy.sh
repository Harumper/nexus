#!/bin/sh
# Nexus server deployment by commit SHA (CI-HARDEN).
#
# Runs ON the Nexus server, in the deployment directory (docker-compose.yml +
# .env). The CI job deploy-prod copies it there and runs it; a rollback is the
# same command with the previous SHA (see DEPLOYING.md):
#
#   cd /docker_server/nexus && sh nexus-deploy.sh <sha>
#
# Usage: nexus-deploy.sh <tag> [<registry-image>]
#   <tag>             image tag to run — the CI pushes every image as :<commit sha>
#   <registry-image>  e.g. registry.example.com:5050/group/nexus (the CI's
#                     $CI_REGISTRY_IMAGE); default: the value already in .env
#
# Same mechanism as CentralDispatch (docker-compose image =
# ${CI_REGISTRY_IMAGE}/<name>:${IMAGE_TAG}, IMAGE_TAG in .env), plus what its
# deploy job lacks: the tag is written by the deployment itself (never :latest),
# and the result is checked. Fails on the first error:
#   1. both images present locally (docker pull when missing — a manual rollback
#      to a SHA no longer on disk needs a `docker login` first);
#   2. CI_REGISTRY_IMAGE and IMAGE_TAG BOTH recorded in .env (other lines
#      untouched, same file, so mode and owner are kept), then read back and
#      checked against what `docker compose config --images` resolves — before
#      anything is stopped;
#   3. docker compose down + up -d;
#   4. backend healthy within ~3 min (/health checks the DB; the entrypoint runs
#      the migrations first), then each container runs EXACTLY the expected
#      image (reference and image ID).
# NEXUS_DIR overrides the directory (default: the current one).

set -eu

die() { echo "nexus-deploy: $*" >&2; exit 1; }

[ $# -eq 1 ] || [ $# -eq 2 ] || die "usage: nexus-deploy.sh <tag> [<registry-image>]"
TAG=$1
printf '%s' "$TAG" | grep -Eq '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$' || die "invalid tag: $TAG"
[ "$TAG" != latest ] || die "refusing :latest — deploy a commit SHA"

cd "${NEXUS_DIR:-.}"
[ -f docker-compose.yml ] || die "no docker-compose.yml in $(pwd)"
[ -f .env ] || die "no .env in $(pwd) (it holds the secrets; create it from .env.example)"
[ -w .env ] || die ".env is not writable by $(id -un): the deployed image tag is recorded there"

env_get() { sed -n "s/^$1=//p" .env | tail -n 1; }

REPO=${2:-$(env_get CI_REGISTRY_IMAGE)}
[ -n "$REPO" ] || die "CI_REGISTRY_IMAGE not in .env — pass the registry image as 2nd argument"
printf '%s' "$REPO" | grep -Eq '^[a-z0-9][a-z0-9._:/-]*$' || die "invalid registry image: $REPO"
BACKEND="$REPO/backend:$TAG"
FRONTEND="$REPO/frontend:$TAG"
PREVIOUS_TAG=$(env_get IMAGE_TAG)

# 1. Images present (pull only when missing).
for img in "$BACKEND" "$FRONTEND"; do
  if docker image inspect "$img" >/dev/null 2>&1; then
    echo "image present: $img"
  else
    echo "pulling $img"
    docker pull "$img" || die "cannot pull $img (registry login? unknown SHA?)"
  fi
done

# 2. Record the images in .env, in place.
tmp=$(mktemp .env.nexus-deploy.XXXXXX)
bak=$(mktemp .env.nexus-deploy-bak.XXXXXX)
trap 'rm -f "$tmp" "$bak"' EXIT
cp .env "$bak"
# Put .env back as it was (same file) and stop: nothing has been restarted yet.
restore_die() { cat "$bak" > .env; die "$* — .env restored, nothing restarted"; }
grep -Ev '^(CI_REGISTRY_IMAGE|IMAGE_TAG)=' .env > "$tmp" || true
printf 'CI_REGISTRY_IMAGE=%s\nIMAGE_TAG=%s\n' "$REPO" "$TAG" >> "$tmp"
cat "$tmp" > .env
echo "recorded in .env: CI_REGISTRY_IMAGE=$REPO IMAGE_TAG=$TAG (previous tag: ${PREVIOUS_TAG:-none})"

# 2b. Verify BOTH are in .env, and that compose resolves exactly these images —
#     the same resolution a later manual `docker compose up -d` will do. Catches a
#     missing/garbled line, and a shell variable or an override file that would
#     shadow .env (compose would then fall back to another image, e.g.
#     localhost/nexus/*). Checked BEFORE anything is stopped.
[ "$(env_get CI_REGISTRY_IMAGE)" = "$REPO" ] || restore_die ".env: CI_REGISTRY_IMAGE is not $REPO after writing it"
[ "$(env_get IMAGE_TAG)" = "$TAG" ] || restore_die ".env: IMAGE_TAG is not $TAG after writing it"
# `config` + the image: lines (works on every Compose v2, unlike `config --images`).
resolved=$(docker compose config | sed -n 's/^[[:space:]]*image:[[:space:]]*//p' | tr -d '"') || restore_die "docker compose config failed"
for img in "$BACKEND" "$FRONTEND"; do
  printf '%s\n' "$resolved" | grep -qxF "$img" ||
    restore_die "compose does not resolve $img (it resolves: $(printf '%s' "$resolved" | tr '\n' ' ')) — check the shell environment and docker-compose.override.yml"
done
echo "compose resolves: $BACKEND $FRONTEND"

# 3. Restart on the recorded images.
docker compose down || true
docker compose up -d

# 4a. Health gate (~3 min).
i=0
while :; do
  s=$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}no-healthcheck{{end}}' nexus-backend 2>/dev/null || echo missing)
  echo "nexus-backend: $s"
  [ "$s" = healthy ] && break
  i=$((i + 1))
  if [ "$i" -ge 36 ]; then
    docker logs --tail 100 nexus-backend >&2 || true
    die "nexus-backend did not become healthy${PREVIOUS_TAG:+ — roll back with: sh nexus-deploy.sh $PREVIOUS_TAG}"
  fi
  sleep 5
done

# 4b. Each container runs exactly the expected image.
for pair in "nexus-backend $BACKEND" "nexus-frontend $FRONTEND"; do
  c=${pair%% *}
  img=${pair#* }
  ref=$(docker inspect -f '{{.Config.Image}}' "$c")
  id=$(docker inspect -f '{{.Image}}' "$c")
  want=$(docker image inspect -f '{{.Id}}' "$img")
  [ "$ref" = "$img" ] || die "$c runs $ref, expected $img"
  [ "$id" = "$want" ] || die "$c runs image $id, expected $want ($img)"
  echo "$c: $ref ($id)"
done
echo "Nexus deployed: $TAG${PREVIOUS_TAG:+ (rollback: sh nexus-deploy.sh $PREVIOUS_TAG)}"
