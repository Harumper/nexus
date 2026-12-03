#!/bin/sh
# build-agent-release.sh — THE build of the release agent binaries (RELEASE-R3).
#
# One script, run in two places that must agree byte for byte:
#   - the CI job release-build (the binaries that get signed and served);
#   - nexus-release.sh on the signing machine, which rebuilds the tag's sources
#     with the tag's own copy of this script and the same Go image, and refuses
#     to sign if a sha256 differs.
# So any change here changes the release bytes: the `version` job counts this
# file as agent code (AGENT_VERSION moves with it).
#
# Usage: AGENT_VERSION=X.Y.Z sh scripts/build-agent-release.sh <out dir>
# Output: <out>/<arch>/nexus-agent + nexus-agent.sha256 (amd64, arm64), <out>/VERSION
#
# Reproducible: -trimpath (no build paths), -buildvcs=false (no git state, which
# Go stamps only when a git binary is around), CGO_ENABLED=0 (static), and the
# Go image pinned by digest in .gitlab-ci.yml (release-build).
set -eu

OUT="${1:?usage: AGENT_VERSION=X.Y.Z $0 <out dir>}"
: "${AGENT_VERSION:?AGENT_VERSION is required}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
mkdir -p "$OUT"
OUT="$(cd "$OUT" && pwd)"

for arch in amd64 arm64; do
  mkdir -p "$OUT/$arch"
  (cd "$ROOT/agent" && CGO_ENABLED=0 GOOS=linux GOARCH="$arch" go build -trimpath -buildvcs=false \
    -ldflags "-w -s -X main.Version=$AGENT_VERSION" -o "$OUT/$arch/nexus-agent" ./cmd/nexus-agent)
  # The binary is the one asked for (an arm64 binary cannot run on the builder).
  go version -m "$OUT/$arch/nexus-agent" | grep -q "GOARCH=$arch"
  (cd "$OUT/$arch" && sha256sum nexus-agent > nexus-agent.sha256)
  printf '%s  %s/nexus-agent\n' "$(cut -d' ' -f1 "$OUT/$arch/nexus-agent.sha256")" "$arch"
done
printf '%s\n' "$AGENT_VERSION" > "$OUT/VERSION"
